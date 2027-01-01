const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('arisSettings', {
  read: () => ipcRenderer.invoke('aris-settings-read'),
  save: (data) => ipcRenderer.invoke('aris-settings-save', data),
  history: () => ipcRenderer.invoke('aris-history-read'),
  captureShortcut: (active) => ipcRenderer.send('aris-shortcut-capture', active === true)
});
