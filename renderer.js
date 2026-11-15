// --- State ---
let config = {};
let chatMessages = []; // {role, content}
let isLoading = false;

// --- Init ---
window.addEventListener('DOMContentLoaded', async () => {
  config = await jarvis.loadConfig();

  // Check if we have OAuth OR API key, otherwise open settings
  const oauthStatus = await jarvis.oauthStatus();
  if (!oauthStatus.loggedIn && !config.anthropicKey) {
    toggleSettings();
  }

  // Set dropdown to saved model
  const dropdown = document.getElementById('model-dropdown');
  if (config.activeModel) {
    dropdown.value = config.activeModel;
  }

  // Populate Ollama models in dropdown
  rebuildOllamaOptions();

  // Load chat history
  loadChatHistory();

  autoResizeInput();

  // Listen for OAuth results
  jarvis.onOAuthResult((data) => {
    if (data.success) {
      updateOAuthUI(true);
      addMessage('assistant', '✅ Erfolgreich mit Claude.ai verbunden! Dein Abo wird jetzt genutzt.');
    } else {
      updateOAuthUI(false);
      addMessage('assistant', `❌ Login fehlgeschlagen: ${data.error}`);
    }
  });
});

// --- Model Dropdown ---
function switchModel(value) {
  config.activeModel = value;
  jarvis.saveConfig(config);
}

function getProvider() {
  // value format: "claude:model-id" or "ollama:model-id"
  const val = config.activeModel || 'claude:claude-sonnet-4-6';
  const colon = val.indexOf(':');
  return {
    provider: val.substring(0, colon),
    model: val.substring(colon + 1)
  };
}

function rebuildOllamaOptions() {
  const dropdown = document.getElementById('model-dropdown');
  const ollamaGroup = dropdown.querySelector('optgroup[label*="Ollama"]');
  if (!ollamaGroup) return;

  // Get ollama models from config (or default)
  const models = (config.ollamaModels || 'qwen3.5:4b')
    .split('\n')
    .map(m => m.trim())
    .filter(Boolean);

  ollamaGroup.innerHTML = '';
  models.forEach(m => {
    const opt = document.createElement('option');
    opt.value = `ollama:${m}`;
    opt.textContent = m;
    ollamaGroup.appendChild(opt);
  });

  // Restore selection
  if (config.activeModel) {
    dropdown.value = config.activeModel;
  }
}

// --- Chat ---
async function sendMessage() {
  const input = document.getElementById('input');
  const text = input.value.trim();
  if (!text || isLoading) return;

  // Add user message
  input.value = '';
  input.style.height = 'auto';
  addMessage('user', text);
  chatMessages.push({ role: 'user', content: text });

  // Show typing
  isLoading = true;
  document.getElementById('btn-send').disabled = true;
  const typingEl = showTyping();

  try {
    const { provider, model } = getProvider();
    let reply;

    if (provider === 'claude') {
      // OAuth or API key — main.js handles the priority
      reply = await jarvis.chatClaude(chatMessages, model, config.anthropicKey || '');
    } else {
      reply = await jarvis.chatOllama(
        chatMessages,
        model,
        config.ollamaHost || 'http://localhost:11434'
      );
    }

    chatMessages.push({ role: 'assistant', content: reply });
    removeTyping(typingEl);
    addMessage('assistant', reply);
  } catch (err) {
    removeTyping(typingEl);
    addMessage('assistant', `Fehler: ${err.message}`);
  }

  isLoading = false;
  document.getElementById('btn-send').disabled = false;
  input.focus();
}

function addMessage(role, text) {
  const container = document.getElementById('messages');
  const div = document.createElement('div');
  div.className = `message ${role}`;
  div.innerHTML = `<div class="msg-content">${formatText(text)}</div>`;
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
}

function formatText(text) {
  return text
    .replace(/```(\w*)\n([\s\S]*?)```/g, '<pre><code>$2</code></pre>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br>');
}

function showTyping() {
  const container = document.getElementById('messages');
  const div = document.createElement('div');
  div.className = 'message assistant typing';
  div.innerHTML = '<div class="typing-indicator"><span></span><span></span><span></span></div>';
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
  return div;
}

function removeTyping(el) {
  if (el && el.parentNode) el.parentNode.removeChild(el);
}

async function newChat() {
  // Save current chat if it has messages
  if (chatMessages.length > 1) {
    const title = chatMessages.find(m => m.role === 'user')?.content?.substring(0, 40) || 'Chat';
    await jarvis.saveChat(title, chatMessages);
    loadChatHistory();
  }
  chatMessages = [];
  const container = document.getElementById('messages');
  container.innerHTML = '';
  addMessage('assistant', 'Neuer Chat gestartet. Was kann ich fuer dich tun?');
}

async function loadChatHistory() {
  const mem = await jarvis.loadMemory();
  const list = document.getElementById('chat-history');
  list.innerHTML = '';
  const convs = (mem.conversations || []).slice(-15).reverse();
  convs.forEach((c, i) => {
    const btn = document.createElement('button');
    btn.className = 'history-btn';
    const date = c.date?.substring(5, 10) || '';
    btn.textContent = `${date} ${c.title}`;
    btn.title = c.title;
    btn.onclick = () => restoreChat(c.messages);
    list.appendChild(btn);
  });
}

function restoreChat(messages) {
  chatMessages = [...messages];
  const container = document.getElementById('messages');
  container.innerHTML = '';
  messages.forEach(m => {
    if (m.role === 'user' || m.role === 'assistant') {
      addMessage(m.role, m.content);
    }
  });
}

// --- Settings ---
function toggleSettings() {
  const panel = document.getElementById('settings-panel');
  const isHidden = panel.classList.contains('hidden');

  if (isHidden) {
    document.getElementById('set-apikey').value = config.anthropicKey || '';
    document.getElementById('set-ollama-host').value = config.ollamaHost || 'http://localhost:11434';
    document.getElementById('set-ollama-models').value = config.ollamaModels || 'qwen3.5:4b';
    updateOAuthUI();
  }

  panel.classList.toggle('hidden');
}

async function saveSettings() {
  config.anthropicKey = document.getElementById('set-apikey').value.trim();
  config.ollamaHost = document.getElementById('set-ollama-host').value.trim();
  config.ollamaModels = document.getElementById('set-ollama-models').value.trim();

  await jarvis.saveConfig(config);
  rebuildOllamaOptions();
  toggleSettings();
}

// --- OAuth ---
async function updateOAuthUI(loggedIn) {
  const statusEl = document.getElementById('oauth-status');
  const loginBtn = document.getElementById('btn-oauth-login');
  const logoutBtn = document.getElementById('btn-oauth-logout');

  if (loggedIn === undefined) {
    const status = await jarvis.oauthStatus();
    loggedIn = status.loggedIn;
  }

  if (loggedIn) {
    statusEl.innerHTML = '🟢 Verbunden mit Claude.ai <span style="color:var(--green)">(Abo aktiv)</span>';
    loginBtn.style.display = 'none';
    logoutBtn.style.display = 'block';
  } else {
    statusEl.textContent = '⚪ Nicht verbunden — API Key wird genutzt';
    loginBtn.style.display = 'block';
    logoutBtn.style.display = 'none';
  }
}

async function oauthLogin() {
  document.getElementById('oauth-status').textContent = '⏳ Login-Fenster oeffnet...';
  await jarvis.oauthLogin();
}

async function oauthLogout() {
  await jarvis.oauthLogout();
  updateOAuthUI(false);
}

// --- Auto-resize textarea ---
function autoResizeInput() {
  const input = document.getElementById('input');
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 150) + 'px';
  });
}
