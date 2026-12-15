const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('clawShell', {
  minimize: () => ipcRenderer.send('win:minimize'),
  maximize: () => ipcRenderer.send('win:maximize'),
  close: () => ipcRenderer.send('win:close'),
  chooseDirectory: (options) => ipcRenderer.invoke('dialog:choose-directory', options),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  finishSetup: () => ipcRenderer.invoke('setup:finish'),
  openSetup: () => ipcRenderer.invoke('setup:reopen'),
});
