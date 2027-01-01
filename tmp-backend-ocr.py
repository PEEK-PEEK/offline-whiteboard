import io

# ---------- 0) worker conf precision ----------
pw = 'scripts/local-ocr-worker.mjs'
w = io.open(pw, encoding='utf-8').read()
old_conf = """    for (let c = 0; c < C; c += 4) { const d = data[rowOff + c] - bv; sumExp += d > -20 ? Math.exp(d) : 0 }
    const approxConf = 1 / Math.max(1, sumExp * 0.25)"""
new_conf = """    for (let c = 0; c < C; c++) { const d = data[rowOff + c] - bv; if (d > -40) sumExp += Math.exp(d) }
    const approxConf = 1 / Math.max(1, sumExp)"""
assert old_conf in w
w = w.replace(old_conf, new_conf, 1)
w = w.replace("import { pathToFileURL, fileURLToPath } from 'node:url'", "import { pathToFileURL } from 'node:url'")
w = w.replace("\nvoid fileURLToPath\n", "\n")
io.open(pw, 'w', encoding='utf-8', newline='\n').write(w)

# ---------- 1) main.js IPC ----------
m = io.open('main.js', encoding='utf-8').read()
if "require('node:url')" not in m and "require('url')" not in m:
    m = m.replace("const crypto = require('node:crypto')", "const crypto = require('node:crypto')\nconst { pathToFileURL } = require('node:url')", 1)
    if "pathToFileURL" not in m:
        m = "const { pathToFileURL } = require('node:url')\n" + m

anchor_ipc = "  handleTrusted('dsh:get-plugins-dir', async () => {"
ipc_code = '''  // ---- 本地离线识字组件（可选下载）与手写识别配置 IPC（下载源固定白名单，不膨胀绿色包） ----
  const localOcrDir = () => path.join(ensureAgentDir(), 'local-ocr')
  const perceptionCfgFile = () => path.join(ensureAgentDir(), 'companion-perception.json')
  let localOcrDownloadPromise = null
  let localOcrProgress = { phase: 'idle', percent: 0, message: '' }

  const readPerceptionCfg = () => {
    try {
      const o = JSON.parse(fs.readFileSync(perceptionCfgFile(), 'utf8'))
      return o && typeof o === 'object' ? o : {}
    } catch { return {} }
  }
  const writePerceptionCfg = (patch) => {
    const next = { ...readPerceptionCfg(), ...patch }
    atomicWriteFile(perceptionCfgFile(), JSON.stringify(next, null, 2))
    return next
  }
  const pushLocalOcrProgress = (p) => {
    localOcrProgress = p
    for (const win of BrowserWindow.getAllWindows()) {
      try { win.webContents.send('dsh:local-ocr-progress', p) } catch {}
    }
  }

  handleTrusted('dsh:get-local-ocr-info', async () => {
    const dir = localOcrDir()
    const cfg = readPerceptionCfg()
    let installed = false, sizeBytes = 0
    try {
      for (const f of ['ort.node.cjs', 'ort-wasm-simd.wasm', 'rec.onnx', 'ppocr_keys_v1.txt']) {
        const st = fs.statSync(path.join(dir, f))
        if (!st.size) return null
        sizeBytes += st.size
      }
      installed = fs.existsSync(path.join(dir, 'node_modules', 'onnxruntime-common', 'package.json')) && sizeBytes > 10 * 1024 * 1024
    } catch {}
    const key = String(cfg.visionApiKey || '')
    return {
      ok: true,
      installed,
      downloading: !!localOcrDownloadPromise,
      dir,
      sizeBytes,
      progress: localOcrProgress,
      enabled: cfg.localOcrEnabled !== false && installed,
      config: {
        visionEnabled: cfg.visionEnabled !== false,
        baseUrl: String(cfg.visionBaseUrl || ''),
        model: String(cfg.visionModel || ''),
        hasApiKey: !!key,
        apiKeyMasked: key ? '••••••••' + key.slice(-4) : '',
      },
    }
  })

  handleTrusted('dsh:save-perception-config', async (_evt, payload) => {
    try {
      const p = payload && typeof payload === 'object' ? payload : {}
      const patch = {}
      if (typeof p.visionEnabled === 'boolean') patch.visionEnabled = p.visionEnabled
      if (typeof p.localOcrEnabled === 'boolean') patch.localOcrEnabled = p.localOcrEnabled
      if (typeof p.baseUrl === 'string') {
        const b = p.baseUrl.trim()
        if (b && (!/^https?:\\/\\//i.test(b) || b.length > 300)) return { ok: false, error: '接口地址需以 http:// 或 https:// 开头，且不超过 300 字符' }
        patch.visionBaseUrl = b
      }
      if (typeof p.model === 'string') patch.visionModel = p.model.trim().slice(0, 120)
      if (p.clearApiKey === true) patch.visionApiKey = ''
      else if (typeof p.apiKey === 'string' && p.apiKey.trim()) {
        const k = p.apiKey.trim()
        if (k.length > 300) return { ok: false, error: 'API Key 过长' }
        patch.visionApiKey = k
      }
      const next = writePerceptionCfg(patch)
      return { ok: true, saved: true, visionEnabled: next.visionEnabled !== false, localOcrEnabled: next.localOcrEnabled !== false }
    } catch (err) { return { ok: false, error: String(err?.message || err) } }
  })

  handleTrusted('dsh:download-local-ocr', async () => {
    if (localOcrDownloadPromise) return { ok: false, downloading: true, error: '本地识字组件正在下载中，请稍候' }
    localOcrProgress = { phase: 'start', percent: 1, message: '准备下载本地离线识字组件…' }
    localOcrDownloadPromise = (async () => {
      try {
        const modUrl = pathToFileURL(path.join(__dirname, 'scripts', 'local-ocr-installer.mjs')).href
        const mod = await import(modUrl)
        const r = await mod.installLocalOcr(localOcrDir(), pushLocalOcrProgress)
        if (r.ok) writePerceptionCfg({ localOcrEnabled: true })
        return r
      } catch (err) {
        const msg = String(err?.message || err)
        pushLocalOcrProgress({ phase: 'error', percent: 0, message: '安装失败：' + msg })
        return { ok: false, error: msg }
      } finally {
        localOcrDownloadPromise = null
      }
    })()
    return localOcrDownloadPromise
  })

  handleTrusted('dsh:remove-local-ocr', async () => {
    try {
      const dir = localOcrDir()
      fs.rmSync(dir, { recursive: true, force: true })
      writePerceptionCfg({ localOcrEnabled: false })
      localOcrProgress = { phase: 'idle', percent: 0, message: '已移除本地离线识字组件' }
      return { ok: true }
    } catch (err) { return { ok: false, error: String(err?.message || err) } }
  })

'''
assert anchor_ipc in m
m = m.replace(anchor_ipc, ipc_code + anchor_ipc, 1)
io.open('main.js', 'w', encoding='utf-8', newline='\n').write(m)
print('main.js local-ocr IPC added')

# ---------- 2) preload.js ----------
pr = io.open('preload.js', encoding='utf-8').read()
old_exp = "  openPlugins: () => ipcRenderer.invoke('dsh:open-plugins'),"
new_exp = old_exp + """
  getLocalOcrInfo: () => ipcRenderer.invoke('dsh:get-local-ocr-info'),
  downloadLocalOcr: () => ipcRenderer.invoke('dsh:download-local-ocr'),
  removeLocalOcr: () => ipcRenderer.invoke('dsh:remove-local-ocr'),
  savePerceptionConfig: (payload) => ipcRenderer.invoke('dsh:save-perception-config', payload),
  onLocalOcrProgress: (cb) => {
    if (typeof cb !== 'function') return () => {}
    const listener = (_evt, p) => cb(p)
    ipcRenderer.on('dsh:local-ocr-progress', listener)
    return () => ipcRenderer.removeListener('dsh:local-ocr-progress', listener)
  },"""
assert old_exp in pr
pr = pr.replace(old_exp, new_exp, 1)
io.open('preload.js', 'w', encoding='utf-8', newline='\n').write(pr)
print('preload.js updated')

# ---------- 3) sync-software.mjs ----------
ps = 'scripts/sync-software.mjs'
s = io.open(ps, encoding='utf-8').read()
s = s.replace("for (const f of ['ai-companion-daemon.mjs', 'win-ocr-worker.ps1', 'ai-companion.mjs']) {",
              "for (const f of ['ai-companion-daemon.mjs', 'win-ocr-worker.ps1', 'ai-companion.mjs', 'local-ocr-installer.mjs', 'local-ocr-worker.mjs']) {", 1)
io.open(ps, 'w', encoding='utf-8', newline='\n').write(s)
print('sync-software updated')

# ---------- 4) daemon local OCR & perception config integration ----------
pd = 'scripts/ai-companion-daemon.mjs'
d = io.open(pd, encoding='utf-8').read()

# perception config helper + local OCR worker pool before "async function recognizeWithFastVision"
anchor_fv = "async function recognizeWithFastVision(imagePaths) {"
new_helpers = '''// ---------- 感知配置与本地离线识字（可选下载 PP-OCRv4 WASM） ----------
const perceptionFile = path.join(path.dirname(appEndpointFile), 'companion-perception.json')
const localOcrDir = path.join(path.dirname(appEndpointFile), 'local-ocr')
let percepCache = { mtimeMs: -1, data: {} }

function readPerceptionCfg() {
  try {
    const st = fs.statSync(perceptionFile)
    if (st.mtimeMs !== percepCache.mtimeMs) {
      try { percepCache = { mtimeMs: st.mtimeMs, data: JSON.parse(fs.readFileSync(perceptionFile, 'utf8')) || {} } }
      catch { percepCache = { mtimeMs: st.mtimeMs, data: {} } }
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
    const url = customBase.endsWith('/chat/completions') ? customBase : customBase.replace(/\\/+$/, '') + '/chat/completions'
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
let localOcrKillTimer = null

function stopLocalOcrWorker() {
  if (localOcrIdleTimer) { clearTimeout(localOcrIdleTimer); localOcrIdleTimer = null }
  if (localOcrKillTimer) { clearTimeout(localOcrKillTimer); localOcrKillTimer = null }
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
      while ((idx = localOcrBuf.indexOf('\\n')) >= 0) {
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
    if (localOcrKillTimer) clearTimeout(localOcrKillTimer)
    const child = localOcrChild
    const sendNow = () => {
      if (localOcrChild !== child) { resolve({ text: '', error: 'local-ocr-restarted' }); return }
      const id = 'loc-' + (++localOcrReqId)
      const timer = setTimeout(() => {
        if (localOcrPending.has(id)) { localOcrPending.delete(id); resolve({ text: '', error: 'local-ocr-timeout' }) }
      }, timeoutMs)
      localOcrPending.set(id, { resolve, timer })
      try { child.stdin.write(JSON.stringify({ id, path: pngPath }) + '\\n', 'utf8') }
      catch { clearTimeout(timer); localOcrPending.delete(id); resolve({ text: '', error: 'local-ocr-stdin' }) }
    }
    if (localOcrReady) { sendNow(); return }
    const t0 = Date.now()
    const poll = setInterval(() => {
      if (localOcrChild !== child || child.exitCode != null) { clearInterval(poll); clearTimeout(killTimer); resolve({ text: '', error: 'local-ocr-start-failed' }); return }
      if (localOcrReady) { clearInterval(poll); clearTimeout(killTimer); sendNow() }
    }, 40)
    const killTimer = setTimeout(() => { clearInterval(poll); resolve({ text: '', error: 'local-ocr-init-timeout' }) }, 8000)
    void t0
  })
}

async function runLocalOcrBatch(tilePaths) {
  const t0 = Date.now()
  const results = await Promise.all(tilePaths.map((p) => runLocalOcrOne(p)))
  if (localOcrChild) scheduleLocalOcrIdleStop()
  return { text: results.map((r) => String(r.text || '').trim()).filter(Boolean).join(' ').trim(), ms: Date.now() - t0 }
}

'''
assert anchor_fv in d
d = d.replace(anchor_fv, new_helpers + anchor_fv, 1)

# recognizeWithFastVision accepts per-call settings
old_fv_sig = "async function recognizeWithFastVision(imagePaths) {\n  if (!visionEndpointUrl || !visionApiKey || !imagePaths.length) return { text: '', ms: 0, err: 'no-vision-endpoint-configured' }"
new_fv_sig = "async function recognizeWithFastVision(imagePaths, overrideCfg = null) {\n  const url = overrideCfg ? overrideCfg.url : visionEndpointUrl\n  const key = overrideCfg ? overrideCfg.key : visionApiKey\n  const model = overrideCfg ? overrideCfg.model : FAST_VISION_MODEL\n  if (!url || !key || !imagePaths.length) return { text: '', ms: 0, err: 'no-vision-endpoint-configured' }"
assert old_fv_sig in d
d = d.replace(old_fv_sig, new_fv_sig, 1)
d = d.replace("    const res = await fetch(visionEndpointUrl, {\n      method: 'POST',\n      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + visionApiKey },",
              "    const res = await fetch(url, {\n      method: 'POST',\n      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + key },", 1)
d = d.replace("        model: FAST_VISION_MODEL,\n        enable_thinking: false,", "        model,\n        enable_thinking: false,", 1)

# /next-turn recognition pipeline: typedText short-circuit + localOcr/vision/WinOcr
old_pipe = """              const [ocrResults, vis] = await Promise.all([
                Promise.all(tilePaths.map(async (pth) => {
                  const ocr = await runOcr(pth)
                  return { pth, text: cleanOcrOne(ocr.text), err: String(ocr.error || '') }
                })),
                recognizeWithFastVision(tilePaths),
              ])
              visionText = vis.text || ''
              visionMs = vis.ms || 0
              visionErr = vis.err || ''"""
new_pipe = """              const typedNow = batch.filter((b) => b.text && b.text.trim()).map((b) => b.text.trim()).join(' | ')
              const drawCountNow = batch.filter((b) => b.type === 'draw').length
              const visCfg = getVisionSettings()
              const localOcrOn = readPerceptionCfg().localOcrEnabled !== false && isLocalOcrInstalledHere()
              if (typedNow && drawCountNow === 0) {
                // 纯文本框/便签内容直接读文字，零 OCR/网络等待
                ocrText = typedNow
              } else {
                const [ocrResults, vis, loc] = await Promise.all([
                  // 已安装本地 ONNX OCR 时不必同时跑 Windows 印刷体 OCR（省 CPU/内存）；否则用 WinOCR 兜底
                  localOcrOn || (visCfg.enabled && visCfg.url)
                    ? Promise.resolve([])
                    : Promise.all(tilePaths.map(async (pth) => {
                        const ocr = await runOcr(pth)
                        return { pth, text: cleanOcrOne(ocr.text), err: String(ocr.error || '') }
                      })),
                  visCfg.enabled && visCfg.url ? recognizeWithFastVision(tilePaths, visCfg) : Promise.resolve({ text: '', ms: 0, err: 'vision-disabled' }),
                  localOcrOn ? runLocalOcrBatch(tilePaths) : Promise.resolve({ text: '', ms: 0 }),
                ])
                visionText = vis.text || ''
                visionMs = vis.ms || 0
                visionErr = vis.err || ''
                localOcrText = loc.text || ''
                localOcrMs = loc.ms || 0"""
assert old_pipe in d
d = d.replace(old_pipe, new_pipe, 1)

# declare localOcrText/localOcrMs vars near visionText
d = d.replace("            let visionErr = ''\n            let viewportBounds = null",
              "            let visionErr = ''\n            let localOcrText = ''\n            let localOcrMs = 0\n            let viewportBounds = null", 1)
# `for (const r of ocrResults)` runs on [] fine -> ocrText stays '' unless winOCR used; in typedNow branch ocrText set typedNow (also typedText later same, harmless)

# turn.text priority: typedText > visionText > localOcrText > cleanOcr
old_turn_text = "              text: visionText || typedText || cleanOcr || '',"
new_turn_text = "              text: typedText || visionText || localOcrText || cleanOcr || '',\n              localOcrText,\n              localOcrMs,"
assert old_turn_text in d
d = d.replace(old_turn_text, new_turn_text, 1)
d = d.replace("            text: visionText || typedText || cleanOcr || '',", "            text: typedText || visionText || localOcrText || cleanOcr || '',", 1)
# find actual indentation in turn object
import re as _re
m_t = _re.search(r"text: [^\n]*visionText[^\n]*\|\| ''\s*,", d)
if m_t and m_t.group(0) == "text: visionText || typedText || cleanOcr || '',":
    d = d[:m_t.start()] + "text: typedText || visionText || localOcrText || cleanOcr || '',\n              localOcrText,\n              localOcrMs," + d[m_t.end():]

# /health expose local ocr state
old_h_state = "        appEndpointFile, visionConfigured: !!visionEndpointUrl, visionModel: FAST_VISION_MODEL,"
new_h_state = """        appEndpointFile,
        visionConfigured: getVisionSettings().enabled && !!getVisionSettings().url,
        visionModel: getVisionSettings().model,
        localOcrInstalled: isLocalOcrInstalledHere(),
        localOcrEnabled: readPerceptionCfg().localOcrEnabled !== false && isLocalOcrInstalledHere(),"""
assert old_h_state in d
d = d.replace(old_h_state, new_h_state, 1)

# cleanup local OCR worker on daemon exit
d = d.replace("  try { ocrChild?.kill('SIGKILL') } catch {}", "  try { ocrChild?.kill('SIGKILL') } catch {}\n  stopLocalOcrWorker()", 1)

io.open(pd, 'w', encoding='utf-8', newline='\n').write(d)
print('daemon local OCR integrated')
