const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ytdAPI', {
  togglePip: () => ipcRenderer.send('pip-toggle'),
  toggleWindowedFullscreen: () => ipcRenderer.send('windowed-fullscreen-toggle'),
  toggleTheatre: () => ipcRenderer.send('toggle-theatre'),
  setPlaybackSpeed: (speed) => ipcRenderer.send('set-playback-speed', speed),
  onPipStateChange: (callback) => ipcRenderer.on('pip-state-changed', (_event, state) => callback(state)),
  onWindowedFullscreenChange: (callback) => ipcRenderer.on('windowed-fullscreen-changed', (_event, state) => callback(state)),
});