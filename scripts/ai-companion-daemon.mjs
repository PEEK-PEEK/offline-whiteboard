#!/usr/bin/env node
// AI 白板实时对话伙伴 · 本机桥接守护进程
// 作用：连接「白板渲染层」与「DSH 中的我（大脑）」之间的实时中间层：
// - 接收渲染层发来的用户实时书写遥测（笔画/文本对象，排除 AI 自己的笔迹）；
// - 用户停笔静默约 quietMs 后，触发渲染层把该批手写渲染成高清白底 PNG 回传；
// - 用常驻 PowerShell 中文 OCR（zh-Hans-CN）在约 100ms 内识别手写文字；同时保存 PNG 路径供视觉模型看图（画图时）；
// - 对外暴露 HTTP 长轮询 /next-turn 给大脑读取下一轮输入，以及 /reply 把现场生成的回答推到画布实时播放。
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(__dirname)
const args = process.argv.slice(2)
const getArg = (k, d = '') => {
  const i = args.indexOf(k)
  return i >= 0 && args[i + 1] ? args[i + 1] : d
}

const appEndpointFile = getArg('--app-endpoint') || path.join(process.env.APPDATA || '', '离线白板', 'agent', 'ai-live-endpoint.json')
const infoFile = getArg('--info-file') || path.join(path.dirname(appEndpointFile), 'ai-companion-bridge.json')
const bridgeToken = crypto.randomBytes(20).toString('hex')

// ---------- 常驻 OCR 子进程 ----------
let ocrReady = false
let reqCounter = 0
const ocrPending = new Map()
let ocrChild = null
let ocrBuf = ''

function startOcr() {
  const ps1 = path.join(ROOT, 'scripts', 'win-ocr-worker.ps1')
  ocrChild = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  ocrChild.stdout.setEncoding('utf8')
  ocrChild.stdout.on('data', (chunk) => {
    ocrBuf += chunk
    let idx
    while ((idx = ocrBuf.indexOf('\n')) >= 0) {
      const line = ocrBuf.slice(0, idx).replace(/\r$/, '').trim()
      ocrBuf = ocrBuf.slice(idx + 1)
      if (!line) continue
      try {
        const obj = JSON.parse(line)
        if (obj.ready) { ocrReady = true; continue }
        if (obj.id != null && ocrPending.has(obj.id)) {
          const { resolve } = ocrPending.get(obj.id)
          ocrPending.delete(obj.id)
          resolve(obj)
        }
      } catch {}
    }
  })
  ocrChild.on('exit', () => { ocrReady = false })
  ocrChild.stderr.on('data', () => {})
  ocrChild.stdin.setDefaultEncoding('utf8')
}

function runOcr(pngPath, timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (!ocrChild || ocrChild.exitCode != null) {
      startOcr()
      // 等新引擎 ready 后重试一次
      const waitReady = setInterval(() => {
        if (ocrReady) { clearInterval(waitReady); send() }
      }, 50)
      setTimeout(() => { clearInterval(waitReady); send() }, 1500)
      return
    }
    send()
    function send() {
      const id = 'ocr-' + (++reqCounter)
      const timer = setTimeout(() => {
        if (ocrPending.has(id)) { ocrPending.delete(id); resolve({ text: '', timeout: true }) }
      }, timeoutMs)
      ocrPending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v) } })
      try {
        ocrChild.stdin.write(JSON.stringify({ id, path: pngPath }) + '\n', 'utf8')
      } catch {
        clearTimeout(timer); ocrPending.delete(id); resolve({ text: '', error: 'ocr stdin closed' })
      }
    }
  })
}
startOcr()

// ---------- 与白板 App 的本机实时通道通信 ----------
function postAppEvents(events) {
  if (!fs.existsSync(appEndpointFile)) return Promise.reject(new Error('ai-live-disabled（白板「AI 协作」开关未开启）'))
  let ep = null
  try { ep = JSON.parse(fs.readFileSync(appEndpointFile, 'utf8')) } catch { return Promise.reject(new Error('ai-live-endpoint 读取失败')) }
  if (!ep?.port || !ep?.token) return Promise.reject(new Error('ai-live-endpoint 无效'))
  return fetch(`http://127.0.0.1:${ep.port}/ai-live`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-ai-token': ep.token },
    body: JSON.stringify({ events }),
    signal: AbortSignal.timeout(8000),
  }).then(async (r) => {
    const j = await r.json().catch(() => null)
    if (!r.ok || !j?.ok) throw new Error(`app /ai-live ${r.status}: ${JSON.stringify(j)}`)
    return j
  })
}

// ---------- 会话实时状态 ----------
const pendingShapes = new Map() // id -> { id, type, bounds, text, points, ts }
let lastActivityAt = 0
// ---------- 本地模型引擎直连的视觉手写识别（单次 HTTP 推理，enable_thinking:false，约 1 秒） ----------
let modelEnginePort = 0
let modelEngineKey = ''
try {
  const dshModelHome = process.env.DSH_MODEL_HOME || path.join(process.env.DSH_HOME || 'F:/DSH/数据', 'dsh-model')
  const mcfg = JSON.parse(fs.readFileSync(path.join(dshModelHome, 'config.json'), 'utf8'))
  const mkeys = JSON.parse(fs.readFileSync(path.join(dshModelHome, 'keys.json'), 'utf8'))
  modelEnginePort = Number(mcfg?.port || 8317)
  modelEngineKey = String(mkeys?.keys?.[0]?.key || '')
} catch {}

const FAST_VISION_MODEL = process.env.WB_VISION_MODEL || 'modelscope/Qwen/Qwen3.8-Flash-Next'
// 可插拔感知后端：支持通过环境变量指向任意 OpenAI 兼容视觉接口（不绑定特定机器）
const customVisionBase = String(process.env.WB_VISION_BASE_URL || '').trim()
const visionEndpointUrl = customVisionBase
  ? (customVisionBase.endsWith('/chat/completions') ? customVisionBase : customVisionBase.replace(/\/+$/, '') + '/chat/completions')
  : (modelEnginePort ? `http://127.0.0.1:${modelEnginePort}/v1/chat/completions` : '')
const visionApiKey = process.env.WB_VISION_API_KEY !== undefined ? process.env.WB_VISION_API_KEY : modelEngineKey

async function recognizeWithFastVision(imagePaths) {
  if (!visionEndpointUrl || !visionApiKey || !imagePaths.length) return { text: '', ms: 0, err: 'no-vision-endpoint-configured' }
  const t0 = Date.now()
  try {
    const content = [{ type: 'text', text: '以下是用户刚写在白板上的一段手写的分块截图（按阅读顺序排列），请辨认原文：' }]
    for (const p of imagePaths.slice(0, 6)) {
      const b64 = fs.readFileSync(p).toString('base64')
      content.push({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + b64 } })
    }
    const res = await fetch(visionEndpointUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + visionApiKey },
      body: JSON.stringify({
        model: FAST_VISION_MODEL,
        enable_thinking: false,
        max_tokens: 300,
        temperature: 0.1,
        messages: [
          { role: 'system', content: '你是白板手写文字识别助手。用户正在离线白板上手写中文/符号跟 AI 实时聊天。请只输出图片里手写的原文（含标点）；多张分块图按顺序拼接并去掉相邻重叠的字，不要重复。不要解释、不要翻译、不要加引号、不要复述提示词。若用户写的主要是图画而非文字，用一行简短中文以「[画：...]」格式描述图画内容。' },
          { role: 'user', content },
        ],
      }),
      signal: AbortSignal.timeout(12000),
    })
    const j = await res.json()
    if (!res.ok) return { text: '', ms: Date.now() - t0, err: String(j?.error?.message || res.status).slice(0, 120) }
    const txt = String(j.choices?.[0]?.message?.content || '').trim().replace(/^["“]|["”]$/g, '').trim()
    return { text: txt, ms: Date.now() - t0, err: '' }
  } catch (e) {
    return { text: '', ms: Date.now() - t0, err: String(e?.message || e).slice(0, 120) }
  }
}

let lastPointer = null
let pointing = false
let turnSeq = 0
let lastTurnDeliveredAt = 0
let replyPhase = 'idle' // idle | writing | done | interrupted
let currentReqId = ''
let replyDoneAt = 0
const writtenPngs = []
const capturePending = new Map() // reqId -> { resolve, timer }
const ignoredShapeIds = new Set()
const consumedSig = new Map()
const consumedDrawIds = new Set() // 已消费的画笔迹 id：画笔一旦交付绝不再因状态补发重入队列
let lastRendererDiag = null
let lastViewport = null
let lastTurnBounds = null
let seedShapesList = []
const sigOf = (s) => JSON.stringify([s.text || '', s.points || null, s.bounds ? [Math.round(s.bounds.minX), Math.round(s.bounds.minY)] : null])

function computeBoundsOfBatch(list) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const s of list) {
    const b = s.bounds
    if (!b) continue
    minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY)
    maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY)
  }
  return minX <= maxX ? { minX, minY, maxX, maxY } : null
}

// ---------- HTTP 服务 ----------
const server = http.createServer(async (req, res) => {
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': '*',
  }
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return }
  const u = new URL(req.url, 'http://127.0.0.1')
  const sendJson = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...cors })
    res.end(JSON.stringify(obj))
  }

  // 来自渲染层的回调校验 token；来自本机 CLI 的控制调用也校验同一个 bridge token
  const token = u.searchParams.get('t')
  const bodyText = await new Promise((resolve) => {
    let s = ''
    req.on('data', (c) => { s += c.toString('utf8'); if (s.length > 25 * 1024 * 1024) req.destroy() })
    req.on('end', () => resolve(s))
  }).catch(() => '')

  if (token !== bridgeToken) { sendJson(403, { ok: false, error: 'bad bridge token' }); return }

  try {
    if (u.pathname === '/dump') {
      sendJson(200, { ok: true, seedCount: seedShapesList.length, seedShapes: seedShapesList, pendingShapes: [...pendingShapes.values()], lastActivityAt, lastTurnDeliveredAt, lastRendererDiag, ignoredSize: ignoredShapeIds.size })
      return
    }
    if (u.pathname === '/viewport') {
      const ids = seedShapesList.filter((s) => s.type !== 'dsh-erase').map((s) => String(s.id)).filter(Boolean)
      if (!ids.length) { sendJson(200, { ok: false, error: 'no seed ids' }); return }
      const reqId = 'vp-' + Date.now().toString(36)
      const capPromise = new Promise((resolve) => {
        const timer = setTimeout(() => { capturePending.delete(reqId); resolve({ error: 'timeout' }) }, 8000)
        capturePending.set(reqId, { resolve, timer })
      })
      await postAppEvents([{ type: 'capture_for_bridge', reqId, shapeIds: [ids[0]] }])
      const cap = await capPromise
      if (cap.vp) lastViewport = cap.vp
      sendJson(200, { ok: !!(cap.vp || lastViewport), vp: (cap.vp || lastViewport), error: cap.error || '' })
      return
    }
    if (u.pathname === '/snapshot-seed') {
      const ids = seedShapesList.filter((s) => s.type !== 'dsh-erase').map((s) => String(s.id))
      if (!ids.length) { sendJson(200, { ok: false, error: 'no seed shapes' }); return }
      const reqId = 'snap-' + Date.now().toString(36)
      const capPromise = new Promise((resolve) => {
        const timer = setTimeout(() => { capturePending.delete(reqId); resolve({ pngBase64: '', error: 'timeout' }) }, 10000)
        capturePending.set(reqId, { resolve, timer })
      })
      await postAppEvents([{ type: 'capture_for_bridge', reqId, shapeIds: ids }])
      const cap = await capPromise
      const pngPaths = []
      const tiles = Array.isArray(cap.images) && cap.images.length ? cap.images : (cap.pngBase64 ? [{ pngBase64: cap.pngBase64, bounds: null }] : [])
      for (const t of tiles) {
        const pth = path.join(os.tmpdir(), `ai-snap-${Date.now()}-${pngPaths.length}.png`)
        fs.writeFileSync(pth, Buffer.from(t.pngBase64, 'base64'))
        writtenPngs.push(pth)
        pngPaths.push({ path: pth, bounds: t.bounds || null })
      }
      sendJson(200, { ok: pngPaths.length > 0, pngPath: pngPaths[0]?.path || '', pngPaths, error: cap.error || '' })
      return
    }

    if (u.pathname === '/health') {
      sendJson(200, {
        ok: true, ocrReady, pendingCount: pendingShapes.size, turnSeq, replyPhase,
        appEndpointFile, visionConfigured: !!visionEndpointUrl, visionModel: FAST_VISION_MODEL,
        lastTurnAgeMs: lastTurnDeliveredAt ? Date.now() - lastTurnDeliveredAt : null,
        rendererDiag: lastRendererDiag,
        userIdleMs: lastActivityAt ? Date.now() - lastActivityAt : null,
        pointing,
      })
      return
    }

    if (u.pathname === '/register' && req.method === 'POST') {
      const bridgeUrl = `http://127.0.0.1:${server.address().port}`
      registered = true
      await postAppEvents([{ type: 'companion_config', active: true, bridgeUrl, token: bridgeToken }])
      // 把 AI 光标先放到当前视野中偏右上作为打招呼，随后变 idle
      setTimeout(() => postAppEvents([{ type: 'ai_state', mode: 'idle', label: 'AI 伙伴（在白板写字跟我说话）' }]).catch(() => {}), 350)
      sendJson(200, { ok: true, port: server.address().port })
      return
    }

    if (u.pathname === '/diag' && req.method === 'POST') {
      try { lastRendererDiag = { ...JSON.parse(bodyText || '{}'), at: Date.now() } } catch {}
      sendJson(200, { ok: true })
      return
    }

    // ---- 渲染层遥测回调 ----
    if (u.pathname === '/baseline' && req.method === 'POST') {
      // 初始存量对象只登记 ID 为已忽略（不计入新回合输入），通过形状 id 过滤避免把用户旧画重复当新输入
      let body = {}
      try { body = JSON.parse(bodyText || '{}') } catch {}
      seedShapesList = Array.isArray(body.shapes) ? body.shapes : []
      for (const s of body.shapes || []) {
        // 用 neg 前缀占位存到 ignoredIds 集合（简单起见用 Set）
        ignoredShapeIds.add(String(s.id))
      }
      sendJson(200, { ok: true })
      return
    }

    if (u.pathname === '/telemetry' && req.method === 'POST') {
      let body = {}
      try { body = JSON.parse(bodyText || '{}') } catch {}
      if (body.kind === 'pointer') {
        lastPointer = { x: body.x, y: body.y, at: Date.now() }
        pointing = !!body.pointing
        if (pointing) lastActivityAt = Date.now() // 用户笔尖未抬起时不触发 AI 回答
      } else if (body.kind === 'shapes') {
        let anyNew = false
        for (const s of body.changed || []) {
          if (!s || !s.id || ignoredShapeIds.has(String(s.id))) continue
          if (s.type === 'dsh-erase') continue // 擦痕不是对话输入
          if (s.type === 'draw' && consumedDrawIds.has(String(s.id))) continue
          const sig = sigOf(s)
          if (!pendingShapes.has(String(s.id)) && consumedSig.get(String(s.id)) === sig) continue
          pendingShapes.set(String(s.id), { ...s, ts: Date.now() })
          anyNew = true
        }
        for (const id of body.removed || []) { pendingShapes.delete(String(id)); ignoredShapeIds.delete(String(id)) }
        if (anyNew) {
          lastActivityAt = Date.now()
          // 如果 AI 正在回答时用户开始写新东西，渲染层本地已打断，这里同步状态
          if (replyPhase === 'writing') replyPhase = 'interrupted'
        }
      } else if (body.kind === 'reply_progress') {
        replyPhase = body.phase || 'idle'
        if (replyPhase === 'done' || replyPhase === 'interrupted') replyDoneAt = Date.now()
      }
      sendJson(200, { ok: true })
      return
    }

    if (u.pathname === '/capture' && req.method === 'POST') {
      let body = {}
      try { body = JSON.parse(bodyText || '{}') } catch {}
      const reqId = String(body.reqId || '')
      if (capturePending.has(reqId)) {
        const p = capturePending.get(reqId)
        capturePending.delete(reqId)
        clearTimeout(p.timer)
        if (body.vp) lastViewport = body.vp
        p.resolve(body)
      }
      sendJson(200, { ok: true })
      return
    }

    // ---- 大脑 CLI 控制接口 ----
    if (u.pathname === '/next-turn' && req.method === 'GET') {
      const timeoutMs = Math.max(1000, Math.min(600000, Number(u.searchParams.get('timeoutMs')) || 45000))
      const quietMs = Math.max(350, Math.min(3000, Number(u.searchParams.get('quietMs')) || 850))
      const t0 = Date.now()
      const checkInterval = 60
      while (Date.now() - t0 < timeoutMs) {
        const idleFor = Date.now() - lastActivityAt
        if (pendingShapes.size > 0 && idleFor >= quietMs) {
          // 过滤纯擦痕/空文本等无意义项（只清队列不触发回合，有真实笔画/文字才触发）
          const meaningful = [...pendingShapes.values()].filter((s) =>
            (s.type === 'draw') || (s.text && String(s.text).trim()) || (s.type !== 'text' && s.type !== 'dsh-erase')
          )
          if (meaningful.length === 0) {
            for (const s of pendingShapes.values()) consumedDrawIds.add(String(s.id))
            pendingShapes.clear()
            continue
          }
          if (meaningful.length !== pendingShapes.size) {
            pendingShapes.clear()
            for (const s of meaningful) pendingShapes.set(String(s.id), s)
          }
          const pb = computeBoundsOfBatch(meaningful)
          if (pb && (pb.maxX - pb.minX) < 30 && (pb.maxY - pb.minY) < 30) {
            // 仅孤立针尖小点（<30x30）不触发回合，留在队列等后续书写
            await new Promise((r) => setTimeout(r, checkInterval))
            continue
          }
          // 取出当前这批用户新写/画的对象
          const all = [...pendingShapes.values()].sort((a, b) => (a.ts || 0) - (b.ts || 0))
          const batch = all.slice(0, 400)
          for (const b of batch) pendingShapes.delete(b.id)
          for (const b of batch) { if (b.type === 'draw') consumedDrawIds.add(String(b.id)) }
          // 保护性登记这些已消费 id 为忽略（即使渲染层稍后补发 updated 也不重复进同一回合）
          for (const b of batch) consumedSig.set(String(b.id), sigOf(b))
          if (consumedSig.size > 2000) {
            const keys = [...consumedSig.keys()]
            for (let i = 0; i < keys.length - 1000; i++) consumedSig.delete(keys[i])
          }

          const bounds = computeBoundsOfBatch(batch)
          lastTurnBounds = bounds
          const reqId = 'cap-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
          const capPromise = new Promise((resolve) => {
            const timer = setTimeout(() => { capturePending.delete(reqId); resolve({ pngBase64: '', error: 'capture timeout' }) }, 12000)
            capturePending.set(reqId, { resolve, timer })
          })
          let pngPath = ''
          const imagePaths = []
          let ocrText = ''
          let ocrErr = ''
          let visionText = ''
          let visionMs = 0
          let visionErr = ''
          let viewportBounds = null
          try {
            await postAppEvents([{ type: 'capture_for_bridge', reqId, shapeIds: batch.map((b) => b.id) }])
            const cap = await capPromise
            if (cap.vp) viewportBounds = cap.vp
            const tiles = Array.isArray(cap.images) && cap.images.length
              ? cap.images
              : (cap.pngBase64 ? [{ pngBase64: cap.pngBase64 }] : [])
            if (tiles.length) {
              const cleanOcrOne = (raw) => String(raw || '')
                .replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '$1')
                .replace(/\s+/g, ' ')
                .trim()
              const tilePaths = tiles.map((t) => {
                const buf = Buffer.from(t.pngBase64, 'base64')
                const pth = path.join(os.tmpdir(), `ai-live-turn-${Date.now()}-${Math.floor(Math.random() * 1e6)}.png`)
                fs.writeFileSync(pth, buf)
                writtenPngs.push(pth)
                return pth
              })
              const [ocrResults, vis] = await Promise.all([
                Promise.all(tilePaths.map(async (pth) => {
                  const ocr = await runOcr(pth)
                  return { pth, text: cleanOcrOne(ocr.text), err: String(ocr.error || '') }
                })),
                recognizeWithFastVision(tilePaths),
              ])
              visionText = vis.text || ''
              visionMs = vis.ms || 0
              visionErr = vis.err || ''
              while (writtenPngs.length > 40) { const old = writtenPngs.shift(); try { fs.unlinkSync(old) } catch {} }
              for (const r of ocrResults) {
                imagePaths.push(r.pth)
                if (!pngPath) pngPath = r.pth
                if (r.text) ocrText = (ocrText ? ocrText + ' ' : '') + r.text
                if (r.err) ocrErr = r.err
              }
              ocrText = ocrText.replace(/\s*([，。！？、；：])\s*/g, '$1').trim()
            } else ocrErr = cap.error || ''
          } catch (e) {
            ocrErr = String(e?.message || e)
          }
          const cleanOcr = ocrText.trim()
          const typedText = batch.filter((b) => b.text && b.text.trim()).map((b) => b.text.trim()).join(' | ')
          const drawCount = batch.filter((b) => b.type === 'draw').length
          turnSeq++
          lastTurnDeliveredAt = Date.now()
          sendJson(200, {
            ok: true,
            timeout: false,
            turnSeq,
            text: visionText || typedText || cleanOcr || '',
            visionText,
            visionMs,
            visionErr,
            visionModel: FAST_VISION_MODEL,
            typedText,
            ocrText: cleanOcr,
            ocrErr,
            shapeCount: batch.length,
            drawCount,
            textShapeCount: batch.length - drawCount,
            bounds,
            viewportBounds,
            imagePath: pngPath,
            imagePaths,
            userPointer: lastPointer,
            ocrMsHint: 'zh-Hans-CN',
          })
          return
        }
        await new Promise((r) => setTimeout(r, checkInterval))
      }
      sendJson(200, { ok: true, timeout: true, turnSeq, replyPhase, pendingCount: pendingShapes.size, userPointer: lastPointer })
      return
    }

    if (u.pathname === '/reply' && req.method === 'POST') {
      let body = {}
      try { body = JSON.parse(bodyText || '{}') } catch {}
      const reqId = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5)
      replyPhase = 'writing'
      currentReqId = reqId
      let px = Number(body.x), py = Number(body.y)
      if (!Number.isFinite(px) || !Number.isFinite(py)) {
        const vp = lastViewport
        if (lastTurnBounds && vp) {
          const vw = Math.max(400, vp.maxX - vp.minX)
          const vh = Math.max(300, vp.maxY - vp.minY)
          let cx = Math.max(vp.minX + vw * 0.07, Math.min(lastTurnBounds.minX, vp.maxX - vw * 0.5))
          let cy = lastTurnBounds.maxY + 48
          if (cy + 210 > vp.maxY) {
            cy = lastTurnBounds.minY - 230
            if (cy < vp.minY + 110) { cx = vp.minX + vw * 0.07; cy = vp.minY + vh * 0.16 }
          }
          if (!Number.isFinite(px)) px = Math.round(cx)
          if (!Number.isFinite(py)) py = Math.round(cy)
        } else if (vp) {
          if (!Number.isFinite(px)) px = Math.round(vp.minX + (vp.maxX - vp.minX) * 0.1)
          if (!Number.isFinite(py)) py = Math.round(vp.minY + (vp.maxY - vp.minY) * 0.15)
        }
      }
      const ev = {
        type: 'reply_play',
        reqId,
        ...(body.text ? { text: String(body.text) } : {}),
        ...(Array.isArray(body.strokes) ? { strokes: body.strokes } : {}),
        ...(Number.isFinite(px) ? { x: px } : {}),
        ...(Number.isFinite(py) ? { y: py } : {}),
        ...(body.color ? { color: String(body.color) } : {}),
      }
      await postAppEvents([ev])
      const wantWait = u.searchParams.get('wait') === '1'
      if (wantWait) {
        const t0 = Date.now()
        while (Date.now() - t0 < 35000) {
          if (replyPhase !== 'writing') break
          await new Promise((r) => setTimeout(r, 80))
        }
      }
      sendJson(200, { ok: true, reqId, phase: replyPhase })
      return
    }

    if (u.pathname === '/state' && req.method === 'POST') {
      let body = {}
      try { body = JSON.parse(bodyText || '{}') } catch {}
      await postAppEvents([{ type: 'ai_state', ...body }])
      sendJson(200, { ok: true })
      return
    }

    if (u.pathname === '/reply-status') {
      sendJson(200, { ok: true, replyPhase, currentReqId, replyDoneAt })
      return
    }

    if (u.pathname === '/stop' && req.method === 'POST') {
      registered = false
      try { await Promise.race([postAppEvents([{ type: 'companion_config', active: false }]), new Promise((r) => setTimeout(r, 800))]) } catch {}
      sendJson(200, { ok: true })
      setTimeout(() => cleanupAndExit(0), 50)
      return
    }

    sendJson(404, { ok: false, error: 'not found' })
  } catch (e) {
    sendJson(500, { ok: false, error: String(e?.message || e) })
  }
})

let cleaned = false
function cleanupAndExit(code) {
  if (cleaned) return
  cleaned = true
  clearInterval(heartbeatTimer)
  clearInterval(diagTimer)
  try { postAppEvents([{ type: 'companion_config', active: false }]).catch(() => {}) } catch {}
  try { fs.unlinkSync(infoFile) } catch {}
  try { ocrChild?.kill('SIGKILL') } catch {}
  for (const f of writtenPngs) { try { fs.unlinkSync(f) } catch {} }
  try { server.close(() => process.exit(code)) } catch { process.exit(code) }
  setTimeout(() => process.exit(code), 800).unref()
}
process.on('SIGINT', () => cleanupAndExit(0))
process.on('SIGTERM', () => cleanupAndExit(0))
process.on('exit', () => { try { ocrChild?.kill() } catch {} })

// 全局兜底：任何未捕获异常/Promise 拒绝只写日志，绝不让实时桥无声崩溃
const errLogFile = path.join(path.dirname(infoFile), 'ai-companion-daemon-error.log')
function logBridgeError(kind, err) {
  try {
    const line = `[${new Date().toISOString()}] ${kind}: ${err?.stack || String(err)}\n`
    fs.appendFileSync(errLogFile, line, 'utf8')
  } catch {}
}
process.on('unhandledRejection', (err) => { logBridgeError('unhandledRejection', err) })
process.on('uncaughtException', (err) => { logBridgeError('uncaughtException', err) })

// OCR 子进程意外退出时标记未就绪并延迟自动拉起
process.on('beforeExit', () => {})
try {
  ocrChild?.on('exit', (code) => {
    ocrReady = false
    logBridgeError('ocr-exit', 'exit code=' + code)
    setTimeout(() => { try { if (!ocrChild || ocrChild.exitCode !== null) startOcr() } catch (e) { logBridgeError('ocr-respawn', e) } }, 1500)
  })
} catch {}

let registered = false
const heartbeatTimer = setInterval(() => {
  if (!registered) return
  const bridgeUrl = `http://127.0.0.1:${server.address().port}`
  postAppEvents([{ type: 'companion_config', active: true, bridgeUrl, token: bridgeToken }]).catch(() => {})
}, 2500)
const diagTimer = setInterval(() => {
  if (!registered) return
  postAppEvents([{ type: 'diag_ping', reqId: 'd' + Date.now() }]).catch(() => {})
}, 3000)

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  fs.writeFileSync(infoFile, JSON.stringify({ port, token: bridgeToken, pid: process.pid }), 'utf8')
})
