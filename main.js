// Electron 主进程:加载白板界面
const { app, BrowserWindow } = require('electron')
const path = require('path')

// 硬件加速与全屏游戏(GPU 独占)冲突会崩溃;2D 白板软件渲染足够。
// 想开回 GPU 加速:注释掉下一行
app.disableHardwareAcceleration()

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
