const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('libraryFolders', Object.freeze({
  list: () => ipcRenderer.invoke('library:list'),
  add: () => ipcRenderer.invoke('library:add'),
  reconnect: (id) => ipcRenderer.invoke('library:reconnect', id),
  rescan: (id) => ipcRenderer.invoke('library:rescan', id),
  remove: (id) => ipcRenderer.invoke('library:remove', id),
  reveal: (id) => ipcRenderer.invoke('library:reveal', id),
  storage: () => ipcRenderer.invoke('library:storage'),
  chooseStorage: () => ipcRenderer.invoke('library:chooseStorage'),
}));
