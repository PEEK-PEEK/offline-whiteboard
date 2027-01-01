// Electron preload:向页面暴露安全的桌面能力(自动备份/恢复白板快照)
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('dshDesktop', {
  backup: (payload) => ipcRenderer.invoke('dsh:backup', payload),
  listBackups: () => ipcRenderer.invoke('dsh:list-backups'),
  loadBackup: (boardId, which) => ipcRenderer.invoke('dsh:load-backup', boardId, which),
  openBackups: () => ipcRenderer.invoke('dsh:open-backups'),
  deleteBoardBackups: (boardId) => ipcRenderer.invoke('dsh:delete-board-backups', boardId),
  saveAgentExport: (payload) => ipcRenderer.invoke('dsh:save-agent-export', payload),
  getAgentDir: () => ipcRenderer.invoke('dsh:get-agent-dir'),
  pollAgentCommands: () => ipcRenderer.invoke('dsh:poll-agent-commands'),
  isAgentCommandCancelled: (id) => ipcRenderer.invoke('dsh:is-agent-command-cancelled', id),
  finishAgentCommand: (id, result) => ipcRenderer.invoke('dsh:finish-agent-command', id, result),
  setAgentEnabled: (enabled) => ipcRenderer.invoke('dsh:set-agent-enabled', enabled),
  listPlugins: () => ipcRenderer.invoke('dsh:list-plugins'),
  getPluginsDir: () => ipcRenderer.invoke('dsh:get-plugins-dir'),
  getDataLocation: () => ipcRenderer.invoke('dsh:get-data-location'),
  changeDataLocation: (targetPath) => ipcRenderer.invoke('dsh:change-data-location', targetPath),
  openDataDir: () => ipcRenderer.invoke('dsh:open-data-dir'),
  openLegacyDataDir: () => ipcRenderer.invoke('dsh:open-legacy-data-dir'),
  pickImportFiles: () => ipcRenderer.invoke('dsh:pick-import-files'),
  openBrowserMigratePage: () => ipcRenderer.invoke('dsh:open-browser-migrate-page'),
  openPlugins: () => ipcRenderer.invoke('dsh:open-plugins'),
  getLocalOcrInfo: () => ipcRenderer.invoke('dsh:get-local-ocr-info'),
  downloadLocalOcr: () => ipcRenderer.invoke('dsh:download-local-ocr'),
  removeLocalOcr: () => ipcRenderer.invoke('dsh:remove-local-ocr'),
  savePerceptionConfig: (payload) => ipcRenderer.invoke('dsh:save-perception-config', payload),
  onLocalOcrProgress: (cb) => {
    if (typeof cb !== 'function') return () => {}
    const listener = (_evt, p) => cb(p)
    ipcRenderer.on('dsh:local-ocr-progress', listener)
    return () => ipcRenderer.removeListener('dsh:local-ocr-progress', listener)
  },
  onAiLiveEvents: (cb) => {
    if (typeof cb !== 'function') return () => {}
    const listener = (_evt, events) => cb(events)
    ipcRenderer.on('dsh:ai-live-events', listener)
    return () => ipcRenderer.removeListener('dsh:ai-live-events', listener)
  },
})
