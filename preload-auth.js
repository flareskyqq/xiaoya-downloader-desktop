const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('authApi', {
  onStatus: cb => ipcRenderer.on('auth-status', (_, s) => cb(s)),
});
