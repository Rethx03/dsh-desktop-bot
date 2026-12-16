const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('clawShell', {
  minimize: () => ipcRenderer.send('win:minimize'),
  maximize: () => ipcRenderer.send('win:maximize'),
  close: () => ipcRenderer.send('win:close'),
  chooseDirectory: (options) => ipcRenderer.invoke('dialog:choose-directory', options),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  finishSetup: () => ipcRenderer.invoke('setup:finish'),
  openSetup: () => ipcRenderer.invoke('setup:reopen'),
  getUpdateState: () => ipcRenderer.invoke('update:get-state'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('update:state', listener);
    return () => ipcRenderer.removeListener('update:state', listener);
  },
  onOpenSettings: (callback) => {
    const listener = (_event, pane) => callback(pane);
    ipcRenderer.on('ui:open-settings', listener);
    return () => ipcRenderer.removeListener('ui:open-settings', listener);
  },
});

contextBridge.exposeInMainWorld('clawPet', {
  beginDrag: () => ipcRenderer.send('pet:drag-begin'),
  endDrag: () => ipcRenderer.send('pet:drag-end'),
  setInteractive: (interactive) => ipcRenderer.send('pet:set-interactive', Boolean(interactive)),
  openMenu: () => ipcRenderer.send('pet:open-menu'),
  openWorkspace: () => ipcRenderer.send('pet:open-workspace'),
  openExternal: (url) => ipcRenderer.send('pet:open-external', url),
  hideInput: () => ipcRenderer.send('pet:input-close'),
  onVisibility: (callback) => {
    ipcRenderer.on('pet:visibility', (_event, visible) => callback(Boolean(visible)));
  },
  onCursor: (callback) => {
    ipcRenderer.on('pet:cursor', (_event, payload) => callback(payload));
  },
  onInputShown: (callback) => {
    ipcRenderer.on('pet:input-shown', () => callback());
  },
  onInputClosing: (callback) => {
    ipcRenderer.on('pet:input-closing', () => callback());
  },
});
