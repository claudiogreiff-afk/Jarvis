const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jarvis', {
  // Config
  loadConfig: () => ipcRenderer.invoke('config:load'),
  saveConfig: (cfg) => ipcRenderer.invoke('config:save', cfg),

  // Chat
  chatClaude: (messages, model, apiKey) =>
    ipcRenderer.invoke('chat:claude', messages, model, apiKey),
  chatOllama: (messages, model, host) =>
    ipcRenderer.invoke('chat:ollama', messages, model, host),

  // OAuth
  oauthLogin: () => ipcRenderer.invoke('oauth:login'),
  oauthLogout: () => ipcRenderer.invoke('oauth:logout'),
  oauthStatus: () => ipcRenderer.invoke('oauth:status'),
  onOAuthResult: (cb) => ipcRenderer.on('oauth:result', (_, data) => cb(data)),

  // System
  shellExec: (cmd) => ipcRenderer.invoke('shell:exec', cmd),
  fsRead: (path) => ipcRenderer.invoke('fs:read', path),
  fsWrite: (path, content) => ipcRenderer.invoke('fs:write', path, content),
  fsList: (path) => ipcRenderer.invoke('fs:list', path),

  // Memory
  loadMemory: () => ipcRenderer.invoke('memory:load'),
  saveChat: (title, messages) => ipcRenderer.invoke('memory:save-chat', title, messages),

  // Window
  minimize: () => ipcRenderer.send('win:minimize'),
  maximize: () => ipcRenderer.send('win:maximize'),
  close: () => ipcRenderer.send('win:close')
});
