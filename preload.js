// Electron preload:向页面暴露安全的桌面能力(自动备份/恢复白板快照)
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('dshDesktop', {
  backup: (payload) => ipcRenderer.invoke('dsh:backup', payload),
  listBackups: () => ipcRenderer.invoke('dsh:list-backups'),
  loadBackup: (boardId) => ipcRenderer.invoke('dsh:load-backup', boardId),
  openBackups: () => ipcRenderer.invoke('dsh:open-backups'),
  saveAgentExport: (payload) => ipcRenderer.invoke('dsh:save-agent-export', payload),
  getAgentDir: () => ipcRenderer.invoke('dsh:get-agent-dir'),
  pollAgentCommands: () => ipcRenderer.invoke('dsh:poll-agent-commands'),
  finishAgentCommand: (id, result) => ipcRenderer.invoke('dsh:finish-agent-command', id, result),
  setAgentEnabled: (enabled) => ipcRenderer.invoke('dsh:set-agent-enabled', enabled),
  listPlugins: () => ipcRenderer.invoke('dsh:list-plugins'),
  openPlugins: () => ipcRenderer.invoke('dsh:open-plugins'),
})
