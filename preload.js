const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  state: () => ipcRenderer.invoke('get-state'),
  startEngine: () => ipcRenderer.invoke('start-engine'),
  stopEngine: () => ipcRenderer.invoke('stop-engine'),
  startContainer: () => ipcRenderer.invoke('start-container'),
  stopContainer: () => ipcRenderer.invoke('stop-container'),
  listDir: p => ipcRenderer.invoke('list-dir', p),
  searchXiaoya: (kw, type) => ipcRenderer.invoke('search-xiaoya', kw, type),
  enqueue: (p, names) => ipcRenderer.invoke('enqueue', p, names),
  cancelItem: key => ipcRenderer.invoke('cancel-item', key),
  clearDone: () => ipcRenderer.invoke('clear-done'),
  saveSettings: s => ipcRenderer.invoke('save-settings', s),
  chooseDir: () => ipcRenderer.invoke('choose-dir'),
  openDownloadDir: () => ipcRenderer.invoke('open-download-dir'),
  openExternal: url => ipcRenderer.invoke('open-external', url),
  getLog: n => ipcRenderer.invoke('get-log', n),
  clearLog: () => ipcRenderer.invoke('clear-log'),
  openLogFile: () => ipcRenderer.invoke('open-log-file'),
  refreshAliyunToken: kind => ipcRenderer.invoke('refresh-aliyun-token', kind),
  onState: cb => ipcRenderer.on('state', (_, s) => cb(s)),
});
