const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('clawShell', {
  minimize: () => ipcRenderer.send('win:minimize'),
  maximize: () => ipcRenderer.send('win:maximize'),
  close: () => ipcRenderer.send('win:close'),
  chooseDirectory: () => ipcRenderer.invoke('dialog:choose-directory'),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
});
