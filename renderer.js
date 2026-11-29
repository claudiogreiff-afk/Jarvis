// ============================================
// JARVIS RENDERER — UI Logic
// ============================================

// --- State ---
let config = {};
let chatMessages = [];
let isLoading = false;
let pendingImages = []; // { data: base64, mediaType: 'image/png', name: 'file.png' }
let ttsEnabled = true;
let currentUtterance = null;

// --- Provider Base URLs ---
const PROVIDER_URLS = {
  openai: 'https://api.openai.com/v1',
  deepseek: 'https://api.deepseek.com',
  grok: 'https://api.x.ai/v1'
};

// --- Init ---
window.addEventListener('DOMContentLoaded', async () => {
  config = await jarvis.loadConfig();

  const oauthStatus = await jarvis.oauthStatus();
  if (!oauthStatus.loggedIn && !config.anthropicKey) {
    toggleSettings();
  }

  // Set dropdown to saved model
  const dropdown = document.getElementById('model-dropdown');
  if (config.activeModel) {
    dropdown.value = config.activeModel;
  }

  rebuildOllamaOptions();
  loadChatHistory();
  autoResizeInput();
  setupImagePaste();

  // Listen for OAuth results
  jarvis.onOAuthResult((data) => {
    if (data.success) {
      updateOAuthUI(true);
      addMessage('assistant', '✅ Erfolgreich mit Claude.ai verbunden!');
    } else {
      updateOAuthUI(false);
      addMessage('assistant', `❌ Login fehlgeschlagen: ${data.error}`);
    }
  });

  // Listen for preview updates (from agent tools)
  jarvis.onPreviewUpdate((data) => {
    updatePreviewContent(data.content, data.title);
    showPanel('preview');
  });

  // Listen for timer events
  jarvis.onTimerFired((data) => {
    addMessage('assistant', `⏰ **Timer abgelaufen:** ${data.label}`);
  });
});

// ============================================
// MODEL / PROVIDER
// ============================================
function switchModel(value) {
  config.activeModel = value;
  jarvis.saveConfig(config);
}

function getProvider() {
  const val = config.activeModel || 'claude:claude-sonnet-4-6';
  const colon = val.indexOf(':');
  if (colon === -1) return { provider: 'claude', model: 'claude-sonnet-4-6' };
  return {
    provider: val.substring(0, colon),
    model: val.substring(colon + 1)
  };
}

function rebuildOllamaOptions() {
  const dropdown = document.getElementById('model-dropdown');
  const ollamaGroup = dropdown.querySelector('optgroup[label*="Ollama"]');
  if (!ollamaGroup) return;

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

  if (config.activeModel) {
    dropdown.value = config.activeModel;
  }
}

// ============================================
// CHAT
// ============================================
async function sendMessage() {
  const input = document.getElementById('input');
  const text = input.value.trim();
  if ((!text && pendingImages.length === 0) || isLoading) return;

  input.value = '';
  input.style.height = 'auto';

  // Build message content
  let content;
  if (pendingImages.length > 0) {
    content = [];
    for (const img of pendingImages) {
      content.push({ type: 'image', data: img.data, mediaType: img.mediaType });
    }
    if (text) content.push({ type: 'text', text });
    else content.push({ type: 'text', text: 'Was siehst du auf diesem Bild?' });
    clearPendingImages();
  } else {
    content = text;
  }

  // Display & store
  addMessage('user', content);
  chatMessages.push({ role: 'user', content });

  // Show typing
  isLoading = true;
  document.getElementById('btn-send').disabled = true;
  const typingEl = showTyping();

  try {
    const { provider, model } = getProvider();
    let reply;

    switch (provider) {
      case 'claude':
        reply = await jarvis.chatClaude(chatMessages, model, config.anthropicKey || '');
        break;
      case 'openai':
      case 'deepseek':
      case 'grok': {
        const keyName = provider + 'Key';
        const apiKey = config[keyName] || '';
        const baseUrl = PROVIDER_URLS[provider];
        reply = await jarvis.chatOpenAI(chatMessages, model, apiKey, baseUrl);
        break;
      }
      case 'gemini':
        reply = await jarvis.chatGemini(chatMessages, model, config.geminiKey || '');
        break;
      case 'ollama':
        reply = await jarvis.chatOllama(chatMessages, model, config.ollamaHost || 'http://localhost:11434');
        break;
      default:
        reply = `Unbekannter Provider: ${provider}`;
    }

    chatMessages.push({ role: 'assistant', content: reply });
    removeTyping(typingEl);
    addMessage('assistant', reply);
  } catch (err) {
    removeTyping(typingEl);
    addMessage('assistant', `❌ Fehler: ${err.message}`);
  }

  isLoading = false;
  document.getElementById('btn-send').disabled = false;
  input.focus();
}

function addMessage(role, content) {
  const container = document.getElementById('messages');
  const div = document.createElement('div');
  div.className = `message ${role}`;

  let html = '';
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block.type === 'image') {
        html += `<img src="data:${block.mediaType};base64,${block.data}" class="chat-image" onclick="openImageFull(this)" />`;
      } else if (block.type === 'text') {
        html += formatText(block.text);
      }
    }
  } else {
    html = formatText(String(content));
  }

  if (role === 'assistant') {
    div.innerHTML = `<div class="msg-content">${html}</div><button class="btn-speak" onclick="speakMessage(this)" title="Vorlesen">🔊</button>`;
  } else {
    div.innerHTML = `<div class="msg-content">${html}</div>`;
  }
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
}

function formatText(text) {
  // Tables
  text = text.replace(/\|(.+)\|\n\|[-| :]+\|\n((?:\|.+\|\n?)*)/g, (match, header, body) => {
    const headers = header.split('|').map(h => h.trim()).filter(Boolean);
    const rows = body.trim().split('\n').map(row =>
      row.split('|').map(c => c.trim()).filter(Boolean)
    );
    let table = '<table><thead><tr>' + headers.map(h => `<th>${h}</th>`).join('') + '</tr></thead><tbody>';
    for (const row of rows) {
      table += '<tr>' + row.map(c => `<td>${c}</td>`).join('') + '</tr>';
    }
    table += '</tbody></table>';
    return table;
  });

  // Code blocks
  text = text.replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) => {
    return `<pre><code class="lang-${lang}">${escapeHtml(code)}</code></pre>`;
  });

  // Inline code
  text = text.replace(/`([^`]+)`/g, '<code>$1</code>');

  // Headers
  text = text.replace(/^### (.+)$/gm, '<h4>$1</h4>');
  text = text.replace(/^## (.+)$/gm, '<h3>$1</h3>');
  text = text.replace(/^# (.+)$/gm, '<h2>$1</h2>');

  // Bold & italic
  text = text.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/\*(.+?)\*/g, '<em>$1</em>');

  // Links
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank">$1</a>');

  // Lists
  text = text.replace(/^- (.+)$/gm, '<li>$1</li>');
  text = text.replace(/(<li>.*<\/li>\n?)+/g, '<ul>$&</ul>');

  // Line breaks
  text = text.replace(/\n/g, '<br>');

  return text;
}

function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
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

// ============================================
// IMAGE HANDLING
// ============================================
function setupImagePaste() {
  document.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        const file = item.getAsFile();
        addImageFile(file);
      }
    }
  });
}

function handleImageDrop(e) {
  e.preventDefault();
  e.target.classList.remove('drag-over');
  const files = e.dataTransfer?.files;
  if (!files) return;
  for (const file of files) {
    if (file.type.startsWith('image/')) {
      addImageFile(file);
    }
  }
}

function handleFileSelect(e) {
  const files = e.target.files;
  for (const file of files) {
    if (file.type.startsWith('image/')) {
      addImageFile(file);
    }
  }
  e.target.value = '';
}

function addImageFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const base64 = reader.result.split(',')[1];
    pendingImages.push({
      data: base64,
      mediaType: file.type,
      name: file.name
    });
    updateImagePreviewBar();
  };
  reader.readAsDataURL(file);
}

function updateImagePreviewBar() {
  const bar = document.getElementById('image-preview-bar');
  if (pendingImages.length === 0) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');
  bar.innerHTML = pendingImages.map((img, i) => `
    <div class="image-thumb">
      <img src="data:${img.mediaType};base64,${img.data}" />
      <button class="image-thumb-remove" onclick="removePendingImage(${i})">✕</button>
      <span class="image-thumb-name">${img.name || 'Bild'}</span>
    </div>
  `).join('');
}

function removePendingImage(index) {
  pendingImages.splice(index, 1);
  updateImagePreviewBar();
}

function clearPendingImages() {
  pendingImages = [];
  updateImagePreviewBar();
}

function openImageFull(imgEl) {
  const overlay = document.createElement('div');
  overlay.className = 'image-overlay';
  overlay.innerHTML = `<img src="${imgEl.src}" />`;
  overlay.onclick = () => overlay.remove();
  document.body.appendChild(overlay);
}

// ============================================
// CHAT HISTORY
// ============================================
async function newChat() {
  if (chatMessages.length > 1) {
    const firstUserMsg = chatMessages.find(m => m.role === 'user');
    let title = 'Chat';
    if (firstUserMsg) {
      const content = firstUserMsg.content;
      title = typeof content === 'string' ? content.substring(0, 40) :
        (content.find(b => b.type === 'text')?.text?.substring(0, 40) || 'Chat');
    }
    // Normalize content for storage (strip image data)
    const storable = chatMessages.map(m => ({
      role: m.role,
      content: typeof m.content === 'string' ? m.content :
        m.content.filter(b => b.type === 'text').map(b => b.text).join('\n') || '(Bild)'
    }));
    await jarvis.saveChat(title, storable);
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
  const convs = (mem.conversations || []).slice(-20).reverse();
  convs.forEach((c) => {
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

// ============================================
// PANELS — Preview & Brain
// ============================================
function showPanel(panel) {
  if (panel === 'preview') {
    document.getElementById('preview-panel').classList.remove('hidden');
  } else if (panel === 'brain') {
    document.getElementById('brain-panel').classList.remove('hidden');
    loadBrainCategories();
  }
}

function togglePreview() {
  document.getElementById('preview-panel').classList.toggle('hidden');
}

function toggleBrain() {
  const panel = document.getElementById('brain-panel');
  panel.classList.toggle('hidden');
  if (!panel.classList.contains('hidden')) {
    loadBrainCategories();
  }
}

function updatePreviewContent(content, title) {
  document.getElementById('preview-title').textContent = title || 'Preview';
  const container = document.getElementById('preview-content');

  // Check if content looks like HTML
  if (content.trim().startsWith('<') && content.includes('>')) {
    container.innerHTML = content;
  } else {
    // Render as markdown
    container.innerHTML = `<div class="preview-markdown">${formatText(content)}</div>`;
  }
}

// --- Brain Panel ---
async function loadBrainCategories() {
  const notes = await jarvis.brainList();
  const container = document.getElementById('brain-categories');
  document.getElementById('brain-note-view').classList.add('hidden');

  const byCategory = {};
  for (const note of notes) {
    if (!byCategory[note.category]) byCategory[note.category] = [];
    byCategory[note.category].push(note.title);
  }

  const categoryIcons = {
    projects: '📁', people: '👤', decisions: '⚖',
    goals: '🎯', preferences: '⭐', notes: '📝'
  };

  let html = '';
  const allCategories = ['projects', 'people', 'decisions', 'goals', 'preferences', 'notes'];
  for (const cat of allCategories) {
    const icon = categoryIcons[cat] || '📄';
    const titles = byCategory[cat] || [];
    html += `<div class="brain-category">
      <div class="brain-cat-header">${icon} ${cat} <span class="brain-count">${titles.length}</span></div>
      <div class="brain-cat-items">
        ${titles.map(t => `<button class="brain-item" onclick="openBrainNote('${cat}','${t.replace(/'/g, "\\'")}')">${t}</button>`).join('')}
        ${titles.length === 0 ? '<span class="brain-empty">leer</span>' : ''}
      </div>
    </div>`;
  }

  container.innerHTML = html;
}

async function openBrainNote(category, title) {
  const content = await jarvis.brainRead(category, title);
  document.getElementById('brain-categories').style.display = 'none';
  document.getElementById('brain-note-view').classList.remove('hidden');
  document.getElementById('brain-note-content').innerHTML =
    `<h3>${category}/${title}</h3>` + formatText(content || '(leer)');
}

function closeBrainNote() {
  document.getElementById('brain-categories').style.display = '';
  document.getElementById('brain-note-view').classList.add('hidden');
}

// ============================================
// SETTINGS
// ============================================
function toggleSettings() {
  const panel = document.getElementById('settings-panel');
  const isHidden = panel.classList.contains('hidden');

  if (isHidden) {
    document.getElementById('set-apikey').value = config.anthropicKey || '';
    document.getElementById('set-openai-key').value = config.openaiKey || '';
    document.getElementById('set-gemini-key').value = config.geminiKey || '';
    document.getElementById('set-deepseek-key').value = config.deepseekKey || '';
    document.getElementById('set-grok-key').value = config.grokKey || '';
    document.getElementById('set-youtube-key').value = config.youtubeKey || '';
    document.getElementById('set-ollama-host').value = config.ollamaHost || 'http://localhost:11434';
    document.getElementById('set-ollama-models').value = config.ollamaModels || 'qwen3.5:4b';
    document.getElementById('set-autostart').checked = !!config.autostart;
    updateOAuthUI();
  }

  panel.classList.toggle('hidden');
}

async function saveSettings() {
  config.anthropicKey = document.getElementById('set-apikey').value.trim();
  config.openaiKey = document.getElementById('set-openai-key').value.trim();
  config.geminiKey = document.getElementById('set-gemini-key').value.trim();
  config.deepseekKey = document.getElementById('set-deepseek-key').value.trim();
  config.grokKey = document.getElementById('set-grok-key').value.trim();
  config.youtubeKey = document.getElementById('set-youtube-key').value.trim();
  config.ollamaHost = document.getElementById('set-ollama-host').value.trim();
  config.ollamaModels = document.getElementById('set-ollama-models').value.trim();
  config.autostart = document.getElementById('set-autostart').checked;

  await jarvis.saveConfig(config);
  rebuildOllamaOptions();
  toggleSettings();
}

// ============================================
// OAUTH
// ============================================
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

// ============================================
// TTS — Jarvis Stimme (Web Speech API)
// ============================================
function speakMessage(btn) {
  // Stop if already speaking
  if (speechSynthesis.speaking) {
    speechSynthesis.cancel();
    currentUtterance = null;
    return;
  }

  const msgContent = btn.parentElement.querySelector('.msg-content');
  if (!msgContent) return;

  const text = msgContent.innerText;
  if (!text) return;

  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = 'de-DE';
  utter.rate = 1.0;
  utter.pitch = 0.9;

  // Prefer a good German voice
  const voices = speechSynthesis.getVoices();
  const deVoice = voices.find(v => v.lang.startsWith('de') && v.name.includes('Male')) ||
                  voices.find(v => v.lang.startsWith('de')) ||
                  voices[0];
  if (deVoice) utter.voice = deVoice;

  btn.textContent = '⏹';
  utter.onend = () => { btn.textContent = '🔊'; currentUtterance = null; };
  utter.onerror = () => { btn.textContent = '🔊'; currentUtterance = null; };

  currentUtterance = utter;
  speechSynthesis.speak(utter);
}

// Preload voices (Chrome needs this)
if (typeof speechSynthesis !== 'undefined') {
  speechSynthesis.getVoices();
  speechSynthesis.onvoiceschanged = () => speechSynthesis.getVoices();
}

// ============================================
// CALENDAR PANEL
// ============================================
function toggleCalendar() {
  const panel = document.getElementById('calendar-panel');
  panel.classList.toggle('hidden');
  if (!panel.classList.contains('hidden')) {
    loadCalendar();
  }
}

async function loadCalendar() {
  const cal = await jarvis.calendarLoad();
  const eventsContainer = document.getElementById('calendar-events');
  const gridContainer = document.getElementById('calendar-grid');

  // Build mini month grid
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const firstDay = new Date(year, month, 1).getDay();
  const startOffset = firstDay === 0 ? 6 : firstDay - 1; // Monday start

  const monthNames = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];

  let gridHtml = `<div class="cal-month-label">${monthNames[month]} ${year}</div>`;
  gridHtml += '<div class="cal-grid">';
  gridHtml += ['Mo','Di','Mi','Do','Fr','Sa','So'].map(d => `<span class="cal-day-label">${d}</span>`).join('');

  // Event dates for highlighting
  const eventDates = new Set(cal.entries.map(e => e.date));

  for (let i = 0; i < startOffset; i++) gridHtml += '<span class="cal-day empty"></span>';
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const isToday = d === now.getDate();
    const hasEvent = eventDates.has(dateStr);
    const classes = ['cal-day'];
    if (isToday) classes.push('today');
    if (hasEvent) classes.push('has-event');
    gridHtml += `<span class="${classes.join(' ')}">${d}</span>`;
  }
  gridHtml += '</div>';
  gridContainer.innerHTML = gridHtml;

  // Upcoming events list
  const today = now.toISOString().slice(0, 10);
  const upcoming = cal.entries
    .filter(e => e.date >= today)
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 10);

  if (upcoming.length === 0) {
    eventsContainer.innerHTML = '<div class="cal-empty">Keine anstehenden Termine.</div>';
    return;
  }

  eventsContainer.innerHTML = '<div class="cal-section-title">Anstehend</div>' +
    upcoming.map(e => {
      const daysUntil = Math.ceil((new Date(e.date) - now) / 86400000);
      const relLabel = daysUntil === 0 ? 'Heute' : daysUntil === 1 ? 'Morgen' : `in ${daysUntil}d`;
      return `<div class="cal-event">
        <div class="cal-event-date">${e.date.slice(5)}${e.time ? ' ' + e.time : ''}</div>
        <div class="cal-event-info">
          <span class="cal-event-title">${e.title}</span>
          <span class="cal-event-rel">${relLabel}</span>
        </div>
      </div>`;
    }).join('');
}

// ============================================
// BRAIN GRAPH (D3.js Force-Directed)
// ============================================
let graphSimulation = null;

function toggleGraph() {
  const panel = document.getElementById('graph-panel');
  panel.classList.toggle('hidden');
  if (!panel.classList.contains('hidden')) {
    loadGraph();
  } else {
    if (graphSimulation) { graphSimulation.stop(); graphSimulation = null; }
  }
}

async function loadGraph() {
  const data = await jarvis.brainGraphData();
  if (!data || data.nodes.length === 0) {
    document.getElementById('graph-content').innerHTML = '<div class="graph-empty">Noch keine Brain-Notizen vorhanden.</div>';
    return;
  }

  // Restore SVG
  document.getElementById('graph-content').innerHTML = '<svg id="graph-svg"></svg>';

  const svg = d3.select('#graph-svg');
  const container = document.getElementById('graph-content');
  const width = container.clientWidth;
  const height = container.clientHeight;

  svg.attr('width', width).attr('height', height);
  svg.selectAll('*').remove();

  const catColors = {
    projects: '#4a9eff',
    people: '#4ade80',
    decisions: '#fb923c',
    goals: '#a78bfa',
    preferences: '#f472b6',
    notes: '#888'
  };

  // Deep copy data for D3 (it mutates objects)
  const nodes = data.nodes.map(n => ({ ...n }));
  const links = data.links.map(l => ({ source: l.source, target: l.target }));

  const g = svg.append('g');

  // Zoom
  svg.call(d3.zoom().scaleExtent([0.3, 3]).on('zoom', (event) => {
    g.attr('transform', event.transform);
  }));

  const link = g.selectAll('.graph-link')
    .data(links)
    .enter().append('line')
    .attr('class', 'graph-link')
    .attr('stroke', '#333')
    .attr('stroke-width', 1)
    .attr('stroke-opacity', 0.6);

  const node = g.selectAll('.graph-node')
    .data(nodes)
    .enter().append('g')
    .attr('class', 'graph-node')
    .call(d3.drag()
      .on('start', (event, d) => {
        if (!event.active) graphSimulation.alphaTarget(0.3).restart();
        d.fx = d.x; d.fy = d.y;
      })
      .on('drag', (event, d) => { d.fx = event.x; d.fy = event.y; })
      .on('end', (event, d) => {
        if (!event.active) graphSimulation.alphaTarget(0);
        d.fx = null; d.fy = null;
      })
    );

  node.append('circle')
    .attr('r', d => Math.max(6, Math.min(16, d.size / 50)))
    .attr('fill', d => catColors[d.category] || '#888')
    .attr('stroke', '#1a1a1a')
    .attr('stroke-width', 1.5);

  node.append('text')
    .text(d => d.title.length > 15 ? d.title.slice(0, 15) + '…' : d.title)
    .attr('dx', 10)
    .attr('dy', 4)
    .attr('fill', '#ccc')
    .attr('font-size', '10px');

  graphSimulation = d3.forceSimulation(nodes)
    .force('link', d3.forceLink(links).id(d => d.id).distance(80))
    .force('charge', d3.forceManyBody().strength(-150))
    .force('center', d3.forceCenter(width / 2, height / 2))
    .on('tick', () => {
      link.attr('x1', d => d.source.x).attr('y1', d => d.source.y)
          .attr('x2', d => d.target.x).attr('y2', d => d.target.y);
      node.attr('transform', d => `translate(${d.x},${d.y})`);
    });
}

// ============================================
// UTILS
// ============================================
function autoResizeInput() {
  const input = document.getElementById('input');
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 150) + 'px';
  });
}
