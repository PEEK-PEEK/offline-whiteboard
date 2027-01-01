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
let shuttingDown = false
let respawnTimer = null

function scheduleOcrRespawn() {
  if (shuttingDown || respawnTimer) return
  respawnTimer = setTimeout(() => {
    respawnTimer = null
    if (shuttingDown) return
    if (!ocrChild || ocrChild.exitCode != null) startOcr()
  }, 1200)
  respawnTimer.unref?.()
}

function startOcr() {
  if (shuttingDown) return
  if (ocrChild && ocrChild.exitCode == null) return
  const ps1 = path.join(ROOT, 'scripts', 'win-ocr-worker.ps1')
  let child
  try {
    child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } catch (e) {
    logBridgeError('ocr-spawn-error', e)
    scheduleOcrRespawn()
    return
  }
  ocrChild = child
  ocrReady = false
  ocrBuf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    ocrBuf += chunk
    let idx
    while ((idx = ocrBuf.indexOf('\n')) >= 0) {
      const line = ocrBuf.slice(0, idx).replace(/\r$/, '').trim()
      ocrBuf = ocrBuf.slice(idx + 1)
      if (!line) continue
      try {
        const obj = JSON.parse(line)
        if (obj.ready) { if (ocrChild === child) ocrReady = true; continue }
        if (obj.id != null && ocrPending.has(obj.id)) {
          const { resolve } = ocrPending.get(obj.id)
          ocrPending.delete(obj.id)
          resolve(obj)
        }
      } catch {}
    }
  })
  child.on('exit', (code) => {
    ocrReady = false
    if (ocrChild === child) ocrChild = null
    // 立刻释放所有未完成 OCR 请求（不等 5s 超时），由上层并行 vision/兜底接住
    for (const [, p] of ocrPending) { try { p.resolve({ text: '', error: 'ocr-exited' }) } catch {} }
    ocrPending.clear()
    if (!shuttingDown) {
      logBridgeError('ocr-exit', 'exit code=' + code)
      scheduleOcrRespawn()
    }
  })
  child.on('error', (err) => { logBridgeError('ocr-child-error', err) })
  child.stderr.on('data', () => {})
  child.stdin.setDefaultEncoding('utf8')
}
startOcr()

function runOcr(pngPath, timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (shuttingDown) { resolve({ text: '', error: 'shutting-down' }); return }
    let sent = false
    const send = () => {
      if (sent || shuttingDown) return
      sent = true
      const id = 'ocr-' + (++reqCounter)
      const timer = setTimeout(() => {
        if (ocrPending.has(id)) { ocrPending.delete(id); resolve({ text: '', timeout: true }) }
      }, timeoutMs)
      ocrPending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v) } })
      try {
        if (!ocrChild || ocrChild.exitCode != null) throw new Error('ocr child not running')
        ocrChild.stdin.write(JSON.stringify({ id, path: pngPath }) + '\n', 'utf8')
      } catch {
        clearTimeout(timer); ocrPending.delete(id); resolve({ text: '', error: 'ocr stdin closed' })
      }
    }
    if (!ocrChild || ocrChild.exitCode != null) {
      startOcr()
      const waitReady = setInterval(() => { if (ocrReady) { clearInterval(waitReady); clearTimeout(fallback); send() } }, 50)
      const fallback = setTimeout(() => { clearInterval(waitReady); send() }, 1200)
      return
    }
    send()
  })
}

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

// ---------- 感知配置与本地离线识字（可选下载 PP-OCRv4 WASM） ----------
const perceptionFile = path.join(path.dirname(appEndpointFile), 'companion-perception.json')
const localOcrDir = path.join(path.dirname(appEndpointFile), 'local-ocr')
let percepCache = { mtimeMs: -1, data: {} }

function readPerceptionCfg() {
  try {
    const st = fs.statSync(perceptionFile)
    if (st.mtimeMs !== percepCache.mtimeMs) {
      let parsed = {}
      try { parsed = JSON.parse(fs.readFileSync(perceptionFile, 'utf8')) || {} } catch { parsed = {} }
      percepCache = { mtimeMs: st.mtimeMs, data: parsed }
    }
    return percepCache.data
  } catch {
    percepCache = { mtimeMs: -1, data: {} }
    return {}
  }
}

function isLocalOcrInstalledHere() {
  for (const f of ['ort.node.cjs', 'ort-wasm-simd.wasm', 'rec.onnx', 'ppocr_keys_v1.txt', 'install.json']) {
    try { if (!fs.existsSync(path.join(localOcrDir, f))) return false } catch { return false }
  }
  return fs.existsSync(path.join(localOcrDir, 'node_modules', 'onnxruntime-common', 'package.json'))
}

function getVisionSettings() {
  const cfg = readPerceptionCfg()
  const enabled = cfg.visionEnabled !== false
  if (!enabled) return { enabled: false, url: '', key: '', model: FAST_VISION_MODEL }
  const customBase = String(cfg.visionBaseUrl || customVisionBase || '').trim()
  if (customBase) {
    const url = customBase.endsWith('/chat/completions') ? customBase : customBase.replace(/\/+$/, '') + '/chat/completions'
    const key = cfg.visionApiKey ? String(cfg.visionApiKey) : (customVisionBase ? visionApiKey : 'local-key')
    return { enabled: true, url, key, model: String(cfg.visionModel || FAST_VISION_MODEL) }
  }
  return { enabled: !!visionEndpointUrl, url: visionEndpointUrl, key: visionApiKey, model: FAST_VISION_MODEL }
}

let localOcrChild = null
let localOcrReady = false
let localOcrBuf = ''
let localOcrReqId = 0
const localOcrPending = new Map()
let localOcrIdleTimer = null

function stopLocalOcrWorker() {
  if (localOcrIdleTimer) { clearTimeout(localOcrIdleTimer); localOcrIdleTimer = null }
  const c = localOcrChild
  localOcrChild = null
  localOcrReady = false
  for (const [, p] of localOcrPending) { try { clearTimeout(p.timer); p.resolve({ text: '', error: 'local-ocr-stopped' }) } catch {} }
  localOcrPending.clear()
  if (c) { try { c.kill('SIGKILL') } catch {} }
}

function scheduleLocalOcrIdleStop() {
  if (localOcrIdleTimer) clearTimeout(localOcrIdleTimer)
  // 空闲 3 分钟自动退出释放内存，下次识别时再拉起
  localOcrIdleTimer = setTimeout(() => { stopLocalOcrWorker() }, 180000)
  localOcrIdleTimer.unref?.()
}

function ensureLocalOcrWorker() {
  if (localOcrChild && localOcrChild.exitCode == null) return true
  if (!isLocalOcrInstalledHere()) return false
  const script = path.join(ROOT, 'scripts', 'local-ocr-worker.mjs')
  if (!fs.existsSync(script)) return false
  try {
    const child = spawn(process.execPath, [script, '--dir', localOcrDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    localOcrChild = child
    localOcrReady = false
    localOcrBuf = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      localOcrBuf += chunk
      let idx
      while ((idx = localOcrBuf.indexOf('\n')) >= 0) {
        const line = localOcrBuf.slice(0, idx).trim()
        localOcrBuf = localOcrBuf.slice(idx + 1)
        if (!line) continue
        try {
          const obj = JSON.parse(line)
          if (obj.ready) { if (localOcrChild === child) localOcrReady = true; continue }
          if (obj.id != null && localOcrPending.has(obj.id)) {
            const p = localOcrPending.get(obj.id)
            localOcrPending.delete(obj.id)
            clearTimeout(p.timer)
            p.resolve(obj)
          }
        } catch {}
      }
    })
    child.stderr.on('data', () => {})
    child.on('exit', () => {
      if (localOcrChild !== child) return
      localOcrChild = null
      localOcrReady = false
      for (const [, p] of localOcrPending) { try { clearTimeout(p.timer); p.resolve({ text: '', error: 'local-ocr-exited' }) } catch {} }
      localOcrPending.clear()
    })
    child.on('error', () => {})
    return true
  } catch { return false }
}

function runLocalOcrOne(pngPath, timeoutMs = 12000) {
  return new Promise((resolve) => {
    if (!ensureLocalOcrWorker() || !localOcrChild) { resolve({ text: '', error: 'local-ocr-unavailable' }); return }
    const child = localOcrChild
    const sendNow = () => {
      if (localOcrChild !== child) { resolve({ text: '', error: 'local-ocr-restarted' }); return }
      const id = 'loc-' + (++localOcrReqId)
      const timer = setTimeout(() => {
        if (localOcrPending.has(id)) { localOcrPending.delete(id); resolve({ text: '', error: 'local-ocr-timeout' }) }
      }, timeoutMs)
      localOcrPending.set(id, { resolve, timer })
      try { child.stdin.write(JSON.stringify({ id, path: pngPath }) + '\n', 'utf8') }
      catch { clearTimeout(timer); localOcrPending.delete(id); resolve({ text: '', error: 'local-ocr-stdin' }) }
    }
    if (localOcrReady) { sendNow(); return }
    const poll = setInterval(() => {
      if (localOcrChild !== child || child.exitCode != null) { clearInterval(poll); clearTimeout(killTimer); resolve({ text: '', error: 'local-ocr-start-failed' }); return }
      if (localOcrReady) { clearInterval(poll); clearTimeout(killTimer); sendNow() }
    }, 40)
    const killTimer = setTimeout(() => { clearInterval(poll); resolve({ text: '', error: 'local-ocr-init-timeout' }) }, 8000)
  })
}

async function runLocalOcrBatch(tilePaths) {
  const t0 = Date.now()
  const results = await Promise.all(tilePaths.map((p) => runLocalOcrOne(p)))
  if (localOcrChild) scheduleLocalOcrIdleStop()
  return { text: results.map((r) => String(r.text || '').trim()).filter(Boolean).join(' ').trim(), ms: Date.now() - t0 }
}

async function recognizeWithFastVision(imagePaths, overrideCfg = null) {
  const url = overrideCfg ? overrideCfg.url : visionEndpointUrl
  const key = overrideCfg ? overrideCfg.key : visionApiKey
  const model = overrideCfg ? overrideCfg.model : FAST_VISION_MODEL
  if (!url || !key || !imagePaths.length) return { text: '', ms: 0, err: 'no-vision-endpoint-configured' }
  const t0 = Date.now()
  try {
    const content = [{ type: 'text', text: '以下是用户刚写在白板上的一段手写的分块截图（按阅读顺序排列），请辨认原文：' }]
    const bufs = await Promise.all(imagePaths.slice(0, 6).map((p) => fs.promises.readFile(p)))
    for (const buf of bufs) {
      content.push({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + buf.toString('base64') } })
    }
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model,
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
    const rawContent = j.choices?.[0]?.message?.content
    const rawStr = Array.isArray(rawContent) ? rawContent.map((c) => (c && typeof c === 'object' ? (c.text || '') : String(c || ''))).join('') : String(rawContent || '')
    const txt = rawStr.trim().replace(/^["“]|["”]$/g, '').trim()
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
let lastViewportAt = 0
let lastTurnBounds = null
let currentBoardId = null
let lastTurnBoardId = null
const unclaimedTurns = []
let activeNextConsumer = 0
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
    if (res.writableEnded || res.destroyed) return
    try {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...cors })
      res.end(JSON.stringify(obj))
    } catch {}
  }

  // Host 纵深防御（防 DNS rebinding）+ token 鉴权前移到读取请求体之前（未鉴权请求不吃 25MB 内存）
  const hostHdr = String(req.headers.host || '').split(':')[0].replace(/^\[|\]$/g, '').toLowerCase()
  if (hostHdr !== '127.0.0.1' && hostHdr !== 'localhost' && hostHdr !== '::1') {
    sendJson(403, { ok: false, error: 'bad host' })
    try { req.destroy() } catch {}
    return
  }
  const token = u.searchParams.get('t')
  if (token !== bridgeToken) {
    sendJson(403, { ok: false, error: 'bad bridge token' })
    try { req.resume() } catch {}
    return
  }

  const bodyRead = await new Promise((resolve) => {
    const chunks = []
    let bytes = 0
    let finished = false
    const finish = (v) => { if (!finished) { finished = true; resolve(v) } }
    req.on('data', (c) => {
      if (finished) return
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c)
      bytes += b.length
      if (bytes > 24 * 1024 * 1024) {
        finish({ text: '', tooBig: true })
        sendJson(413, { ok: false, error: 'payload too large' })
        setImmediate(() => { try { req.destroy() } catch {} })
        return
      }
      chunks.push(b)
    })
    req.on('end', () => finish({ text: Buffer.concat(chunks, bytes).toString('utf8'), tooBig: false }))
    req.on('close', () => finish({ text: '', tooBig: false }))
    req.on('error', () => finish({ text: '', tooBig: false }))
  })
  if (bodyRead.tooBig) return
  const bodyText = bodyRead.text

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
      if (cap.vp) { lastViewport = cap.vp; lastViewportAt = Date.now() }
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
        appEndpointFile,
        visionConfigured: getVisionSettings().enabled && !!getVisionSettings().url,
        visionModel: getVisionSettings().model,
        localOcrInstalled: isLocalOcrInstalledHere(),
        localOcrEnabled: readPerceptionCfg().localOcrEnabled !== false && isLocalOcrInstalledHere(),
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
      try {
        lastRendererDiag = { ...JSON.parse(bodyText || '{}'), at: Date.now() }
        if (lastRendererDiag?.boardId && !currentBoardId) currentBoardId = String(lastRendererDiag.boardId)
      } catch {}
      sendJson(200, { ok: true })
      return
    }

    // ---- 渲染层遥测回调 ----
    if (u.pathname === '/baseline' && req.method === 'POST') {
      // 初始存量对象只登记 ID 为已忽略（不计入新回合输入），通过形状 id 过滤避免把用户旧画重复当新输入
      let body = {}
      try { body = JSON.parse(bodyText || '{}') } catch {}
      const newBoardId = body.boardId ? String(body.boardId) : null
      if (newBoardId && currentBoardId && newBoardId !== currentBoardId) {
        // 用户切到别的白板：清掉旧板尚未消费的输入与未认领回合，避免串板回答
        pendingShapes.clear()
        unclaimedTurns.length = 0
      }
      if (newBoardId) currentBoardId = newBoardId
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
        if (body.boardId && currentBoardId && String(body.boardId) !== String(currentBoardId)) {
          sendJson(200, { ok: true, ignoredCrossBoard: true })
          return
        }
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
        if (body.vp) { lastViewport = body.vp; lastViewportAt = Date.now() }
        p.resolve(body)
      }
      sendJson(200, { ok: true })
      return
    }

    // ---- 大脑 CLI 控制接口 ----
    if (u.pathname === '/next-turn' && req.method === 'GET') {
      // 优先交付此前「客户端断开后已消费但未能送达」的未认领回合（90s 有效），杜绝消息被死请求吃掉
      const nowInit = Date.now()
      while (unclaimedTurns.length && nowInit - unclaimedTurns[0].at > 90000) unclaimedTurns.shift()
      if (unclaimedTurns.length) {
        const item = unclaimedTurns.shift()
        sendJson(200, { ...item.turn, replayedUnclaimed: true })
        return
      }
      if (activeNextConsumer >= 1) {
        sendJson(409, { ok: false, error: 'another-next-in-flight', message: '已有一个 companion_next 正在等待用户输入，请等它返回后再发下一个，不要并发启动多个。' })
        return
      }
      activeNextConsumer++
      const timeoutMs = Math.max(1000, Math.min(600000, Number(u.searchParams.get('timeoutMs')) || 45000))
      const quietMs = Math.max(350, Math.min(3000, Number(u.searchParams.get('quietMs')) || 850))
      const t0 = Date.now()
      const checkInterval = 60
      let clientGone = false
      const markGone = () => { clientGone = true }
      res.on('close', markGone)
      req.on('aborted', markGone)
      const isGone = () => clientGone || res.writableEnded || res.destroyed
      try {
        while (Date.now() - t0 < timeoutMs) {
          // 连接已断开的轮询立即静默退出，绝不消费 pendingShapes（否则消息会被死请求吃掉）
          if (isGone()) return
          const idleFor = Date.now() - lastActivityAt
          if (pendingShapes.size > 0 && idleFor >= quietMs) {
            const meaningful = [...pendingShapes.values()].filter((s) =>
              (s.type === 'draw') || (s.text && String(s.text).trim()) || (s.type !== 'text' && s.type !== 'dsh-erase')
            )
            if (meaningful.length === 0) {
              for (const s of pendingShapes.values()) { if (s.type === 'draw') consumedDrawIds.add(String(s.id)) }
              pendingShapes.clear()
              continue
            }
            if (meaningful.length !== pendingShapes.size) {
              pendingShapes.clear()
              for (const s of meaningful) pendingShapes.set(String(s.id), s)
            }
            const pb = computeBoundsOfBatch(meaningful)
            if (pb && (pb.maxX - pb.minX) < 30 && (pb.maxY - pb.minY) < 30) {
              await new Promise((r) => setTimeout(r, checkInterval))
              continue
            }
            // 消费前同步再确认客户端仍在（单线程同步块，直到 batch 从队列移除之间无交错）
            if (isGone()) return
            const turnBoardId = currentBoardId
            const all = [...pendingShapes.values()].sort((a, b) => (a.ts || 0) - (b.ts || 0))
            const batch = all.slice(0, 400)
            for (const b of batch) pendingShapes.delete(b.id)
            for (const b of batch) {
              if (b.type === 'draw') consumedDrawIds.add(String(b.id))
              consumedSig.set(String(b.id), sigOf(b))
            }
            if (consumedSig.size > 2000) {
              const keys = [...consumedSig.keys()]
              for (let i = 0; i < keys.length - 1000; i++) consumedSig.delete(keys[i])
            }
            if (consumedDrawIds.size > 5000) {
              const keys = [...consumedDrawIds.keys()]
              for (let i = 0; i < keys.length - 2500; i++) consumedDrawIds.delete(keys[i])
            }

            const bounds = computeBoundsOfBatch(batch)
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
            let localOcrText = ''
            let localOcrMs = 0
            let visionModelUsed = getVisionSettings().model
            let viewportBounds = null
            try {
              await postAppEvents([{ type: 'capture_for_bridge', reqId, shapeIds: batch.map((b) => b.id) }])
              const cap = await capPromise
              if (cap.vp) { viewportBounds = cap.vp; lastViewport = cap.vp; lastViewportAt = Date.now() }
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
                imagePaths.push(...tilePaths)
                pngPath = tilePaths[0]
                const typedNow = batch.filter((b) => b.text && b.text.trim()).map((b) => b.text.trim()).join(' | ')
                const drawCountNow = batch.filter((b) => b.type === 'draw').length
                const visCfg = getVisionSettings()
                visionModelUsed = visCfg.model
                const localOcrOn = readPerceptionCfg().localOcrEnabled !== false && isLocalOcrInstalledHere()
                if (typedNow && drawCountNow === 0) {
                  ocrText = typedNow // 纯文本框/便签直接读文字，免 OCR 免网络
                } else {
                  const [winOcrResults, vis, loc] = await Promise.all([
                    localOcrOn || (visCfg.enabled && visCfg.url)
                      ? Promise.resolve([])
                      : Promise.all(tilePaths.map(async (pth) => {
                          const ocr = await runOcr(pth)
                          return { text: cleanOcrOne(ocr.text), err: String(ocr.error || '') }
                        })),
                    visCfg.enabled && visCfg.url ? recognizeWithFastVision(tilePaths, visCfg) : Promise.resolve({ text: '', ms: 0, err: 'vision-disabled' }),
                    localOcrOn ? runLocalOcrBatch(tilePaths) : Promise.resolve({ text: '', ms: 0 }),
                  ])
                  visionText = vis.text || ''
                  visionMs = vis.ms || 0
                  visionErr = vis.err || ''
                  localOcrText = loc.text || ''
                  localOcrMs = loc.ms || 0
                  for (const r of winOcrResults) {
                    if (r.text) ocrText = (ocrText ? ocrText + ' ' : '') + r.text
                    if (r.err) ocrErr = r.err
                  }
                  ocrText = ocrText.replace(/\s*([，。！？、；：])\s*/g, '$1').trim()
                }
                while (writtenPngs.length > 40) { const old = writtenPngs.shift(); try { fs.unlinkSync(old) } catch {} }
              } else ocrErr = cap.error || ''
            } catch (e) {
              ocrErr = String(e?.message || e)
            }
            const cleanOcr = ocrText.trim()
            const typedText = batch.filter((b) => b.text && b.text.trim()).map((b) => b.text.trim()).join(' | ')
            const drawCount = batch.filter((b) => b.type === 'draw').length
            turnSeq++
            lastTurnBounds = bounds
            lastTurnBoardId = turnBoardId
            const turn = {
              ok: true,
              timeout: false,
              turnSeq,
              boardId: turnBoardId,
              text: typedText || visionText || localOcrText || cleanOcr || '',
              visionText,
              visionMs,
              visionErr,
              visionModel: visionModelUsed,
              localOcrText,
              localOcrMs,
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
            }
            // 捕获/OCR 期间客户端断开时：放入未认领缓存，下一位真实连接立刻取回（至少一次交付）
            if (isGone()) {
              unclaimedTurns.push({ turn, at: Date.now() })
              while (unclaimedTurns.length > 8) unclaimedTurns.shift()
              return
            }
            lastTurnDeliveredAt = Date.now()
            sendJson(200, turn)
            return
          }
          await new Promise((r) => setTimeout(r, checkInterval))
        }
        if (!isGone()) sendJson(200, { ok: true, timeout: true, turnSeq, replyPhase, pendingCount: pendingShapes.size, userPointer: lastPointer })
        return
      } finally {
        activeNextConsumer--
        try { res.removeListener('close', markGone); req.removeListener('aborted', markGone) } catch {}
      }
    }

    if (u.pathname === '/reply' && req.method === 'POST') {
      let body = {}
      try { body = JSON.parse(bodyText || '{}') } catch {}
      const reqId = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5)
      replyPhase = 'writing'
      currentReqId = reqId
      let px = Number(body.x), py = Number(body.y)
      if (!Number.isFinite(px) || !Number.isFinite(py)) {
        // 视口缓存缺失或超过 10s 未刷新时，用 1 个形状快速探测实时视口（2s 超时兜底），防用户平移后写到屏幕外
        if (!lastViewport || Date.now() - lastViewportAt > 10000) {
          const probeIds = seedShapesList.filter((s) => s.type !== 'dsh-erase').map((s) => String(s.id)).filter(Boolean)
          if (probeIds.length) {
            try {
              const vReqId = 'vpr-' + Date.now().toString(36)
              const vCapP = new Promise((resolve) => {
                const timer = setTimeout(() => { capturePending.delete(vReqId); resolve({}) }, 2000)
                capturePending.set(vReqId, { resolve, timer })
              })
              await postAppEvents([{ type: 'capture_for_bridge', reqId: vReqId, shapeIds: [probeIds[0]] }])
              const vCap = await vCapP
              if (vCap.vp) { lastViewport = vCap.vp; lastViewportAt = Date.now() }
            } catch {}
          }
        }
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
        ...(lastTurnBoardId ? { boardId: lastTurnBoardId } : (currentBoardId ? { boardId: currentBoardId } : {})),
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
  shuttingDown = true
  clearInterval(heartbeatTimer)
  clearInterval(diagTimer)
  if (infoGuardTimer) clearInterval(infoGuardTimer)
  if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null }
  for (const [, p] of capturePending) { try { clearTimeout(p.timer); p.resolve({ pngBase64: '' }) } catch {} }
  capturePending.clear()
  // 只有 infoFile 仍属于本进程时才删除（防止孤儿退出时误删新接管守护进程的信息文件）
  try {
    const cur = JSON.parse(fs.readFileSync(infoFile, 'utf8'))
    if (cur && cur.pid === process.pid) fs.unlinkSync(infoFile)
  } catch {}
  try { postAppEvents([{ type: 'companion_config', active: false }]).catch(() => {}) } catch {}
  try { ocrChild?.kill('SIGKILL') } catch {}
  stopLocalOcrWorker()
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
    try {
      const st = fs.statSync(errLogFile)
      if (st.size > 2 * 1024 * 1024) {
        try { fs.unlinkSync(errLogFile + '.old') } catch {}
        fs.renameSync(errLogFile, errLogFile + '.old')
      }
    } catch {}
    const line = `[${new Date().toISOString()}] ${kind}: ${err?.stack || String(err)}\n`
    fs.appendFileSync(errLogFile, line, 'utf8')
  } catch {}
}
process.on('unhandledRejection', (err) => { logBridgeError('unhandledRejection', err) })
process.on('uncaughtException', (err) => { logBridgeError('uncaughtException', err) })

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

// 启动清扫 1 小时前残留的桥临时截图（强杀残留 PNG 不再永久堆积）
try {
  for (const f of fs.readdirSync(os.tmpdir())) {
    if (!/^ai-(live-turn|snap)-.*\.png$/.test(f)) continue
    try {
      const fp = path.join(os.tmpdir(), f)
      if (Date.now() - fs.statSync(fp).mtimeMs > 3600 * 1000) fs.unlinkSync(fp)
    } catch {}
  }
} catch {}

// 孤儿守护自检：infoFile 被新桥接管（pid 不同）时立即自退；infoFile 连续消失 ~25s 时也自退（防强杀后心跳永驻）
let missingInfoStreak = 0
const infoGuardTimer = setInterval(() => {
  if (cleaned) return
  try {
    const raw = fs.readFileSync(infoFile, 'utf8')
    const cur = JSON.parse(raw)
    if (cur && cur.pid && cur.pid !== process.pid) { cleanupAndExit(0); return }
    missingInfoStreak = 0
  } catch {
    missingInfoStreak++
    if (missingInfoStreak >= 5) cleanupAndExit(0)
  }
}, 5000)
infoGuardTimer.unref?.()

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  fs.writeFileSync(infoFile, JSON.stringify({ port, token: bridgeToken, pid: process.pid, startedAt: Date.now() }), 'utf8')
})
