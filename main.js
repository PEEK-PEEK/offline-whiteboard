// Electron 主进程:加载白板界面 + 本地自动备份
const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron')
const path = require('path')
const fs = require('fs')
const crypto = require('crypto')
const http = require('http')
const { pathToFileURL } = require('url')

const BACKUP_DIR = () => path.join(app.getPath('userData'), 'backups')
const AGENT_DIR = () => path.join(app.getPath('userData'), 'agent')
const PLUGINS_DIR = () => path.join(app.getPath('userData'), 'plugins')
const SAFE_ID = (id) => String(id || 'board').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)

function ensureBackupDir() {
  const dir = BACKUP_DIR()
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function ensureAgentDir() {
  const dir = AGENT_DIR()
  fs.mkdirSync(path.join(dir, 'boards'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'commands'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'processing'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'results'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'cancelled'), { recursive: true })
  return dir
}

function ensurePluginsDir() {
  const dir = PLUGINS_DIR()
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function atomicWriteFile(file, data) {
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp'
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

async function atomicWriteFileAsync(file, data) {
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp'
  await fs.promises.writeFile(tmp, data)
  await fs.promises.rename(tmp, file)
}

// 只信任本窗口加载的本地 index.html 渲染进程(主 frame)发来的 IPC
function assertTrustedSender(event) {
  try {
    const frame = event && event.senderFrame
    if (!frame) return false
    if (!event.sender || frame !== event.sender.mainFrame) return false
    let rawUrl = ''
    try { rawUrl = decodeURIComponent(String(frame.url || '')) } catch { rawUrl = String(frame.url || '') }
    if (!rawUrl.startsWith('file://')) return false
    const pathname = rawUrl.split('#')[0].split('?')[0]
    return /\/index\.html$/i.test(pathname)
  } catch {
    return false
  }
}

function handleTrusted(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!assertTrustedSender(event)) throw new Error('untrusted sender')
    return fn(event, ...args)
  })
}

// 备份快照里的"可见内容形状"计数：tldraw getStoreSnapshot() = { store: { [recordId]: record }, schema }
// 同时兼容直接传记录 map 的形态；局部擦痕形状(dsh-erase)不算可见内容
function countContentShapes(snapshot) {
  try {
    if (!snapshot || typeof snapshot !== 'object') return 0
    const store = snapshot.store && typeof snapshot.store === 'object' && !Array.isArray(snapshot.store)
      ? snapshot.store
      : snapshot
    let count = 0
    for (const key of Object.keys(store)) {
      const r = store[key]
      if (r && typeof r === 'object' && r.typeName === 'shape' && r.type !== 'dsh-erase') count++
    }
    return count
  } catch {
    return 0
  }
}

let agentHeartbeatTimer = null
function startAgentHeartbeat() {
  if (agentHeartbeatTimer) { clearInterval(agentHeartbeatTimer); agentHeartbeatTimer = null }
  const dir = ensureAgentDir()
  const beat = () => {
    try {
      atomicWriteFile(path.join(dir, 'app-heartbeat.json'), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), version: app.getVersion() }))
    } catch {}
  }
  beat()
  agentHeartbeatTimer = setInterval(beat, 2000)
  startAiLiveServer()
}

function stopAgentHeartbeat() {
  if (agentHeartbeatTimer) { clearInterval(agentHeartbeatTimer); agentHeartbeatTimer = null }
  try { fs.unlinkSync(path.join(AGENT_DIR(), 'app-heartbeat.json')) } catch {}
  stopAiLiveServer()
}

// ---- AI 实时共画回环通道（仅监听 127.0.0.1，仅 AI 协作开关开启时存在；随机令牌校验） ----
let aiLiveServer = null
let aiLiveToken = ''
const AI_LIVE_EP_FILE = () => path.join(AGENT_DIR(), 'ai-live-endpoint.json')

function startAiLiveServer() {
  if (aiLiveServer) return
  try {
    const token = crypto.randomBytes(24).toString('hex')
    aiLiveToken = token
    const MAX_BODY_BYTES = 4 * 1024 * 1024
    const srv = http.createServer((req, res) => {
      let responded = false
      const sendJson = (code, obj) => {
        if (responded) return
        responded = true
        try {
          const body = JSON.stringify(obj)
          res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
          res.end(body)
        } catch {}
      }
      const hostHdr = String(req.headers.host || '')
      if (!hostHdr.startsWith('127.0.0.1:') && !hostHdr.startsWith('localhost:') && !hostHdr.startsWith('[::1]:')) {
        sendJson(403, { ok: false, error: 'invalid host' })
        return
      }
      if (req.headers['x-dsh-ai-token'] !== token) { sendJson(403, { ok: false, error: 'invalid token' }); return }
      if (req.method === 'GET' && req.url === '/ai-live/ping') { sendJson(200, { ok: true }); return }
      if (req.method !== 'POST' || req.url !== '/ai-live') { sendJson(404, { ok: false, error: 'not found' }); return }
      const chunks = []
      let bytes = 0
      req.on('data', (chunk) => {
        if (responded) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += buf.length
        if (bytes > MAX_BODY_BYTES) {
          // 先回 413 再断开请求流（避免先 req.destroy() 导致 413 永远发不出）
          sendJson(413, { ok: false, error: 'payload too large' })
          setImmediate(() => { try { req.destroy() } catch {} })
          return
        }
        chunks.push(buf)
      })
      req.on('end', () => {
        if (responded) return
        try {
          const raw = Buffer.concat(chunks, bytes).toString('utf8') // 跨 TCP 分片的 UTF-8 多字节完整解码
          const body = JSON.parse(raw || '{}')
          const events = Array.isArray(body.events) ? body.events.slice(0, 2000).filter((e) => e && typeof e === 'object') : null
          if (!events) { sendJson(400, { ok: false, error: 'events must be array' }); return }
          for (const w of BrowserWindow.getAllWindows()) {
            try { w.webContents.send('dsh:ai-live-events', events) } catch {}
          }
          sendJson(200, { ok: true, count: events.length })
        } catch (err) {
          sendJson(400, { ok: false, error: String(err?.message || err) })
        }
      })
      req.on('error', () => { try { res.destroy() } catch {} })
    })
    srv.headersTimeout = 10000
    srv.requestTimeout = 15000
    srv.maxConnections = 32
    srv.on('error', (err) => {
      console.warn('[ai-live] server error', err)
      try {
        const f = AI_LIVE_EP_FILE()
        const o = JSON.parse(fs.readFileSync(f, 'utf8'))
        if (o && o.pid === process.pid) fs.unlinkSync(f)
      } catch {}
      if (aiLiveServer === srv) aiLiveServer = null
    })
    srv.listen(0, '127.0.0.1', () => {
      // 防止 listen 完成前用户已关闭开关（close 在途）：只有当前服务器仍处于监听且 token 未轮换时才写 endpoint 文件
      if (aiLiveServer !== srv || !srv.listening || aiLiveToken !== token) return
      try {
        const port = srv.address().port
        atomicWriteFile(AI_LIVE_EP_FILE(), JSON.stringify({ port, token, pid: process.pid }))
      } catch (e) {
        console.warn('[ai-live] write endpoint failed', e)
      }
    })
    if (typeof srv.unref === 'function') srv.unref()
    aiLiveServer = srv
  } catch (e) {
    console.warn('[ai-live] start failed', e)
  }
}

function stopAiLiveServer() {
  const srv = aiLiveServer
  aiLiveServer = null
  aiLiveToken = ''
  if (srv) {
    try { srv.close(() => {}) } catch {}
    try { srv.closeAllConnections?.() } catch {}
  }
  // 主动通知渲染层关闭 AI 光标/停止遥测（即使本机 HTTP 端口马上关闭也能收到）
  for (const w of BrowserWindow.getAllWindows()) {
    try { w.webContents.send('dsh:ai-live-events', [{ type: 'companion_config', active: false }]) } catch {}
  }
  try {
    const f = AI_LIVE_EP_FILE()
    if (fs.existsSync(f)) {
      const o = JSON.parse(fs.readFileSync(f, 'utf8'))
      if (!o || o.pid === process.pid) fs.unlinkSync(f)
    }
  } catch {}
}

// ============================================================================
// 数据存放目录解析（便携模式：默认放在软件 exe 同级 data 目录，彻底离开 C 盘；支持自定义目录与自动迁移）
// 注意铁律：
//  1. 显式传入 --user-data-dir 或环境变量 WB_USER_DATA_DIR 时，绝不覆盖（测试隔离最高优先级）；
//  2. 开发未打包（!app.isPackaged）默认不自动改到软件目录，保持 Electron 默认路径；
//  3. 首次迁移只「复制」旧目录核心数据到目标目录，绝不删除或移动原目录任何文件（用户确认无误后可手动清理）。
// ============================================================================
const ORIGINAL_USER_DATA_DIR = app.getPath('userData')
let dataLocationState = {
  currentDir: ORIGINAL_USER_DATA_DIR,
  defaultDir: path.join(path.dirname(process.execPath), 'data'),
  legacyDir: ORIGINAL_USER_DATA_DIR,
  isDefaultPortable: false,
  migratedFrom: null,
  fallbackReason: null,
}

function canWriteDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const probe = path.join(dir, '.wb-write-test-' + process.pid)
    fs.writeFileSync(probe, 'ok')
    fs.unlinkSync(probe)
    return true
  } catch { return false }
}

function getDataConfigPaths() {
  const exeDir = path.dirname(process.execPath)
  const list = [path.join(exeDir, 'wb-data-config.json')]
  const fallbackList = [path.join(ORIGINAL_USER_DATA_DIR, 'wb-data-config.json')]
  return { primary: list[0], fallback: fallbackList[0], all: list.concat(fallbackList) }
}

function readCustomDataDirFromConfig() {
  const { all } = getDataConfigPaths()
  for (const p of all) {
    try {
      if (!fs.existsSync(p)) continue
      const cfg = JSON.parse(fs.readFileSync(p, 'utf8'))
      if (cfg && typeof cfg.customDataDir === 'string' && cfg.customDataDir.trim()) {
        const raw = cfg.customDataDir.trim()
        const dir = path.isAbsolute(raw) ? raw : path.resolve(path.dirname(p), raw)
        return dir
      }
    } catch {}
  }
  return null
}

function copyDataSubdirs(fromDir, toDir) {
  const subs = ['IndexedDB', 'Local Storage', 'Session Storage', 'backups', 'agent', 'plugins', 'blob_storage']
  let copiedAny = false
  for (const sub of subs) {
    const src = path.join(fromDir, sub)
    const dst = path.join(toDir, sub)
    try {
      if (!fs.existsSync(src)) continue
      if (fs.existsSync(dst) && fs.readdirSync(dst).length > 0) continue // 目标已有内容则不覆盖
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.cpSync(src, dst, {
        recursive: true,
        filter: (s) => {
          const base = path.basename(s)
          return base !== 'LOCK' && !base.endsWith('.lock') && !base.startsWith('Singleton')
        },
      })
      copiedAny = true
    } catch (err) {
      console.warn('[data-migrate] 复制子目录跳过:', sub, String(err && err.message || err))
    }
  }
  return copiedAny
}

function resolveDataLocationEarly() {
  const argvJoined = process.argv.join(' ')
  const explicitUserData = /--user-data-dir(?:=|\s)/i.test(argvJoined) || !!process.env.WB_USER_DATA_DIR
  if (explicitUserData) {
    dataLocationState = {
      ...dataLocationState,
      currentDir: app.getPath('userData'),
      isDefaultPortable: false,
    }
    return
  }
  const exeDir = path.dirname(process.execPath)
  const defaultPortable = path.join(exeDir, 'data')
  dataLocationState.defaultDir = defaultPortable
  if (!app.isPackaged) {
    dataLocationState.isDefaultPortable = false
    return
  }

  const customDir = readCustomDataDirFromConfig()
  const candidate = customDir || defaultPortable
  let target = candidate
  let fallbackReason = null
  if (!canWriteDir(candidate)) {
    fallbackReason = `目录不可写（例如软件放在受保护的系统目录）：${candidate}。本次仍使用原位置 ${ORIGINAL_USER_DATA_DIR}。`
    target = ORIGINAL_USER_DATA_DIR
  }

  // 在 Chromium 初始化 IndexedDB / LocalStorage 之前迁移旧数据（仅当目标还没有本地数据库时）
  try {
    const targetHasData = fs.existsSync(path.join(target, 'Local Storage')) || fs.existsSync(path.join(target, 'IndexedDB'))
    if (target !== ORIGINAL_USER_DATA_DIR && !targetHasData) {
      // 迁移来源：自定义目录优先从当前默认软件目录(若存在数据)或旧 C 盘目录迁入
      const sources = [defaultPortable, ORIGINAL_USER_DATA_DIR]
      for (const src of sources) {
        if (path.resolve(src) === path.resolve(target)) continue
        const srcHasData = fs.existsSync(path.join(src, 'Local Storage')) || fs.existsSync(path.join(src, 'IndexedDB'))
        if (!srcHasData) continue
        const ok = copyDataSubdirs(src, target)
        if (ok) {
          try {
            atomicWriteFile(path.join(target, '.wb-data-origin.json'), JSON.stringify({ migratedFrom: src, at: new Date().toISOString(), note: '旧目录原文件保留未删除' }))
          } catch {}
        }
        break
      }
    }
  } catch (err) {
    console.warn('[data-migrate] 启动迁移异常（不影响继续启动）:', err)
  }

  try {
    app.setPath('userData', target)
    app.setPath('sessionData', target)
  } catch (err) {
    target = ORIGINAL_USER_DATA_DIR
    fallbackReason = String(err && err.message || err)
  }

  let migratedFrom = null
  try {
    const markerPath = path.join(target, '.wb-data-origin.json')
    if (fs.existsSync(markerPath)) {
      const mObj = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
      if (mObj && mObj.migratedFrom) migratedFrom = mObj.migratedFrom
    }
  } catch {}

  dataLocationState = {
    currentDir: app.getPath('userData'),
    defaultDir: defaultPortable,
    legacyDir: ORIGINAL_USER_DATA_DIR,
    isDefaultPortable: path.resolve(target) === path.resolve(defaultPortable),
    migratedFrom,
    fallbackReason,
  }
}
resolveDataLocationEarly()

// 未经审批/锁以外的实例不注册任何 IPC 和窗口回调
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  // 第二个实例启动时激活第一个实例的窗口
  app.on('second-instance', () => {
    try {
      const win = BrowserWindow.getAllWindows()[0]
      if (!win) return
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    } catch {}
  })

  // Agent 友好导出:current.json / current.png / current.svg(+ boards/<id>.* 副本)
  // 供本机 MCP server / 外部 agent 读取当前白板
  handleTrusted('dsh:save-agent-export', async (_evt, payload) => {
    try {
      // 轻量 viewport/选区补丁：renderer 仅发小 IPC，主进程读取既有 JSON 并原子更新元信息，
      // 不做整板 PNG/SVG 重渲（纯平移/缩放/选择变化也能让 AI/MCP 读到最新 viewport/selectedShapeIds）。
      if (payload && typeof payload === 'object' && payload.viewportPatch === true) {
        if (typeof payload.boardId !== 'string' || !payload.viewport || typeof payload.viewport !== 'object') {
          return { ok: false, error: 'invalid viewport patch' }
        }
        const dir = ensureAgentDir()
        const boardDir = path.join(dir, 'boards')
        const id = SAFE_ID(payload.boardId)
        const patchOne = (file) => {
          try {
            const cur = JSON.parse(fs.readFileSync(file, 'utf8'))
            if (!cur || cur.board?.id !== payload.boardId) return false
            cur.viewport = payload.viewport
            cur.selectedShapeIds = Array.isArray(payload.selectedShapeIds) ? payload.selectedShapeIds.slice(0, 10000) : []
            cur.exportedAt = new Date().toISOString()
            atomicWriteFile(file, JSON.stringify(cur))
            return true
          } catch { return false }
        }
        const patched = (patchOne(path.join(boardDir, `${id}.json`)) ? 1 : 0) + (patchOne(path.join(dir, 'current.json')) ? 1 : 0)
        if (!patched) return { ok: false, patched: 0, error: 'no matching export json', dir }
        return { ok: true, patched, dir }
      }
      if (!payload || typeof payload !== 'object' || typeof payload.json !== 'string') {
        return { ok: false, error: 'invalid payload' }
      }
      if (payload.json.length > 50 * 1024 * 1024) return { ok: false, error: 'agent export too large (>50MB)' }
      if (typeof payload.pngBase64 === 'string' && payload.pngBase64.length > 32 * 1024 * 1024) {
        return { ok: false, error: 'agent export PNG too large (>32MB base64)' }
      }
      if (typeof payload.svg === 'string' && payload.svg.length > 32 * 1024 * 1024) {
        return { ok: false, error: 'agent export SVG too large (>32MB)' }
      }
      const dir = ensureAgentDir()
      const boardDir = path.join(dir, 'boards')
      const id = SAFE_ID(payload.boardId || 'board')
      atomicWriteFile(path.join(dir, 'current.json'), payload.json)
      atomicWriteFile(path.join(boardDir, `${id}.json`), payload.json)
      if (typeof payload.pngBase64 === 'string' && payload.pngBase64.length > 0) {
        const png = Buffer.from(payload.pngBase64, 'base64')
        atomicWriteFile(path.join(dir, 'current.png'), png)
        atomicWriteFile(path.join(boardDir, `${id}.png`), png)
      } else {
        try { fs.unlinkSync(path.join(dir, 'current.png')) } catch {}
        try { fs.unlinkSync(path.join(boardDir, `${id}.png`)) } catch {}
      }
      if (typeof payload.svg === 'string' && payload.svg.length > 0) {
        atomicWriteFile(path.join(dir, 'current.svg'), payload.svg)
        atomicWriteFile(path.join(boardDir, `${id}.svg`), payload.svg)
      } else {
        try { fs.unlinkSync(path.join(dir, 'current.svg')) } catch {}
        try { fs.unlinkSync(path.join(boardDir, `${id}.svg`)) } catch {}
      }
      if (Array.isArray(payload.boards)) {
        const boards = payload.boards.slice(0, 200).map((b) => {
          const o = b && typeof b === 'object' ? b : {}
          return {
            id: String(o.id == null ? '' : o.id).slice(0, 200),
            name: String(o.name == null ? '' : o.name).slice(0, 200),
          }
        })
        atomicWriteFile(
          path.join(dir, 'boards-index.json'),
          JSON.stringify({ updatedAt: new Date().toISOString(), boards }, null, 2),
        )
      }
      return {
        ok: true,
        dir,
        json: path.join(dir, 'current.json'),
        png: typeof payload.pngBase64 === 'string' && payload.pngBase64.length > 0 ? path.join(dir, 'current.png') : null,
        svg: typeof payload.svg === 'string' && payload.svg.length > 0 ? path.join(dir, 'current.svg') : null,
      }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  handleTrusted('dsh:get-agent-dir', async () => {
    try { return { ok: true, dir: ensureAgentDir() } } catch (err) { return { ok: false, error: String(err) } }
  })

  // Agent 写回:命令队列(commands/*.json)由渲染层轮询执行,结果写 results/*.json
  // 两阶段认领:commands -> processing(rename 原子移动) -> 渲染层执行 -> results;支持 cancelled 撤回标记
  handleTrusted('dsh:poll-agent-commands', async () => {
    try {
      try {
        const rdir = path.join(ensureAgentDir(), 'results')
        const now = Date.now()
        for (const rf of await fs.promises.readdir(rdir)) {
          if (!rf.endsWith('.json')) continue
          try {
            const rst = await fs.promises.stat(path.join(rdir, rf))
            if (now - rst.mtimeMs > 30 * 60 * 1000) await fs.promises.unlink(path.join(rdir, rf))
          } catch {}
        }
      } catch {}
      const dir = ensureAgentDir()
      const commandsDir = path.join(dir, 'commands')
      const processingDir = path.join(dir, 'processing')
      const cancelledDir = path.join(dir, 'cancelled')
      const now = Date.now()

      // 1. 回收 processing/ 中超过 5 分钟仍未完成的孤儿命令(改回 commands/ 供重新认领)
      try {
        for (const f of fs.readdirSync(processingDir)) {
          if (!f.endsWith('.json')) continue
          const src = path.join(processingDir, f)
          try {
            const st = fs.statSync(src)
            if (now - st.mtimeMs > 5 * 60 * 1000) {
              try { fs.renameSync(src, path.join(commandsDir, f)) } catch {}
            }
          } catch {}
        }
      } catch {}
      // 顺手清理 cancelled/ 下超过 10 分钟的过期标记(尽力而为)
      try {
        for (const f of fs.readdirSync(cancelledDir)) {
          const p = path.join(cancelledDir, f)
          try {
            const st = fs.statSync(p)
            if (now - st.mtimeMs > 10 * 60 * 1000) {
              try { fs.unlinkSync(p) } catch {}
            }
          } catch {}
        }
      } catch {}

      // 2. 单次扫描上限 200 个文件:先全部解析过滤出合法命令,再按 createdAt 排序取前 20 个
      //    (不能先 slice(0,20) 再解析——前 20 个坏文件会把后面的有效命令饿死)
      let files = []
      try {
        files = fs.readdirSync(commandsDir)
          .filter((f) => f.endsWith('.json') && !f.endsWith('.tmp'))
          .slice(0, 200)
      } catch { files = [] }
      const valid = []
      for (const f of files) {
        try {
          const raw = fs.readFileSync(path.join(commandsDir, f), 'utf8')
          const data = JSON.parse(raw)
          if (!data || typeof data !== 'object') continue
          if (typeof data.id !== 'string') continue
          if (SAFE_ID(data.id) !== data.id) continue
          if (f !== data.id + '.json') continue
          valid.push({ f, data })
        } catch {}
      }
      valid.sort((a, b) => String(a.data.createdAt || '').localeCompare(String(b.data.createdAt || '')))

      const commands = []
      for (const { f, data } of valid.slice(0, 20)) {
        const id = data.id
        // 3. 认领前检查撤回标记:已取消则删标记与命令文件,不返回
        const cancelFile = path.join(cancelledDir, id)
        if (fs.existsSync(cancelFile)) {
          try { fs.unlinkSync(cancelFile) } catch {}
          try { fs.unlinkSync(path.join(commandsDir, f)) } catch {}
          continue
        }
        // 4. rename 原子认领:成功才返回(证明没有其他轮询/实例抢走)
        try {
          fs.renameSync(path.join(commandsDir, f), path.join(processingDir, f))
          commands.push(data)
        } catch {}
      }
      return { ok: true, commands }
    } catch (err) {
      return { ok: false, error: String(err), commands: [] }
    }
  })

  handleTrusted('dsh:is-agent-command-cancelled', async (_evt, id) => {
    try {
      if (typeof id !== 'string' || SAFE_ID(id) !== id) return { ok: false, cancelled: false }
      const dir = ensureAgentDir()
      const marker = path.join(dir, 'cancelled', id)
      try { await fs.promises.access(marker) } catch { return { ok: true, cancelled: false } }
      // 已撤回：清理撤回标记、已认领未执行的 processing 文件与残留队列文件，且不写 results（MCP 已不再等待）
      for (const f of [marker, path.join(dir, 'processing', id + '.json'), path.join(dir, 'commands', id + '.json')]) {
        try { await fs.promises.unlink(f) } catch {}
      }
      return { ok: true, cancelled: true }
    } catch (err) {
      return { ok: false, cancelled: false, error: String(err) }
    }
  })

  handleTrusted('dsh:finish-agent-command', async (_evt, id, result) => {
    try {
      if (typeof id !== 'string' || !id || SAFE_ID(id) !== id) return { ok: false, error: 'invalid command id' }
      const dir = ensureAgentDir()
      const payload = { id, finishedAt: new Date().toISOString(), ...(result && typeof result === 'object' ? result : { ok: false, error: 'invalid result' }) }
      const serialized = JSON.stringify(payload)
      if (serialized.length > 10 * 1024 * 1024) return { ok: false, error: 'result payload too large' }
      atomicWriteFile(path.join(dir, 'results', `${id}.json`), serialized)
      // 无条件清理三个位置,保证取消/异常后也不残留重复执行
      for (const p of [
        path.join(dir, 'commands', `${id}.json`),
        path.join(dir, 'processing', `${id}.json`),
        path.join(dir, 'cancelled', id),
      ]) {
        try { fs.unlinkSync(p) } catch {}
      }
      return { ok: true }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  // AI 协作开关:默认关闭;关闭后不写心跳/不提供 agent 写入(渲染层也停止导出与轮询)
  handleTrusted('dsh:set-agent-enabled', async (_evt, enabled) => {
    try {
      if (enabled) startAgentHeartbeat()
      else stopAgentHeartbeat()
      return { ok: true, enabled: !!enabled }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  // 备份当前白板:异步原子写 {boardId}.json;三代轮转(prev2 <- prev <- latest);空快照保护
  handleTrusted('dsh:backup', async (_evt, payload) => {
    try {
      if (!payload || typeof payload !== 'object' || !payload.boardId || !payload.snapshot) {
        return { ok: false, error: 'invalid payload' }
      }
      const serialized = JSON.stringify(payload)
      if (serialized.length > 100 * 1024 * 1024) return { ok: false, error: 'backup too large (>100MB)' }
      const dir = ensureBackupDir()
      const id = SAFE_ID(payload.boardId)
      const file = path.join(dir, `${id}.json`)
      const prev = path.join(dir, `${id}.prev.json`)
      const prev2 = path.join(dir, `${id}.prev2.json`)

      let oldCount = 0
      try {
        const oldRaw = await fs.promises.readFile(file, 'utf8')
        try { oldCount = countContentShapes(JSON.parse(oldRaw).snapshot) } catch { oldCount = 0 }
      } catch {}
      const newCount = countContentShapes(payload.snapshot)
      if (oldCount > 0 && newCount === 0) {
        return {
          ok: false,
          skipped: true,
          error: '空快照保护：已拒绝用空白内容覆盖非空备份（可能是数据尚未加载完或存储异常）',
        }
      }

      // 正常写入前轮转备份:prev -> prev2,latest -> prev
      try {
        await fs.promises.access(prev)
        try { await fs.promises.copyFile(prev, prev2) } catch {}
      } catch {}
      try {
        await fs.promises.access(file)
        try { await fs.promises.copyFile(file, prev) } catch {}
      } catch {}

      await atomicWriteFileAsync(file, serialized)
      return { ok: true, file, size: Buffer.byteLength(serialized, 'utf8'), savedAt: payload.savedAt || new Date().toISOString() }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  // which: 'prev' -> {id}.prev.json; 'prev2' -> {id}.prev2.json; 其它 -> {id}.json
  handleTrusted('dsh:load-backup', async (_evt, boardId, which) => {
    try {
      const dir = BACKUP_DIR()
      const suffix = which === 'prev' ? '.prev.json' : which === 'prev2' ? '.prev2.json' : '.json'
      const file = path.join(dir, `${SAFE_ID(boardId)}${suffix}`)
      try {
        await fs.promises.access(file)
      } catch {
        return { ok: false, error: 'no backup for this board' }
      }
      const raw = await fs.promises.readFile(file, 'utf8')
      const payload = JSON.parse(raw)
      const st = await fs.promises.stat(file)
      return { ok: true, payload, file, mtime: st.mtimeMs, which: which || 'latest' }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  handleTrusted('dsh:list-backups', async () => {
    try {
      const dir = BACKUP_DIR()
      if (!fs.existsSync(dir)) return { ok: true, backups: [] }
      const backups = fs.readdirSync(dir)
        .filter((f) => f.endsWith('.json') && !f.endsWith('.prev.json') && !f.endsWith('.prev2.json'))
        .map((f) => {
          const st = fs.statSync(path.join(dir, f))
          return { file: f, mtime: st.mtimeMs, size: st.size }
        })
        .sort((a, b) => b.mtime - a.mtime)
      return { ok: true, backups, dir }
    } catch (err) {
      return { ok: false, error: String(err), backups: [] }
    }
  })

  handleTrusted('dsh:delete-board-backups', async (_evt, boardId) => {
    try {
      if (typeof boardId !== 'string' || !boardId) return { ok: false, error: 'invalid boardId' }
      const id = SAFE_ID(boardId)
      const dir = BACKUP_DIR()
      for (const suffix of ['.json', '.prev.json', '.prev2.json']) {
        try { await fs.promises.unlink(path.join(dir, id + suffix)) } catch {}
      }
      return { ok: true }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  handleTrusted('dsh:open-backups', async () => {
    try {
      const dir = ensureBackupDir()
      await shell.openPath(dir)
      return { ok: true, dir }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  // 本地插件目录:%APPDATA%\离线白板\plugins\*.js(目录不存在自动建)
  // 返回 { id, file, source },由渲染层在信任前提下执行
  handleTrusted('dsh:list-plugins', async () => {
    try {
      const dir = ensurePluginsDir()
      const files = fs.readdirSync(dir)
        .filter((f) => f.toLowerCase().endsWith('.js') && fs.statSync(path.join(dir, f)).isFile())
        .sort((a, b) => a.localeCompare(b))
      const plugins = []
      for (const file of files) {
        try {
          const source = fs.readFileSync(path.join(dir, file), 'utf8')
          if (source.length > 2 * 1024 * 1024) continue
          plugins.push({ id: 'local:' + file, file, source })
        } catch {}
      }
      return { ok: true, dir, plugins }
    } catch (err) {
      return { ok: false, error: String(err), plugins: [] }
    }
  })

  // ---- 本地离线识字组件（可选下载）与手写识别配置 IPC（下载源固定白名单，不膨胀绿色包） ----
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
        if (b && (!/^https?:\/\//i.test(b) || b.length > 300)) return { ok: false, error: '接口地址需以 http:// 或 https:// 开头，且不超过 300 字符' }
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

  // ---- 数据存放位置（查看 / 迁移更改 / 恢复默认）与旧 HTML 文件导入 IPC ----
  handleTrusted('dsh:get-data-location', async () => {
    try {
      return {
        ok: true,
        currentDir: dataLocationState.currentDir || app.getPath('userData'),
        defaultDir: dataLocationState.defaultDir,
        legacyDir: dataLocationState.legacyDir || ORIGINAL_USER_DATA_DIR,
        isDefaultPortable: !!dataLocationState.isDefaultPortable,
        migratedFrom: dataLocationState.migratedFrom,
        fallbackReason: dataLocationState.fallbackReason,
        legacyStillExists: fs.existsSync(dataLocationState.legacyDir || ORIGINAL_USER_DATA_DIR),
        isPackaged: app.isPackaged,
      }
    } catch (err) { return { ok: false, error: String(err && err.message || err) } }
  })

  handleTrusted('dsh:change-data-location', async (event, targetPath) => {
    try {
      if (!app.isPackaged) return { ok: false, error: '当前为源码开发模式（未打包），不支持自动迁移数据目录。' }
      const argvJoined = process.argv.join(' ')
      if (/--user-data-dir(?:=|\s)/i.test(argvJoined) || process.env.WB_USER_DATA_DIR) {
        return { ok: false, error: '当前实例使用了 --user-data-dir 指定目录，不允许运行中覆盖。' }
      }
      const curDir = app.getPath('userData')
      const defaultPortable = path.join(path.dirname(process.execPath), 'data')
      if (targetPath === '__pick__') {
        const win = BrowserWindow.fromWebContents(event.sender)
        const opts = { title: '选择白板数据保存目录', properties: ['openDirectory', 'createDirectory'] }
        const sel = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
        if (sel.canceled || !sel.filePaths?.[0]) return { ok: true, canceled: true }
        targetPath = sel.filePaths[0]
      }
      let target = defaultPortable
      let customValue = null
      if (targetPath && String(targetPath).trim()) {
        target = path.resolve(String(targetPath).trim())
        if (path.resolve(target) !== path.resolve(defaultPortable)) customValue = target
      }
      if (path.resolve(target) === path.resolve(curDir)) {
        return { ok: false, error: '目标目录与当前数据目录相同，无需更改。' }
      }
      // 防父子目录递归覆盖
      const rel1 = path.relative(curDir, target)
      const rel2 = path.relative(target, curDir)
      if (!rel1.startsWith('..') || !rel2.startsWith('..')) {
        return { ok: false, error: '目标目录不能与当前数据目录互为包含关系（父子目录），请选择独立的文件夹。' }
      }
      if (!canWriteDir(target)) return { ok: false, error: '目标目录不可写或无权限创建：' + target }

      // 1) 先确保渲染层把内存里未落盘的 IndexedDB 事务刷盘
      const win = BrowserWindow.fromWebContents(event.sender)
      if (win && !win.isDestroyed()) {
        await Promise.race([
          Promise.resolve(win.webContents.executeJavaScript('(window.__dshFlushBeforeQuit ? window.__dshFlushBeforeQuit() : Promise.resolve())', true)).catch(() => {}),
          new Promise((r) => setTimeout(r, 2000)),
        ])
      }

      // 2) 复制当前全部白板数据库、设置与备份到新目录（复制不删除原目录）
      copyDataSubdirs(curDir, target)
      try {
        atomicWriteFile(path.join(target, '.wb-data-origin.json'), JSON.stringify({ migratedFrom: curDir, at: new Date().toISOString(), note: '旧目录原文件保留未删除' }))
      } catch {}

      // 3) 写引导配置文件（优先 exe 同级，便于便携打包随目录移动；不可写则退回旧 userData）
      const cfgObj = JSON.stringify({ customDataDir: customValue || '' }, null, 2)
      const { primary, fallback } = getDataConfigPaths()
      let wrote = false
      try { atomicWriteFile(primary, cfgObj); wrote = true } catch {}
      if (!wrote) atomicWriteFile(fallback, cfgObj)
      // 若两处都已不存在 customDataDir（恢复默认），清理可能残留的旧 custom 配置指向
      if (!customValue) {
        try {
          for (const p of [primary, fallback]) {
            if (fs.existsSync(p) && path.resolve(JSON.parse(fs.readFileSync(p, 'utf8')).customDataDir || '') !== path.resolve(defaultPortable)) {
              atomicWriteFile(p, JSON.stringify({ customDataDir: '' }, null, 2))
            }
          }
        } catch {}
      }

      // 4) 正常退出并重启软件（走 before-quit / close 拦截完整落盘，绝不 app.exit 强杀）
      setTimeout(() => {
        try { app.relaunch() } catch {}
        try { app.quit() } catch {}
      }, 350)
      return { ok: true, restarting: true, targetDir: target }
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) }
    }
  })

  handleTrusted('dsh:open-data-dir', async () => {
    try { await shell.openPath(app.getPath('userData')); return { ok: true } } catch (err) { return { ok: false, error: String(err) } }
  })

  handleTrusted('dsh:open-legacy-data-dir', async () => {
    try { await shell.openPath(dataLocationState.legacyDir || ORIGINAL_USER_DATA_DIR); return { ok: true } } catch (err) { return { ok: false, error: String(err) } }
  })

  // 选择并解析本地白板文件（支持 .json / .tldr / 多板迁移包）
  handleTrusted('dsh:pick-import-files', async (event) => {
    try {
      const win = BrowserWindow.fromWebContents(event.sender)
      const opts = {
        title: '选择要导入的白板文件（可多选）',
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: '白板备份 / 迁移文件', extensions: ['json', 'tldr'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      }
      const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
      if (res.canceled || !res.filePaths?.length) return { ok: true, canceled: true, items: [], errors: [] }
      const { parseWhiteboardJsonText, dedupeName } = require('./scripts/import-parser.cjs')
      const usedNames = new Set()
      const items = []
      const errors = []
      const paths = res.filePaths.slice(0, 30)
      for (const file of paths) {
        try {
          const stat = fs.statSync(file)
          if (stat.size > 64 * 1024 * 1024) throw new Error('单个文件超过 64MB 上限')
          const text = fs.readFileSync(file, 'utf8')
          const parsed = parseWhiteboardJsonText(text, path.basename(file))
          for (const it of parsed) {
            items.push({ ...it, name: dedupeName(it.name, usedNames) })
          }
        } catch (err) {
          errors.push(`${path.basename(file)}：${String(err && err.message || err)}`)
        }
      }
      return { ok: true, canceled: false, items, errors, skippedNames: items.map((i) => i.name) }
    } catch (err) {
      return { ok: false, error: String(err && err.message || err), items: [], errors: [String(err)] }
    }
  })

  // 生成并打开浏览器迁移辅助页（供旧 HTML 版数据还留在浏览器 IndexedDB 中的用户一键导出）
  handleTrusted('dsh:open-browser-migrate-page', async () => {
    try {
      const modUrl = pathToFileURL(path.join(__dirname, 'scripts', 'browser-migrate-page.mjs')).href
      const mod = await import(modUrl)
      const html = mod.buildBrowserMigrateHtml()
      const outFile = path.join(ensureAgentDir(), 'browser-migrate.html')
      atomicWriteFile(outFile, html)
      const openErr = await shell.openPath(outFile)
      if (openErr) return { ok: false, error: openErr, filePath: outFile }
      return { ok: true, filePath: outFile }
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) }
    }
  })

  handleTrusted('dsh:get-plugins-dir', async () => {
    try { return { ok: true, dir: ensurePluginsDir() } } catch (err) { return { ok: false, error: String(err) } }
  })

  handleTrusted('dsh:open-plugins', async () => {
    try {
      const dir = ensurePluginsDir()
      await shell.openPath(dir)
      return { ok: true, dir }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  function createWindow() {
    const win = new BrowserWindow({
      width: 1280,
      height: 800,
      minWidth: 700,
      minHeight: 500,
      title: '离线白板',
      autoHideMenuBar: true,
      backgroundColor: '#f5f5f5',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, 'preload.js'),
        // 白板绘制不能因窗口被其它窗口部分遮挡/多屏切焦点而被 Chromium 节流停掉 rAF
        backgroundThrottling: false,
      },
    })
    const localFile = pathToFileURL(path.join(__dirname, 'index.html')).href
    // 所有新窗口一律拒绝;http/https 交给系统默认浏览器
    win.webContents.setWindowOpenHandler(({ url }) => {
      try {
        if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {})
      } catch {}
      return { action: 'deny' }
    })
    // 禁止导航到本地 index.html 之外的页面;外链交给系统浏览器
    win.webContents.on('will-navigate', (event, url) => {
      let isLocal = url === localFile
      if (!isLocal) {
        try { isLocal = decodeURIComponent(String(url)) === decodeURIComponent(localFile) } catch {}
      }
      if (isLocal) return
      event.preventDefault()
      try {
        if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {})
      } catch {}
    })
    // 关闭前 flush 握手:先让渲染端把最后节流队列里的修改落盘到 IndexedDB,再真正关闭窗口
    let allowClose = false
    let closeFlushStarted = false
    win.on('close', (e) => {
      if (allowClose) return
      e.preventDefault()
      if (closeFlushStarted) return
      closeFlushStarted = true
      const finishClose = () => {
        allowClose = true
        try { if (!win.isDestroyed()) win.close() } catch {}
      }
      Promise.race([
        Promise.resolve(win.webContents.executeJavaScript('(window.__dshFlushBeforeQuit ? window.__dshFlushBeforeQuit() : Promise.resolve())', true)).catch(() => {}),
        new Promise((r) => setTimeout(r, 500)),
      ]).then(finishClose, finishClose)
    })
    win.loadFile(path.join(__dirname, 'index.html'))
  }

  app.whenReady().then(() => {
    // 启动清扫上次崩溃/强杀残留的实时端口令牌与心跳文件（绝不残留可被误读的旧端点）
    try { fs.unlinkSync(path.join(AGENT_DIR(), 'ai-live-endpoint.json')) } catch {}
    try { fs.unlinkSync(path.join(AGENT_DIR(), 'app-heartbeat.json')) } catch {}
    createWindow()
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  // 退出时（无论哪个退出阶段）都清掉心跳文件,避免 MCP 误判软件仍在线
  app.on('before-quit', () => {
    stopAgentHeartbeat()
  })
  app.on('will-quit', () => {
    stopAgentHeartbeat()
  })

  app.on('window-all-closed', () => {
    app.quit()
  })
}
