const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jarvis', {
  // Config
  loadConfig: () => ipcRenderer.invoke('config:load'),
  saveConfig: (cfg) => ipcRenderer.invoke('config:save', cfg),

  // Chat — Multi-Provider
  chatClaude: (messages, model, apiKey) =>
    ipcRenderer.invoke('chat:claude', messages, model, apiKey),
  chatOllama: (messages, model, host) =>
    ipcRenderer.invoke('chat:ollama', messages, model, host),
  chatOpenAI: (messages, model, apiKey, baseUrl) =>
    ipcRenderer.invoke('chat:openai-compatible', messages, model, apiKey, baseUrl),
  chatGemini: (messages, model, apiKey) =>
    ipcRenderer.invoke('chat:gemini', messages, model, apiKey),

  // OAuth
  oauthLogin: () => ipcRenderer.invoke('oauth:login'),
  oauthLogout: () => ipcRenderer.invoke('oauth:logout'),
  oauthStatus: () => ipcRenderer.invoke('oauth:status'),
  onOAuthResult: (cb) => ipcRenderer.on('oauth:result', (_, data) => cb(data)),

  // Preview (from main process)
  onPreviewUpdate: (cb) => ipcRenderer.on('preview:update', (_, data) => cb(data)),

  // System
  shellExec: (cmd) => ipcRenderer.invoke('shell:exec', cmd),
  fsRead: (path) => ipcRenderer.invoke('fs:read', path),
  fsWrite: (path, content) => ipcRenderer.invoke('fs:write', path, content),
  fsList: (path) => ipcRenderer.invoke('fs:list', path),

  // Memory
  loadMemory: () => ipcRenderer.invoke('memory:load'),
  saveChat: (title, messages) => ipcRenderer.invoke('memory:save-chat', title, messages),

  // Brain
  brainList: (category) => ipcRenderer.invoke('brain:list', category),
  brainRead: (category, title) => ipcRenderer.invoke('brain:read', category, title),
  brainWrite: (category, title, content) => ipcRenderer.invoke('brain:write', category, title, content),
  brainSearch: (query) => ipcRenderer.invoke('brain:search', query),
  brainGraphData: () => ipcRenderer.invoke('brain:graph-data'),

  // Calendar & Todos (Hitodama)
  calendarLoad: () => ipcRenderer.invoke('calendar:load'),
  calendarSave: (event) => ipcRenderer.invoke('calendar:save', event),
  todosLoad: () => ipcRenderer.invoke('todos:load'),
  todosSave: (todo) => ipcRenderer.invoke('todos:save', todo),

  // Timer events
  onTimerFired: (cb) => ipcRenderer.on('timer:fired', (_, data) => cb(data)),

  // Window
  minimize: () => ipcRenderer.send('win:minimize'),
  maximize: () => ipcRenderer.send('win:maximize'),
  close: () => ipcRenderer.send('win:close')
});
