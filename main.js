// Electron 主进程:加载白板界面 + 本地自动备份
const { app, BrowserWindow, ipcMain, shell } = require('electron')
const path = require('path')
const fs = require('fs')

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
  fs.mkdirSync(path.join(dir, 'results'), { recursive: true })
  return dir
}

function ensurePluginsDir() {
  const dir = PLUGINS_DIR()
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function atomicWriteFile(file, data) {
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

// Agent 友好导出:current.json / current.png / current.svg(+ boards/<id>.* 副本)
// 供本机 MCP server / 外部 agent 读取当前白板
ipcMain.handle('dsh:save-agent-export', async (_evt, payload) => {
  try {
    if (!payload || typeof payload !== 'object' || typeof payload.json !== 'string') {
      return { ok: false, error: 'invalid payload' }
    }
    if (payload.json.length > 50 * 1024 * 1024) return { ok: false, error: 'agent export too large (>50MB)' }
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
      atomicWriteFile(
        path.join(dir, 'boards-index.json'),
        JSON.stringify({ updatedAt: new Date().toISOString(), boards: payload.boards }, null, 2),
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

ipcMain.handle('dsh:get-agent-dir', async () => {
  try { return { ok: true, dir: ensureAgentDir() } } catch (err) { return { ok: false, error: String(err) } }
})

// Agent 写回:命令队列(commands/*.json)由渲染层轮询执行,结果写 results/*.json
ipcMain.handle('dsh:poll-agent-commands', async () => {
  try {
    const dir = path.join(ensureAgentDir(), 'commands')
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.endsWith('.tmp'))
    const commands = []
    for (const f of files.slice(0, 20)) {
      try {
        const raw = fs.readFileSync(path.join(dir, f), 'utf8')
        const data = JSON.parse(raw)
        if (data && typeof data === 'object' && typeof data.id === 'string') commands.push(data)
      } catch {}
    }
    commands.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
    return { ok: true, commands }
  } catch (err) {
    return { ok: false, error: String(err), commands: [] }
  }
})

ipcMain.handle('dsh:finish-agent-command', async (_evt, id, result) => {
  try {
    if (typeof id !== 'string' || !id) return { ok: false, error: 'invalid command id' }
    const safe = SAFE_ID(id)
    const dir = ensureAgentDir()
    const payload = { id, finishedAt: new Date().toISOString(), ...(result && typeof result === 'object' ? result : { ok: false, error: 'invalid result' }) }
    atomicWriteFile(path.join(dir, 'results', `${safe}.json`), JSON.stringify(payload))
    try { fs.unlinkSync(path.join(dir, 'commands', `${safe}.json`)) } catch {}
    return { ok: true }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
})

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
}

function stopAgentHeartbeat() {
  if (agentHeartbeatTimer) { clearInterval(agentHeartbeatTimer); agentHeartbeatTimer = null }
  try { fs.unlinkSync(path.join(AGENT_DIR(), 'app-heartbeat.json')) } catch {}
}

// AI 协作开关:默认关闭;关闭后不写心跳/不提供 agent 写入(渲染层也停止导出与轮询)
ipcMain.handle('dsh:set-agent-enabled', async (_evt, enabled) => {
  try {
    if (enabled) startAgentHeartbeat()
    else stopAgentHeartbeat()
    return { ok: true, enabled: !!enabled }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
})

// 备份当前白板:写 {boardId}.json(原子写:先 .tmp 再重命名,旧 latest 转 .prev.json)
ipcMain.handle('dsh:backup', async (_evt, payload) => {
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
    const tmp = file + '.tmp'
    if (fs.existsSync(file)) {
      try { fs.copyFileSync(file, prev) } catch {}
    }
    fs.writeFileSync(tmp, serialized, 'utf8')
    fs.renameSync(tmp, file)
    return { ok: true, file, size: serialized.length, savedAt: payload.savedAt }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
})

ipcMain.handle('dsh:load-backup', async (_evt, boardId) => {
  try {
    const dir = BACKUP_DIR()
    const file = path.join(dir, `${SAFE_ID(boardId)}.json`)
    if (!fs.existsSync(file)) return { ok: false, error: 'no backup for this board' }
    const raw = fs.readFileSync(file, 'utf8')
    const payload = JSON.parse(raw)
    return { ok: true, payload, file, mtime: fs.statSync(file).mtimeMs }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
})

ipcMain.handle('dsh:list-backups', async () => {
  try {
    const dir = BACKUP_DIR()
    if (!fs.existsSync(dir)) return { ok: true, backups: [] }
    const backups = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json') && !f.endsWith('.prev.json'))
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

ipcMain.handle('dsh:open-backups', async () => {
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
ipcMain.handle('dsh:list-plugins', async () => {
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

ipcMain.handle('dsh:open-plugins', async () => {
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
      preload: path.join(__dirname, 'preload.js'),
      // 白板绘制不能因窗口被其它窗口部分遮挡/多屏切焦点而被 Chromium 节流停掉 rAF
      backgroundThrottling: false,
    },
  })
  win.loadFile(path.join(__dirname, 'index.html'))
}

app.whenReady().then(() => {
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  if (agentHeartbeatTimer) clearInterval(agentHeartbeatTimer)
})

app.on('window-all-closed', () => {
  app.quit()
})
