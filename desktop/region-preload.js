'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('region', {
  done: rect => ipcRenderer.send('region:done', rect),
  // 主进程发来鼠标所在屏幕上的窗口列表（相对本屏幕的坐标，最上层在前）
  onWindows: handler => ipcRenderer.on('region:windows', (_e, list) => handler(list)),
});
