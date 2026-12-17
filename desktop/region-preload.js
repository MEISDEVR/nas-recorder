'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('region', {
  done: rect => ipcRenderer.send('region:done', rect),
});
