// Electron 主进程:加载白板界面 + 本地自动备份
const { app, BrowserWindow, ipcMain, shell } = require('electron')
const path = require('path')
const fs = require('fs')

const BACKUP_DIR = () => path.join(app.getPath('userData'), 'backups')
const SAFE_ID = (id) => String(id || 'board').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)

function ensureBackupDir() {
  const dir = BACKUP_DIR()
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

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

app.on('window-all-closed', () => {
  app.quit()
})
