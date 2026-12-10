'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  openDialog: () => ipcRenderer.invoke('dialog:open'),
  loadAudio: (filePath) => ipcRenderer.invoke('audio:load', filePath),
  exportAudio: (opts) => ipcRenderer.invoke('audio:export', opts),
  showInFolder: (p) => ipcRenderer.invoke('shell:show', p),
  pathForFile: (file) => webUtils.getPathForFile(file),
  onOpenFile: (cb) => ipcRenderer.on('open-file', (_e, p) => cb(p)),
});
