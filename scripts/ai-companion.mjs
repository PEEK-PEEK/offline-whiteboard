#!/usr/bin/env node
// AI 白板实时对话伙伴 · CLI 小助手（供 DSH 中的我调用）
// 用法：
//   node scripts/ai-companion.mjs start                 启动桥接守护进程并在白板上显示 AI 光标（需 AI 协作开关为开）
//   node scripts/ai-companion.mjs next [timeoutMs]      长轮询等待用户写完一轮并返回 { text, bounds, imagePath, ... }
//   node scripts/ai-companion.mjs reply                 从 stdin 读 JSON { text, strokes?, x, y, color? } 让 AI 实时打出/画出
//   node scripts/ai-companion.mjs state                 从 stdin 读 JSON { mode, label?, focusBox? } 改变 AI 光标状态
//   node scripts/ai-companion.mjs status                查询桥状态
//   node scripts/ai-companion.mjs stop                  结束 AI 伙伴会话并关闭守护进程
// 可选环境变量 AI_COMPANION_DIR 指定 userData/agent 目录（测试隔离实例用）。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(__dirname)
const agentDir = process.env.AI_COMPANION_DIR || path.join(process.env.APPDATA || '', '离线白板', 'agent')
const infoFile = path.join(agentDir, 'ai-companion-bridge.json')
const appEpFile = path.join(agentDir, 'ai-live-endpoint.json')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function readInfo() {
  try { return JSON.parse(fs.readFileSync(infoFile, 'utf8')) } catch { return null }
}

async function callBridge(method, urlPath, bodyObj, timeoutMs = 20000) {
  const info = readInfo()
  if (!info || !info.port || !info.token) throw new Error('桥接守护进程未启动，请先运行 ai-companion.mjs start')
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}${urlPath}${urlPath.includes('?') ? '&' : '?'}t=${encodeURIComponent(info.token)}`, {
      method,
      ...(bodyObj !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(bodyObj) } : {}),
      signal: ctrl.signal,
    })
    return await res.json()
  } finally {
    clearTimeout(t)
  }
}

const cmd = process.argv[2] || 'status'

try {
  if (cmd === 'start') {
    if (!fs.existsSync(appEpFile)) {
      console.log(JSON.stringify({ ok: false, error: '未找到 ai-live-endpoint.json：请在白板的「白板与备份…」里把「AI 协作」切到「开」。' }))
      process.exit(2)
    }
    const existing = readInfo()
    if (existing) {
      try {
        const h = await callBridge('GET', '/health', undefined, 2000)
        // 复用前必须核对桥的实时端点文件与当前实例一致（防多实例跨板误连）
        const sameTarget = h?.appEndpointFile && path.resolve(String(h.appEndpointFile)) === path.resolve(appEpFile)
        if (h?.ok && sameTarget) {
          const reg = await callBridge('POST', '/register', {}, 5000)
          if (reg?.ok) {
            console.log(JSON.stringify({ ok: true, reused: true, port: existing.port, register: reg }))
            process.exit(0)
          }
        }
        // 属于别的实例或已失效：先温和通知旧桥停止，再清理本地信息文件
        try { await callBridge('POST', '/stop', {}, 1500) } catch {}
        await sleep(300)
      } catch {}
      try { fs.unlinkSync(infoFile) } catch {}
    }
    const daemonFile = path.join(__dirname, 'ai-companion-daemon.mjs')
    const child = spawn(process.execPath, [daemonFile, '--app-endpoint', appEpFile, '--info-file', infoFile], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env },
    })
    child.unref()
    for (let i = 0; i < 40; i++) {
      await sleep(150)
      const info = readInfo()
      if (info) {
        try {
          const reg = await callBridge('POST', '/register', {}, 3000)
          if (reg?.ok) {
            console.log(JSON.stringify({ ok: true, pid: child.pid, port: info.port, register: reg }))
            process.exit(0)
          }
        } catch {}
      }
    }
    try { await callBridge('POST', '/stop', {}, 1500) } catch {}
    try { fs.unlinkSync(infoFile) } catch {}
    console.log(JSON.stringify({ ok: false, error: '桥接守护进程启动或光标注册超时' }))
    process.exit(1)
  }

  if (cmd === 'next') {
    const timeoutMs = Math.max(1000, Math.min(600000, Number(process.argv[3]) || 45000))
    const quietMs = Number(process.argv[4]) || 850
    const r = await callBridge('GET', `/next-turn?timeoutMs=${timeoutMs}&quietMs=${quietMs}`, undefined, timeoutMs + 25000)
    console.log(JSON.stringify(r))
    process.exit(0)
  }

  if (cmd === 'reply') {
    const raw = fs.readFileSync(0, 'utf8')
    const body = JSON.parse(raw || '{}')
    const wait = process.argv.includes('--wait') ? '?wait=1' : ''
    const info = readInfo()
    const res = await fetch(`http://127.0.0.1:${info.port}/reply${wait ? '?t=' + info.token + '&wait=1' : '?t=' + info.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45000),
    })
    console.log(await res.text())
    process.exit(0)
  }

  if (cmd === 'state') {
    const body = JSON.parse(fs.readFileSync(0, 'utf8') || '{}')
    const r = await callBridge('POST', '/state', body, 8000)
    console.log(JSON.stringify(r))
    process.exit(0)
  }

  if (cmd === 'status') {
    const r = await callBridge('GET', '/health', undefined, 8000)
    console.log(JSON.stringify(r))
    process.exit(0)
  }

  if (cmd === 'stop') {
    try {
      const r = await callBridge('POST', '/stop', {}, 8000)
      console.log(JSON.stringify(r))
    } catch {
      try { fs.unlinkSync(infoFile) } catch {}
      console.log('{"ok":true,"alreadyStopped":true}')
    }
    process.exit(0)
  }

  console.log('未知命令: ' + cmd)
  process.exit(2)
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e?.message || e) }))
  process.exit(1)
}
