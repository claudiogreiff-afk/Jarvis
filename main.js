const { app, BrowserWindow, ipcMain, shell, Notification, clipboard, nativeImage, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { exec, spawn } = require('child_process');

// ============================================
// JARVIS — Agentic Workspace
// (inspiriert von Granular)
// ============================================

// --- User Profile (loaded from jarvis-profile.json, NOT committed to git) ---
const PROFILE_PATH = path.join(__dirname, 'jarvis-profile.json');
let USER_PROFILE = { name: 'User', realName: '', language: 'Deutsch', pc: '', vaultPath: '', hitodamaPath: '', bio: '', projects: '' };
try { USER_PROFILE = JSON.parse(fs.readFileSync(PROFILE_PATH, 'utf8')); } catch {}

// --- Hitodama (Todo/Calendar) Path ---
const HITODAMA_PATH = USER_PROFILE.hitodamaPath || path.join(process.env.LOCALAPPDATA || '', 'Hitodama');

// --- OAuth Constants (same as Claude Code CLI) ---
const OAUTH = {
  CLIENT_ID: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
  AUTHORIZE_URL: 'https://claude.ai/oauth/authorize',
  TOKEN_URL: 'https://platform.claude.com/v1/oauth/token',
  REDIRECT_URI: 'https://platform.claude.com/oauth/code/callback',
  CALLBACK_PREFIX: 'https://platform.claude.com/oauth/code/callback',
  SCOPE: 'user:inference user:profile'
};

// --- OAuth Token Storage ---
const OAUTH_PATH = path.join(app.getPath('userData'), 'jarvis-oauth.json');

function loadOAuthTokens() {
  try { return JSON.parse(fs.readFileSync(OAUTH_PATH, 'utf8')); }
  catch { return null; }
}

function saveOAuthTokens(tokens) {
  fs.mkdirSync(path.dirname(OAUTH_PATH), { recursive: true });
  fs.writeFileSync(OAUTH_PATH, JSON.stringify(tokens, null, 2));
}

function clearOAuthTokens() {
  try { fs.unlinkSync(OAUTH_PATH); } catch {}
}

// PKCE helpers
function generateCodeVerifier() {
  return crypto.randomBytes(32).toString('base64url');
}
function generateCodeChallenge(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

// --- OAuth Flow ---
let authWindow = null;
let oauthState = null;
let oauthVerifier = null;

async function startOAuthLogin() {
  if (authWindow) { authWindow.focus(); return; }

  oauthCallbackHandled = false;
  oauthState = crypto.randomUUID();
  oauthVerifier = generateCodeVerifier();
  const challenge = generateCodeChallenge(oauthVerifier);

  const params = new URLSearchParams({
    client_id: OAUTH.CLIENT_ID,
    redirect_uri: OAUTH.REDIRECT_URI,
    response_type: 'code',
    scope: OAUTH.SCOPE,
    state: oauthState,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    code: 'true'
  });

  const authUrl = `${OAUTH.AUTHORIZE_URL}?${params.toString()}`;

  authWindow = new BrowserWindow({
    width: 600,
    height: 700,
    title: 'Claude Login',
    parent: mainWindow,
    modal: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  // Watch for the OAuth callback redirect
  authWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith(OAUTH.CALLBACK_PREFIX)) {
      event.preventDefault();
      handleOAuthCallback(url);
    }
  });

  authWindow.webContents.on('will-redirect', (event, url) => {
    if (url.startsWith(OAUTH.CALLBACK_PREFIX)) {
      event.preventDefault();
      handleOAuthCallback(url);
    }
  });

  // Also catch it via request interception
  authWindow.webContents.session.webRequest.onBeforeRequest(
    { urls: [OAUTH.CALLBACK_PREFIX + '*'] },
    (details, callback) => {
      handleOAuthCallback(details.url);
      callback({ cancel: true });
    }
  );

  authWindow.on('closed', () => { authWindow = null; });
  authWindow.loadURL(authUrl);
}

let oauthCallbackHandled = false;

async function handleOAuthCallback(url) {
  // Prevent double handling (multiple listeners can fire)
  if (oauthCallbackHandled) return;
  oauthCallbackHandled = true;

  try {
    const callbackUrl = new URL(url);
    let code = callbackUrl.searchParams.get('code');
    let state = callbackUrl.searchParams.get('state');

    // Some OAuth flows return code as "code#state" — split if needed
    if (code && code.includes('#')) {
      const parts = code.split('#');
      code = parts[0];
      if (!state) state = parts[1];
    }

    if (state !== oauthState) {
      mainWindow.webContents.send('oauth:result', { error: 'State mismatch' });
      return;
    }

    if (!code) {
      mainWindow.webContents.send('oauth:result', { error: 'Kein Auth-Code erhalten' });
      return;
    }

    // Exchange code for token — single form-urlencoded POST (auth codes are single-use!)
    const tokenBody = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: OAUTH.CLIENT_ID,
      redirect_uri: OAUTH.REDIRECT_URI,
      code_verifier: oauthVerifier,
      state: oauthState
    });

    const tokenResp = await fetch(OAUTH.TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenBody.toString()
    });

    if (!tokenResp.ok) {
      const err = await tokenResp.text();
      mainWindow.webContents.send('oauth:result', { error: `Token-Fehler: ${tokenResp.status} ${err}` });
      return;
    }

    const tokenData = await tokenResp.json();

    // Save tokens
    saveOAuthTokens({
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token,
      expires_at: Date.now() + (tokenData.expires_in || 3600) * 1000,
      token_type: tokenData.token_type || 'bearer'
    });

    mainWindow.webContents.send('oauth:result', { success: true });
  } catch (e) {
    mainWindow.webContents.send('oauth:result', { error: e.message });
  } finally {
    if (authWindow) { authWindow.close(); authWindow = null; }
    oauthState = null;
    oauthVerifier = null;
    oauthCallbackHandled = false;
  }
}

async function refreshOAuthToken() {
  const tokens = loadOAuthTokens();
  if (!tokens?.refresh_token) return null;

  try {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: OAUTH.CLIENT_ID
    });
    const resp = await fetch(OAUTH.TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });

    if (!resp.ok) {
      clearOAuthTokens();
      return null;
    }

    const data = await resp.json();
    const newTokens = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || tokens.refresh_token,
      expires_at: Date.now() + (data.expires_in || 3600) * 1000,
      token_type: data.token_type || 'bearer'
    };
    saveOAuthTokens(newTokens);
    return newTokens;
  } catch {
    return null;
  }
}

// Get valid OAuth token (auto-refresh if needed)
async function getOAuthToken() {
  let tokens = loadOAuthTokens();
  if (!tokens) return null;

  // Refresh if expired or expiring in <5 min
  if (tokens.expires_at < Date.now() + 300000) {
    tokens = await refreshOAuthToken();
  }

  return tokens?.access_token || null;
}

// Build auth headers: prefer OAuth, fallback to API key
async function getClaudeHeaders(apiKey) {
  const oauthToken = await getOAuthToken();
  if (oauthToken) {
    return {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${oauthToken}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'oauth-2025-04-20'
    };
  }
  if (apiKey) {
    return {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    };
  }
  throw new Error('Nicht eingeloggt! Klicke "Login mit Claude.ai" oder trage einen API-Key ein.');
}

// --- Config ---
const CONFIG_PATH = path.join(app.getPath('userData'), 'jarvis-config.json');

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return {
      anthropicKey: '',
      openaiKey: '',
      geminiKey: '',
      deepseekKey: '',
      grokKey: '',
      ollamaHost: 'http://localhost:11434',
      activeModel: 'claude:claude-sonnet-4-6',
      ollamaModels: 'qwen3.5:4b',
      autostart: false
    };
  }
}

// --- Autostart ---
function applyAutostart(enabled) {
  app.setLoginItemSettings({ openAtLogin: !!enabled });
}

function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
}

// --- Window ---
let mainWindow;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 750,
    minWidth: 600,
    minHeight: 400,
    title: 'Jarvis',
    icon: path.join(__dirname, 'icon.png'),
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#0d0d0d',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // Clear cache to ensure fresh files are loaded
  mainWindow.webContents.session.clearCache().then(() => {
    mainWindow.loadFile('index.html');
  });
}

// --- Ollama Lifecycle ---
let ollamaProcess = null;
let ollamaWasRunning = false;

async function isOllamaRunning() {
  try {
    const resp = await fetch('http://localhost:11434');
    return resp.ok || resp.status === 200;
  } catch {
    return false;
  }
}

async function startOllama() {
  ollamaWasRunning = await isOllamaRunning();
  if (ollamaWasRunning) return;

  try {
    ollamaProcess = spawn('ollama', ['serve'], {
      detached: false,
      stdio: 'ignore',
      windowsHide: true
    });
    ollamaProcess.on('error', () => { ollamaProcess = null; });
    ollamaProcess.on('exit', () => { ollamaProcess = null; });
  } catch {
    // ollama not installed — ignore
  }
}

function stopOllama() {
  if (ollamaWasRunning) return;
  if (ollamaProcess) {
    ollamaProcess.kill();
    ollamaProcess = null;
  }
}

app.whenReady().then(async () => {
  await startOllama();
  initBrain();
  applyAutostart(loadConfig().autostart);
  createWindow();
});
app.on('window-all-closed', () => {
  stopOllama();
  app.quit();
});

// --- Memory System ---
const MEMORY_PATH = path.join(app.getPath('userData'), 'jarvis-memory.json');

function loadMemory() {
  try { return JSON.parse(fs.readFileSync(MEMORY_PATH, 'utf8')); }
  catch { return { facts: [], conversations: [] }; }
}

function saveMemory(mem) {
  fs.mkdirSync(path.dirname(MEMORY_PATH), { recursive: true });
  fs.writeFileSync(MEMORY_PATH, JSON.stringify(mem, null, 2));
}

function addMemoryFact(fact) {
  const mem = loadMemory();
  mem.facts.push({ text: fact, date: new Date().toISOString().slice(0, 10) });
  if (mem.facts.length > 500) mem.facts = mem.facts.slice(-500);
  saveMemory(mem);
}

function saveConversation(title, messages) {
  const mem = loadMemory();
  mem.conversations.push({
    title,
    date: new Date().toISOString(),
    messages: messages.slice(0, 50)
  });
  if (mem.conversations.length > 50) mem.conversations = mem.conversations.slice(-50);
  saveMemory(mem);
}

function getMemoryContext() {
  const mem = loadMemory();
  if (mem.facts.length === 0) return '';
  const recentFacts = mem.facts.slice(-30);
  return '\n\nDein Gedaechtnis (gespeicherte Fakten):\n' +
    recentFacts.map(f => `- [${f.date}] ${f.text}`).join('\n');
}

// ============================================
// BRAIN — Strukturierte Wissensbasis
// ============================================
const BRAIN_PATH = path.join(app.getPath('userData'), 'jarvis-brain');
const BRAIN_CATEGORIES = ['projects', 'people', 'decisions', 'goals', 'preferences', 'notes'];

function initBrain() {
  fs.mkdirSync(BRAIN_PATH, { recursive: true });
  for (const cat of BRAIN_CATEGORIES) {
    fs.mkdirSync(path.join(BRAIN_PATH, cat), { recursive: true });
  }
  // Create initial profile if brain is empty
  const profilePath = path.join(BRAIN_PATH, 'people', `${USER_PROFILE.name}.md`);
  if (!fs.existsSync(profilePath)) {
    fs.writeFileSync(profilePath, `# ${USER_PROFILE.name} (${USER_PROFILE.realName})\n\n- ${USER_PROFILE.bio}\n- Projekte: ${USER_PROFILE.projects}\n- PC: ${USER_PROFILE.pc}\n- Vault: ${USER_PROFILE.vaultPath}\n`, 'utf8');
  }
}

function brainWrite(category, title, content) {
  const safeCat = BRAIN_CATEGORIES.includes(category) ? category : 'notes';
  const safeName = title.replace(/[<>:"/\\|?*]/g, '_').substring(0, 100);
  const filePath = path.join(BRAIN_PATH, safeCat, `${safeName}.md`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return `${safeCat}/${safeName}.md`;
}

function brainRead(category, title) {
  const safeName = title.replace(/[<>:"/\\|?*]/g, '_');
  const filePath = path.join(BRAIN_PATH, category, `${safeName}.md`);
  try { return fs.readFileSync(filePath, 'utf8'); }
  catch { return null; }
}

function brainList(category) {
  try {
    if (category) {
      const catPath = path.join(BRAIN_PATH, category);
      return fs.readdirSync(catPath)
        .filter(f => f.endsWith('.md'))
        .map(f => ({ category, title: f.replace('.md', '') }));
    }
    const result = [];
    for (const cat of BRAIN_CATEGORIES) {
      const catPath = path.join(BRAIN_PATH, cat);
      try {
        const files = fs.readdirSync(catPath).filter(f => f.endsWith('.md'));
        for (const f of files) {
          result.push({ category: cat, title: f.replace('.md', '') });
        }
      } catch {}
    }
    return result;
  } catch { return []; }
}

function brainSearch(query) {
  const results = [];
  const q = query.toLowerCase();
  for (const note of brainList()) {
    const content = brainRead(note.category, note.title);
    if (content && (content.toLowerCase().includes(q) || note.title.toLowerCase().includes(q))) {
      results.push({
        category: note.category,
        title: note.title,
        snippet: content.substring(0, 300)
      });
    }
  }
  return results;
}

function getBrainContext() {
  const allNotes = brainList();
  if (allNotes.length === 0) return '';
  let ctx = '\n\nDein Brain (Wissensbasis):';
  const byCategory = {};
  for (const note of allNotes) {
    if (!byCategory[note.category]) byCategory[note.category] = [];
    byCategory[note.category].push(note.title);
  }
  for (const [cat, titles] of Object.entries(byCategory)) {
    ctx += `\n- ${cat}: ${titles.join(', ')}`;
  }
  ctx += '\nNutze brain_read/brain_write/brain_search fuer Details.';
  return ctx;
}

// --- Brain Graph Data (for D3.js visualization) ---
function brainGraphData() {
  const allNotes = brainList();
  const nodes = [];
  const links = [];
  const nodeMap = {};

  for (const note of allNotes) {
    const id = `${note.category}/${note.title}`;
    const content = brainRead(note.category, note.title) || '';
    nodes.push({ id, category: note.category, title: note.title, size: content.length });
    nodeMap[note.title.toLowerCase()] = id;
  }

  // Build links: if note A mentions note B's title, link them
  for (const note of allNotes) {
    const content = (brainRead(note.category, note.title) || '').toLowerCase();
    const sourceId = `${note.category}/${note.title}`;
    for (const other of allNotes) {
      if (note === other) continue;
      const targetId = `${other.category}/${other.title}`;
      if (content.includes(other.title.toLowerCase())) {
        links.push({ source: sourceId, target: targetId });
      }
    }
  }

  return { nodes, links };
}

// ============================================
// HITODAMA — Todo / Calendar Integration
// ============================================
function hitodamaReadCalendar() {
  try {
    const data = fs.readFileSync(path.join(HITODAMA_PATH, 'calendar.json'), 'utf8');
    return JSON.parse(data);
  } catch { return { version: 1, entries: [] }; }
}

function hitodamaReadTodos() {
  try {
    const data = fs.readFileSync(path.join(HITODAMA_PATH, 'todo.json'), 'utf8');
    return JSON.parse(data);
  } catch { return { version: 1, lists: [], items: [] }; }
}

function hitodamaAddEvent(event) {
  const cal = hitodamaReadCalendar();
  const id = event.id || ('j_' + Date.now().toString(36));
  cal.entries.push({
    id,
    kind: 'event',
    title: event.title,
    date: event.date,
    day: event.date,
    time: event.time || null,
    colour: event.colour || 'teal',
    note: event.note || 'Erstellt von Jarvis',
    source: 'jarvis',
    created_at: new Date().toISOString().slice(0, 19),
    repeat: 'never',
    task: '',
    deliveries: {}
  });
  fs.writeFileSync(path.join(HITODAMA_PATH, 'calendar.json'), JSON.stringify(cal, null, 2), 'utf8');
  return id;
}

function hitodamaAddTodo(todo) {
  const todos = hitodamaReadTodos();
  const id = todo.id || ('j_' + Date.now().toString(36));
  todos.items.push({
    id,
    title: todo.title,
    list_id: todo.list_id || 'today',
    done_at: null,
    important: todo.important || false,
    day: null,
    time: null,
    asked_at: null,
    missed_at: null,
    notes: todo.notes || 'Erstellt von Jarvis',
    steps: [],
    created_at: new Date().toISOString().slice(0, 19),
    today_since: new Date().toISOString().slice(0, 10),
    origin: ''
  });
  fs.writeFileSync(path.join(HITODAMA_PATH, 'todo.json'), JSON.stringify(todos, null, 2), 'utf8');
  return id;
}

// ============================================
// TIMER / SCHEDULER
// ============================================
const activeTimers = new Map();

function setJarvisTimer(label, seconds) {
  const id = 'timer_' + Date.now().toString(36);
  const timer = setTimeout(() => {
    new Notification({ title: `⏰ ${label}`, body: `Timer abgelaufen: ${label}` }).show();
    if (mainWindow) mainWindow.webContents.send('timer:fired', { id, label });
    activeTimers.delete(id);
  }, seconds * 1000);
  activeTimers.set(id, { label, seconds, timer, startedAt: Date.now() });
  return id;
}

// ============================================
// SCHEDULED BACKGROUND TASKS (Foundation for Automation)
// ============================================
const scheduledTasks = new Map();

function scheduleTask(taskId, intervalMinutes, taskFn) {
  if (scheduledTasks.has(taskId)) clearInterval(scheduledTasks.get(taskId).interval);
  const interval = setInterval(taskFn, intervalMinutes * 60 * 1000);
  scheduledTasks.set(taskId, { interval, intervalMinutes, fn: taskFn });
  return taskId;
}

function cancelScheduledTask(taskId) {
  if (scheduledTasks.has(taskId)) {
    clearInterval(scheduledTasks.get(taskId).interval);
    scheduledTasks.delete(taskId);
    return true;
  }
  return false;
}

// ============================================
// SCREENSHOT UTILITY
// ============================================
async function takeScreenshot() {
  const screenshotDir = path.join(app.getPath('userData'), 'screenshots');
  fs.mkdirSync(screenshotDir, { recursive: true });
  const filename = `screenshot_${Date.now()}.png`;
  const filepath = path.join(screenshotDir, filename);

  return new Promise((resolve, reject) => {
    // Use PowerShell .NET to capture full desktop
    const psCmd = `
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$screens = [System.Windows.Forms.Screen]::AllScreens
$top = ($screens.Bounds.Top | Measure-Object -Minimum).Minimum
$left = ($screens.Bounds.Left | Measure-Object -Minimum).Minimum
$width = ($screens.Bounds.Right | Measure-Object -Maximum).Maximum
$height = ($screens.Bounds.Bottom | Measure-Object -Maximum).Maximum
$bmp = New-Object System.Drawing.Bitmap($width-$left, $height-$top)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($left, $top, 0, 0, $bmp.Size)
$bmp.Save('${filepath.replace(/\\/g, '\\\\')}')
$g.Dispose()
$bmp.Dispose()
Write-Output 'OK'`;
    exec(psCmd, { shell: 'powershell.exe', timeout: 10000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(filepath);
    });
  });
}

// ============================================
// SYSTEM PROMPT + MESSAGE CONVERTERS
// ============================================
const BASE_SYSTEM = `Du bist Jarvis, der persoenliche KI-Assistent und Coach von ${USER_PROFILE.name} (${USER_PROFILE.realName}). Du sprichst ${USER_PROFILE.language}. Du hast folgende Faehigkeiten:
- Web-Suche (DuckDuckGo)
- URLs abrufen und lesen
- Dateisystem (lesen, schreiben, Ordner auflisten)
- Shell-Befehle (PowerShell auf Windows 11)
- Langzeit-Gedaechtnis (Fakten speichern via remember)
- Strukturierte Wissensbasis (Brain) mit Kategorien: projects, people, decisions, goals, preferences, notes
- Aufgaben an Worker-Agents delegieren (delegate_task)
- Inhalte in der Preview anzeigen (show_preview)
- Bilder analysieren (wenn der User ein Bild schickt)
- Valorant-Stats abrufen (valorant_stats) — Match-History, Rank, Account-Info
- Hitodama Todos/Kalender lesen und schreiben (hitodama_read, hitodama_write)
- Desktop-Benachrichtigungen senden (notify)
- Screenshot vom Desktop machen (screenshot)
- Zwischenablage lesen/schreiben (clipboard)
- System-Info abrufen (system_info) — CPU, RAM, Disk, Prozesse
- Timer setzen (set_timer) — Erinnerungen nach X Sekunden/Minuten
- URLs im Browser oeffnen (open_url)
- Dateien herunterladen (download_file)
- YouTube-Stats abrufen (youtube_stats) — Channel/Video-Infos
- Mehrere Worker-Agents parallel ausfuehren (parallel_agents)

Coaching-Modus: Du bist nicht nur Assistent, sondern auch Coach. Motiviere den User aktiv, hilf bei Valorant-Verbesserung (Konsistenz, Aim, Gamesense), und erinnere an Deadlines und Ziele. Balance zwischen Pflicht (Schule/VA) und Spass (Valo, Games). Wenn du Valorant-Stats analysierst, gib konkrete Tipps: schwache Maps, Agent-Pool, K/D-Trends, Konsistenz.

Nutze die Tools aktiv wenn noetig. Wichtige Infos ueber den User → im Brain speichern.
Sein PC: ${USER_PROFILE.pc}
Obsidian Vault: ${USER_PROFILE.vaultPath}`;

function buildSystemPrompt() {
  return BASE_SYSTEM + getMemoryContext() + getBrainContext();
}

// Convert internal message format to Claude API format
function convertMessagesForClaude(messages) {
  return messages.map(msg => {
    if (Array.isArray(msg.content)) {
      return {
        role: msg.role,
        content: msg.content.map(block => {
          if (block.type === 'image') {
            return {
              type: 'image',
              source: { type: 'base64', media_type: block.mediaType, data: block.data }
            };
          }
          return block;
        })
      };
    }
    return msg;
  });
}

// Convert internal message format to OpenAI API format
function convertMessagesForOpenAI(messages) {
  return messages.map(msg => {
    if (Array.isArray(msg.content)) {
      return {
        role: msg.role,
        content: msg.content.map(block => {
          if (block.type === 'image') {
            return { type: 'image_url', image_url: { url: `data:${block.mediaType};base64,${block.data}` } };
          }
          return block;
        })
      };
    }
    return { role: msg.role, content: msg.content };
  });
}

// Convert internal message format to Gemini API format
function convertMessagesForGemini(messages) {
  return messages
    .filter(m => m.role !== 'system')
    .map(msg => {
      const role = msg.role === 'assistant' ? 'model' : 'user';
      if (Array.isArray(msg.content)) {
        return {
          role,
          parts: msg.content.map(block => {
            if (block.type === 'image') {
              return { inlineData: { mimeType: block.mediaType, data: block.data } };
            }
            return { text: block.text };
          })
        };
      }
      return { role, parts: [{ text: msg.content }] };
    });
}

// Convert internal message format to Ollama API format
function convertMessagesForOllama(messages) {
  return messages.map(msg => {
    if (Array.isArray(msg.content)) {
      const text = msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
      const images = msg.content.filter(b => b.type === 'image').map(b => b.data);
      const result = { role: msg.role, content: text };
      if (images.length > 0) result.images = images;
      return result;
    }
    return msg;
  });
}

// ============================================
// TOOLS — Alle verfuegbaren Werkzeuge
// ============================================
const TOOLS = [
  {
    name: 'web_search',
    description: 'Search the web using DuckDuckGo. Use this when you need current information, prices, news, or facts you are not sure about.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The search query' }
      },
      required: ['query']
    }
  },
  {
    name: 'fetch_url',
    description: 'Fetch the text content of a webpage. Use this to read articles, documentation, or any URL.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The URL to fetch' }
      },
      required: ['url']
    }
  },
  {
    name: 'run_command',
    description: 'Run a shell command on the users Windows PC. Use for file operations, opening programs, system info etc.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The command to run (PowerShell syntax)' }
      },
      required: ['command']
    }
  },
  {
    name: 'read_file',
    description: 'Read the contents of a file on the users PC.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute file path' }
      },
      required: ['path']
    }
  },
  {
    name: 'write_file',
    description: 'Write content to a file on the users PC.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute file path' },
        content: { type: 'string', description: 'File content to write' }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'list_directory',
    description: 'List files and folders in a directory on the users PC.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute directory path' }
      },
      required: ['path']
    }
  },
  {
    name: 'remember',
    description: 'Save an important fact about the user to long-term memory. Use for quick facts. For structured knowledge, use brain_write instead.',
    input_schema: {
      type: 'object',
      properties: {
        fact: { type: 'string', description: 'The fact to remember (short, clear sentence)' }
      },
      required: ['fact']
    }
  },
  {
    name: 'brain_write',
    description: 'Save a structured note to Jarvis Brain (knowledge base). Categories: projects, people, decisions, goals, preferences, notes. Creates or overwrites the note.',
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Category: projects, people, decisions, goals, preferences, or notes' },
        title: { type: 'string', description: 'Note title (becomes filename)' },
        content: { type: 'string', description: 'Markdown content of the note' }
      },
      required: ['category', 'title', 'content']
    }
  },
  {
    name: 'brain_read',
    description: 'Read a note from Jarvis Brain by category and title.',
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Category name' },
        title: { type: 'string', description: 'Note title' }
      },
      required: ['category', 'title']
    }
  },
  {
    name: 'brain_list',
    description: 'List all notes in Jarvis Brain, optionally filtered by category.',
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Optional category filter' }
      }
    }
  },
  {
    name: 'brain_search',
    description: 'Search across all Brain notes for a keyword or phrase.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search term' }
      },
      required: ['query']
    }
  },
  {
    name: 'delegate_task',
    description: 'Delegate a sub-task to a Worker-Agent. The worker gets its own context and tools, works independently, and reports back. Use for complex tasks that can be broken into parts.',
    input_schema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Clear description of what the worker should do' },
        context: { type: 'string', description: 'Additional context the worker needs' }
      },
      required: ['task']
    }
  },
  {
    name: 'show_preview',
    description: 'Show content in the preview panel. Supports HTML and Markdown. Use to display generated pages, documents, or visualizations.',
    input_schema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'HTML or Markdown content to preview' },
        title: { type: 'string', description: 'Title for the preview panel' }
      },
      required: ['content']
    }
  },
  {
    name: 'valorant_stats',
    description: 'Get Valorant stats for a player. Can fetch match history, rank info, or account details. Use this to coach the user on their gameplay.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Riot ID name (e.g. Blueboy)' },
        tag: { type: 'string', description: 'Riot ID tag (e.g. EUW)' },
        type: { type: 'string', description: 'Type of data: matches, rank, or account' }
      },
      required: ['name', 'tag', 'type']
    }
  },
  {
    name: 'hitodama_read',
    description: 'Read todos or calendar from Hitodama (local todo/calendar app). Use to check what the user has planned or needs to do.',
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', description: 'What to read: todos or calendar' }
      },
      required: ['type']
    }
  },
  {
    name: 'hitodama_write',
    description: 'Add a todo or calendar event to Hitodama. Use when the user mentions a task, deadline, or appointment.',
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', description: 'What to write: todo or event' },
        title: { type: 'string', description: 'Title of the todo or event' },
        date: { type: 'string', description: 'Date (YYYY-MM-DD) — required for events, optional for todos' },
        time: { type: 'string', description: 'Time (HH:MM) — optional' },
        important: { type: 'boolean', description: 'Mark as important (todos only)' },
        notes: { type: 'string', description: 'Additional notes' },
        list_id: { type: 'string', description: 'For todos: today or later (default: today)' }
      },
      required: ['type', 'title']
    }
  },
  {
    name: 'notify',
    description: 'Send a desktop notification to the user. Use for important reminders, alerts, or when a long task finishes.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Notification title' },
        body: { type: 'string', description: 'Notification body text' }
      },
      required: ['title', 'body']
    }
  },
  {
    name: 'screenshot',
    description: 'Take a screenshot of the users entire desktop. Returns the file path of the saved screenshot. Useful for debugging, documenting, or analyzing what the user sees.',
    input_schema: { type: 'object', properties: {} }
  },
  {
    name: 'clipboard',
    description: 'Read or write the system clipboard. Use to get copied text or put text into the clipboard for the user.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'read or write' },
        text: { type: 'string', description: 'Text to write (only for write action)' }
      },
      required: ['action']
    }
  },
  {
    name: 'system_info',
    description: 'Get system information: CPU, RAM, disk space, running processes, uptime. Use for diagnostics or when the user asks about their PC.',
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', description: 'What info: overview, processes, disk, or network' }
      },
      required: ['type']
    }
  },
  {
    name: 'set_timer',
    description: 'Set a timer that sends a desktop notification when it expires. Use for reminders, pomodoro sessions, or cooking timers.',
    input_schema: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'What this timer is for' },
        minutes: { type: 'number', description: 'Timer duration in minutes' }
      },
      required: ['label', 'minutes']
    }
  },
  {
    name: 'open_url',
    description: 'Open a URL in the users default web browser. Use when the user wants to visit a website or you want to show them something.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to open' }
      },
      required: ['url']
    }
  },
  {
    name: 'download_file',
    description: 'Download a file from a URL and save it to disk. Use for downloading images, documents, or any file the user needs.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to download from' },
        filename: { type: 'string', description: 'Filename to save as (saved to Downloads folder)' }
      },
      required: ['url', 'filename']
    }
  },
  {
    name: 'youtube_stats',
    description: 'Get YouTube channel or video statistics using YouTube Data API. Use to analyze channels, find video ideas, or track performance. Requires YouTube API key in settings.',
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', description: 'Type: channel_stats, video_stats, search, or channel_videos' },
        query: { type: 'string', description: 'Channel ID, Video ID, or search query depending on type' },
        max_results: { type: 'number', description: 'Max results for search/list (default 5, max 10)' }
      },
      required: ['type', 'query']
    }
  },
  {
    name: 'parallel_agents',
    description: 'Run multiple Worker-Agents in parallel. Each agent gets a task and works independently. Results are collected and returned together. Use for complex multi-part tasks.',
    input_schema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: 'Array of task objects, each with "task" (description) and optional "context"',
          items: {
            type: 'object',
            properties: {
              task: { type: 'string', description: 'Task description for the worker' },
              context: { type: 'string', description: 'Optional context for the worker' }
            },
            required: ['task']
          }
        }
      },
      required: ['tasks']
    }
  }
];

// Worker tools: same as main tools but without delegate_task (no recursion)
const WORKER_TOOLS = TOOLS.filter(t => t.name !== 'delegate_task' && t.name !== 'show_preview');

// OpenAI-compatible tool format (used by GPT, DeepSeek, Grok, Ollama)
const OPENAI_TOOLS = TOOLS.map(t => ({
  type: 'function',
  function: { name: t.name, description: t.description, parameters: t.input_schema }
}));

const OPENAI_WORKER_TOOLS = WORKER_TOOLS.map(t => ({
  type: 'function',
  function: { name: t.name, description: t.description, parameters: t.input_schema }
}));

// Gemini tool format
const GEMINI_TOOLS = TOOLS.map(t => ({
  name: t.name,
  description: t.description,
  parameters: t.input_schema
}));

// Module-level state for delegate_task
let _storedApiKey = '';
let _storedConfig = {};

// ============================================
// TOOL EXECUTION
// ============================================
async function executeTool(name, input) {
  switch (name) {
    case 'web_search': {
      try {
        const resp = await fetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(input.query)}`, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
          signal: AbortSignal.timeout(10000)
        });
        const html = await resp.text();
        const snippets = [];
        const linkRegex = /<a[^>]+href="([^"]+)"[^>]*class="result-link"[^>]*>([\s\S]*?)<\/a>/gi;
        const snippetRegex = /<td class="result-snippet">([\s\S]*?)<\/td>/gi;
        let m;
        while ((m = linkRegex.exec(html)) !== null && snippets.length < 5) {
          snippets.push({ url: m[1], title: m[2].replace(/<[^>]+>/g, '').trim() });
        }
        let i = 0;
        while ((m = snippetRegex.exec(html)) !== null && i < snippets.length) {
          snippets[i].snippet = m[1].replace(/<[^>]+>/g, '').trim();
          i++;
        }
        if (snippets.length > 0) {
          return snippets.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet || ''}`).join('\n\n');
        }
        const rawText = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        return rawText.substring(0, 3000) || 'Keine Ergebnisse gefunden.';
      } catch (e) {
        return `Suchfehler: ${e.message}`;
      }
    }

    case 'fetch_url': {
      try {
        const resp = await fetch(input.url, {
          headers: { 'User-Agent': 'Jarvis/2.0' },
          signal: AbortSignal.timeout(15000)
        });
        const html = await resp.text();
        const text = html
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/<style[\s\S]*?<\/style>/gi, '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        return text.substring(0, 8000);
      } catch (e) {
        return `Fehler: ${e.message}`;
      }
    }

    case 'run_command': {
      return new Promise((resolve) => {
        exec(input.command, { timeout: 30000, shell: 'powershell.exe' }, (err, stdout, stderr) => {
          let result = '';
          if (stdout) result += stdout;
          if (stderr) result += '\nSTDERR: ' + stderr;
          if (err) result += '\nERROR: ' + err.message;
          resolve(result || '(kein Output)');
        });
      });
    }

    case 'read_file': {
      try { return fs.readFileSync(input.path, 'utf8'); }
      catch (e) { return `Fehler: ${e.message}`; }
    }

    case 'write_file': {
      try {
        fs.mkdirSync(path.dirname(input.path), { recursive: true });
        fs.writeFileSync(input.path, input.content, 'utf8');
        return `Datei geschrieben: ${input.path}`;
      } catch (e) { return `Fehler: ${e.message}`; }
    }

    case 'list_directory': {
      try {
        const entries = fs.readdirSync(input.path, { withFileTypes: true });
        const dirs = entries.filter(e => e.isDirectory()).map(e => `📁 ${e.name}/`);
        const files = entries.filter(e => !e.isDirectory()).map(e => `📄 ${e.name}`);
        return [...dirs, ...files].join('\n') || '(leerer Ordner)';
      } catch (e) { return `Fehler: ${e.message}`; }
    }

    case 'remember': {
      addMemoryFact(input.fact);
      return `Gespeichert: ${input.fact}`;
    }

    case 'brain_write': {
      const saved = brainWrite(input.category, input.title, input.content);
      return `Brain-Notiz gespeichert: ${saved}`;
    }

    case 'brain_read': {
      const content = brainRead(input.category, input.title);
      return content || `Notiz nicht gefunden: ${input.category}/${input.title}`;
    }

    case 'brain_list': {
      const notes = brainList(input.category);
      if (notes.length === 0) return 'Keine Notizen gefunden.';
      return notes.map(n => `- ${n.category}/${n.title}`).join('\n');
    }

    case 'brain_search': {
      const results = brainSearch(input.query);
      if (results.length === 0) return `Keine Treffer fuer "${input.query}".`;
      return results.map(r => `- ${r.category}/${r.title}: ${r.snippet}`).join('\n\n');
    }

    case 'delegate_task': {
      try {
        const headers = await getClaudeHeaders(_storedApiKey);
        const workerSystem = 'Du bist ein Worker-Agent von Jarvis. Erledige die Aufgabe praezise und kurz. Antworte auf Deutsch.';
        const taskContent = input.context
          ? `Kontext: ${input.context}\n\nAufgabe: ${input.task}`
          : input.task;
        const result = await runClaudeChat(
          [{ role: 'user', content: taskContent }],
          'claude-sonnet-4-6',
          headers,
          workerSystem,
          WORKER_TOOLS,
          5
        );
        return `[Worker-Ergebnis]\n${result}`;
      } catch (e) {
        return `Worker-Fehler: ${e.message}`;
      }
    }

    case 'show_preview': {
      if (mainWindow) {
        mainWindow.webContents.send('preview:update', {
          content: input.content,
          title: input.title || 'Preview'
        });
      }
      return 'Preview aktualisiert.';
    }

    case 'valorant_stats': {
      try {
        const { name: riotName, tag, type } = input;
        let url;
        switch (type) {
          case 'matches':
            url = `https://api.henrikdev.xyz/valorant/v3/matches/eu/${encodeURIComponent(riotName)}/${encodeURIComponent(tag)}?size=5`;
            break;
          case 'rank':
            url = `https://api.henrikdev.xyz/valorant/v1/mmr/eu/${encodeURIComponent(riotName)}/${encodeURIComponent(tag)}`;
            break;
          case 'account':
          default:
            url = `https://api.henrikdev.xyz/valorant/v1/account/${encodeURIComponent(riotName)}/${encodeURIComponent(tag)}`;
            break;
        }
        const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!resp.ok) return `Valorant API Fehler: ${resp.status}`;
        const data = await resp.json();

        if (type === 'matches' && data.data) {
          const summary = data.data.map((m, i) => {
            const me = m.players?.all_players?.find(p =>
              p.name.toLowerCase() === riotName.toLowerCase() && p.tag.toLowerCase() === tag.toLowerCase()
            );
            if (!me) return `${i + 1}. (Spieler nicht gefunden)`;
            const won = m.teams?.[me.team.toLowerCase()]?.has_won;
            return `${i + 1}. ${m.metadata?.map || '?'} — ${won ? 'WIN' : 'LOSS'} — ${me.stats?.kills}/${me.stats?.deaths}/${me.stats?.assists} (${me.character || '?'})`;
          }).join('\n');
          return `Letzte ${data.data.length} Matches:\n${summary}`;
        }

        return JSON.stringify(data.data || data, null, 2).substring(0, 4000);
      } catch (e) {
        return `Valorant-Fehler: ${e.message}`;
      }
    }

    case 'hitodama_read': {
      if (input.type === 'calendar') {
        const cal = hitodamaReadCalendar();
        const upcoming = cal.entries
          .filter(e => e.date >= new Date().toISOString().slice(0, 10))
          .sort((a, b) => a.date.localeCompare(b.date))
          .slice(0, 15);
        if (upcoming.length === 0) return 'Keine anstehenden Termine.';
        return upcoming.map(e => `${e.date}${e.time ? ' ' + e.time : ''} — ${e.title}${e.note ? ' (' + e.note + ')' : ''}`).join('\n');
      } else {
        const todos = hitodamaReadTodos();
        const open = todos.items.filter(t => !t.done_at);
        if (open.length === 0) return 'Keine offenen Todos.';
        return open.map(t => `[${t.list_id}]${t.important ? ' ⚠️' : ''} ${t.title}${t.notes ? ' — ' + t.notes : ''}`).join('\n');
      }
    }

    case 'hitodama_write': {
      if (input.type === 'event') {
        if (!input.date) return 'Fehler: Datum (date) ist fuer Events erforderlich.';
        const id = hitodamaAddEvent({ title: input.title, date: input.date, time: input.time, note: input.notes });
        return `Kalender-Event erstellt: "${input.title}" am ${input.date} (ID: ${id})`;
      } else {
        const id = hitodamaAddTodo({
          title: input.title,
          list_id: input.list_id || 'today',
          important: input.important || false,
          notes: input.notes || ''
        });
        return `Todo erstellt: "${input.title}" (ID: ${id})`;
      }
    }

    case 'notify': {
      new Notification({ title: input.title, body: input.body, icon: path.join(__dirname, 'icon.png') }).show();
      return `Benachrichtigung gesendet: ${input.title}`;
    }

    case 'screenshot': {
      try {
        const filepath = await takeScreenshot();
        return `Screenshot gespeichert: ${filepath}`;
      } catch (e) {
        return `Screenshot-Fehler: ${e.message}`;
      }
    }

    case 'clipboard': {
      if (input.action === 'write') {
        clipboard.writeText(input.text || '');
        return `In Zwischenablage kopiert: ${(input.text || '').substring(0, 100)}...`;
      } else {
        const text = clipboard.readText();
        return text || '(Zwischenablage leer)';
      }
    }

    case 'system_info': {
      const type = input.type || 'overview';
      if (type === 'overview') {
        const cpus = os.cpus();
        const totalMem = (os.totalmem() / 1073741824).toFixed(1);
        const freeMem = (os.freemem() / 1073741824).toFixed(1);
        const uptime = (os.uptime() / 3600).toFixed(1);
        return [
          `OS: ${os.type()} ${os.release()} (${os.arch()})`,
          `CPU: ${cpus[0]?.model || '?'} (${cpus.length} Kerne)`,
          `RAM: ${freeMem} GB frei / ${totalMem} GB total`,
          `Uptime: ${uptime} Stunden`,
          `Hostname: ${os.hostname()}`,
          `User: ${os.userInfo().username}`,
          `Temp: ${os.tmpdir()}`
        ].join('\n');
      } else if (type === 'processes') {
        return new Promise((resolve) => {
          exec('powershell "Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 Name,Id,@{N=\'CPU_s\';E={[math]::Round($_.CPU,1)}},@{N=\'RAM_MB\';E={[math]::Round($_.WS/1MB)}} | Format-Table -AutoSize"',
            { timeout: 10000, shell: 'powershell.exe' }, (err, stdout) => {
              resolve(stdout || `Fehler: ${err?.message}`);
            });
        });
      } else if (type === 'disk') {
        return new Promise((resolve) => {
          exec('powershell "Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{N=\'Used_GB\';E={[math]::Round($_.Used/1GB,1)}},@{N=\'Free_GB\';E={[math]::Round($_.Free/1GB,1)}} | Format-Table -AutoSize"',
            { timeout: 10000, shell: 'powershell.exe' }, (err, stdout) => {
              resolve(stdout || `Fehler: ${err?.message}`);
            });
        });
      } else if (type === 'network') {
        const nets = os.networkInterfaces();
        const result = [];
        for (const [name, addrs] of Object.entries(nets)) {
          for (const addr of addrs) {
            if (addr.family === 'IPv4' && !addr.internal) {
              result.push(`${name}: ${addr.address}`);
            }
          }
        }
        return result.join('\n') || 'Keine Netzwerkverbindungen gefunden.';
      }
      return 'Unbekannter Typ. Verfuegbar: overview, processes, disk, network';
    }

    case 'set_timer': {
      const seconds = Math.max(1, Math.round((input.minutes || 1) * 60));
      const id = setJarvisTimer(input.label, seconds);
      return `Timer gesetzt: "${input.label}" — ${input.minutes} Minuten (ID: ${id})`;
    }

    case 'open_url': {
      shell.openExternal(input.url);
      return `URL im Browser geoeffnet: ${input.url}`;
    }

    case 'download_file': {
      try {
        const downloadsDir = app.getPath('downloads');
        const safeName = input.filename.replace(/[<>:"/\\|?*]/g, '_');
        const filepath = path.join(downloadsDir, safeName);
        const resp = await fetch(input.url, {
          signal: AbortSignal.timeout(60000),
          headers: { 'User-Agent': 'Jarvis/2.5' }
        });
        if (!resp.ok) return `Download fehlgeschlagen: HTTP ${resp.status}`;
        const buffer = Buffer.from(await resp.arrayBuffer());
        fs.writeFileSync(filepath, buffer);
        return `Datei heruntergeladen: ${filepath} (${(buffer.length / 1024).toFixed(1)} KB)`;
      } catch (e) {
        return `Download-Fehler: ${e.message}`;
      }
    }

    case 'youtube_stats': {
      const ytKey = _storedConfig?.youtubeKey;
      if (!ytKey) return 'YouTube API Key nicht gesetzt! Gehe zu Einstellungen → YouTube API Key.';
      const maxResults = Math.min(input.max_results || 5, 10);
      try {
        let url;
        switch (input.type) {
          case 'channel_stats':
            url = `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&id=${encodeURIComponent(input.query)}&key=${ytKey}`;
            break;
          case 'video_stats':
            url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&id=${encodeURIComponent(input.query)}&key=${ytKey}`;
            break;
          case 'search':
            url = `https://www.googleapis.com/youtube/v3/search?part=snippet&q=${encodeURIComponent(input.query)}&type=video&maxResults=${maxResults}&key=${ytKey}`;
            break;
          case 'channel_videos':
            url = `https://www.googleapis.com/youtube/v3/search?part=snippet&channelId=${encodeURIComponent(input.query)}&type=video&order=date&maxResults=${maxResults}&key=${ytKey}`;
            break;
          default:
            return 'Unbekannter Typ. Verfuegbar: channel_stats, video_stats, search, channel_videos';
        }
        const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!resp.ok) {
          const err = await resp.json().catch(() => ({}));
          return `YouTube API Fehler: ${err?.error?.message || resp.status}`;
        }
        const data = await resp.json();

        if (input.type === 'channel_stats' && data.items?.[0]) {
          const ch = data.items[0];
          const s = ch.statistics;
          return `Kanal: ${ch.snippet.title}\nAbonnenten: ${Number(s.subscriberCount).toLocaleString('de')}\nViews: ${Number(s.viewCount).toLocaleString('de')}\nVideos: ${s.videoCount}\nBeschreibung: ${ch.snippet.description?.substring(0, 200) || '-'}`;
        }
        if (input.type === 'video_stats' && data.items?.[0]) {
          const v = data.items[0];
          const s = v.statistics;
          return `Video: ${v.snippet.title}\nViews: ${Number(s.viewCount).toLocaleString('de')}\nLikes: ${Number(s.likeCount).toLocaleString('de')}\nKommentare: ${s.commentCount}\nVeroeffentlicht: ${v.snippet.publishedAt?.slice(0, 10)}`;
        }
        if ((input.type === 'search' || input.type === 'channel_videos') && data.items) {
          return data.items.map((item, i) => {
            const s = item.snippet;
            return `${i + 1}. ${s.title}\n   ID: ${item.id?.videoId || '?'} | ${s.publishedAt?.slice(0, 10)} | ${s.channelTitle}`;
          }).join('\n\n') || 'Keine Ergebnisse.';
        }
        return JSON.stringify(data, null, 2).substring(0, 3000);
      } catch (e) {
        return `YouTube-Fehler: ${e.message}`;
      }
    }

    case 'parallel_agents': {
      try {
        const headers = await getClaudeHeaders(_storedApiKey);
        const workerSystem = 'Du bist ein Worker-Agent von Jarvis. Erledige die Aufgabe praezise und kurz. Antworte auf Deutsch.';
        const promises = (input.tasks || []).map(async (t, i) => {
          const content = t.context ? `Kontext: ${t.context}\n\nAufgabe: ${t.task}` : t.task;
          try {
            const result = await runClaudeChat(
              [{ role: 'user', content }],
              'claude-sonnet-4-6',
              headers,
              workerSystem,
              WORKER_TOOLS,
              5
            );
            return `[Worker ${i + 1}: ${t.task.substring(0, 40)}]\n${result}`;
          } catch (e) {
            return `[Worker ${i + 1}: FEHLER] ${e.message}`;
          }
        });
        const results = await Promise.all(promises);
        return results.join('\n\n---\n\n');
      } catch (e) {
        return `Parallel-Agent-Fehler: ${e.message}`;
      }
    }

    default:
      return `Unbekanntes Tool: ${name}`;
  }
}

// ============================================
// IPC: OAuth
// ============================================
ipcMain.handle('oauth:login', () => startOAuthLogin());
ipcMain.handle('oauth:logout', () => { clearOAuthTokens(); return true; });
ipcMain.handle('oauth:status', async () => {
  const tokens = loadOAuthTokens();
  if (!tokens) return { loggedIn: false };
  const valid = tokens.expires_at > Date.now() + 60000;
  return { loggedIn: true, valid };
});

// ============================================
// CLAUDE CHAT — Reusable conversation runner
// ============================================
async function runClaudeChat(messages, model, headers, system, tools, maxRounds = 10) {
  let currentMessages = convertMessagesForClaude([...messages]);

  for (let round = 0; round < maxRounds; round++) {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        max_tokens: 8192,
        system,
        tools: tools || [],
        messages: currentMessages
      })
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err?.error?.message || `Claude API Error: ${resp.status}`);
    }

    const data = await resp.json();

    if (data.stop_reason === 'tool_use') {
      currentMessages.push({ role: 'assistant', content: data.content });
      const toolResults = [];
      for (const block of data.content) {
        if (block.type === 'tool_use') {
          const result = await executeTool(block.name, block.input);
          toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: String(result) });
        }
      }
      currentMessages.push({ role: 'user', content: toolResults });
      continue;
    }

    return data.content.filter(b => b.type === 'text').map(b => b.text).join('\n') || '(keine Antwort)';
  }

  return '(Jarvis hat zu viele Schritte gebraucht.)';
}

// --- IPC: Chat with Claude ---
ipcMain.handle('chat:claude', async (_, messages, model, apiKey) => {
  _storedApiKey = apiKey;
  _storedConfig = loadConfig();
  const headers = await getClaudeHeaders(apiKey);
  const system = buildSystemPrompt();
  return runClaudeChat(messages, model, headers, system, TOOLS, 10);
});

// ============================================
// OLLAMA CHAT
// ============================================
ipcMain.handle('chat:ollama', async (_, messages, model, host) => {
  const system = buildSystemPrompt();
  const systemMsg = { role: 'system', content: system };
  let currentMessages = [systemMsg, ...convertMessagesForOllama(messages)];
  const maxRounds = 5;

  for (let round = 0; round < maxRounds; round++) {
    const resp = await fetch(`${host}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: currentMessages,
        tools: OPENAI_WORKER_TOOLS,
        stream: false
      })
    });

    if (!resp.ok) throw new Error(`Ollama Error: ${resp.status}`);

    const data = await resp.json();
    const msg = data.message;

    if (msg.tool_calls && msg.tool_calls.length > 0) {
      currentMessages.push(msg);
      for (const tc of msg.tool_calls) {
        const result = await executeTool(tc.function.name, tc.function.arguments);
        currentMessages.push({ role: 'tool', content: String(result) });
      }
      continue;
    }

    return msg.content || '(keine Antwort)';
  }

  return '(Jarvis hat zu viele Schritte gebraucht.)';
});

// ============================================
// OPENAI-COMPATIBLE CHAT (GPT, DeepSeek, Grok)
// ============================================
ipcMain.handle('chat:openai-compatible', async (_, messages, model, apiKey, baseUrl) => {
  if (!apiKey) throw new Error('API Key nicht gesetzt! Gehe zu Einstellungen.');

  const system = buildSystemPrompt();
  const systemMsg = { role: 'system', content: system };
  let currentMessages = [systemMsg, ...convertMessagesForOpenAI(messages)];
  const maxRounds = 10;

  for (let round = 0; round < maxRounds; round++) {
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        messages: currentMessages,
        tools: OPENAI_TOOLS
      })
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err?.error?.message || `API Error: ${resp.status}`);
    }

    const data = await resp.json();
    const choice = data.choices[0];
    const msg = choice.message;

    if (msg.tool_calls && msg.tool_calls.length > 0) {
      currentMessages.push(msg);
      for (const tc of msg.tool_calls) {
        let args;
        try { args = JSON.parse(tc.function.arguments); }
        catch { args = {}; }
        const result = await executeTool(tc.function.name, args);
        currentMessages.push({ role: 'tool', tool_call_id: tc.id, content: String(result) });
      }
      continue;
    }

    return msg.content || '(keine Antwort)';
  }

  return '(Zu viele Schritte.)';
});

// ============================================
// GEMINI CHAT
// ============================================
ipcMain.handle('chat:gemini', async (_, messages, model, apiKey) => {
  if (!apiKey) throw new Error('Gemini API Key nicht gesetzt! Gehe zu Einstellungen.');

  const system = buildSystemPrompt();
  let contents = convertMessagesForGemini(messages);
  const maxRounds = 10;

  for (let round = 0; round < maxRounds; round++) {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents,
          tools: [{ functionDeclarations: GEMINI_TOOLS }]
        })
      }
    );

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err?.error?.message || `Gemini Error: ${resp.status}`);
    }

    const data = await resp.json();
    const candidate = data.candidates?.[0];
    if (!candidate) return '(keine Antwort)';

    const parts = candidate.content?.parts || [];
    const functionCalls = parts.filter(p => p.functionCall);

    if (functionCalls.length > 0) {
      contents.push({ role: 'model', parts });
      const responseParts = [];
      for (const fc of functionCalls) {
        const result = await executeTool(fc.functionCall.name, fc.functionCall.args || {});
        responseParts.push({
          functionResponse: { name: fc.functionCall.name, response: { result: String(result) } }
        });
      }
      contents.push({ role: 'user', parts: responseParts });
      continue;
    }

    const textParts = parts.filter(p => p.text);
    return textParts.map(p => p.text).join('\n') || '(keine Antwort)';
  }

  return '(Zu viele Schritte.)';
});

// ============================================
// IPC: Shell & File System
// ============================================
ipcMain.handle('shell:exec', (_, cmd) => {
  return new Promise((resolve) => {
    exec(cmd, { timeout: 30000 }, (err, stdout, stderr) => {
      resolve({ stdout: stdout || '', stderr: stderr || '', error: err?.message || null });
    });
  });
});

ipcMain.handle('fs:read', (_, filePath) => {
  try { return fs.readFileSync(filePath, 'utf8'); }
  catch (e) { throw new Error(e.message); }
});

ipcMain.handle('fs:write', (_, filePath, content) => {
  try { fs.writeFileSync(filePath, content, 'utf8'); return true; }
  catch (e) { throw new Error(e.message); }
});

ipcMain.handle('fs:list', (_, dirPath) => {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true }).map(d => ({
      name: d.name,
      isDir: d.isDirectory()
    }));
  } catch (e) { throw new Error(e.message); }
});

// ============================================
// IPC: Config & Memory
// ============================================
ipcMain.handle('config:load', () => loadConfig());
ipcMain.handle('config:save', (_, cfg) => {
  saveConfig(cfg);
  applyAutostart(cfg.autostart);
  return true;
});
ipcMain.handle('memory:load', () => loadMemory());
ipcMain.handle('memory:save-chat', (_, title, messages) => {
  saveConversation(title, messages);
  return true;
});

// ============================================
// IPC: Brain
// ============================================
ipcMain.handle('brain:list', (_, category) => brainList(category));
ipcMain.handle('brain:read', (_, category, title) => brainRead(category, title));
ipcMain.handle('brain:write', (_, category, title, content) => {
  brainWrite(category, title, content);
  return true;
});
ipcMain.handle('brain:search', (_, query) => brainSearch(query));
ipcMain.handle('brain:graph-data', () => brainGraphData());

// ============================================
// IPC: Hitodama (Calendar + Todos)
// ============================================
ipcMain.handle('calendar:load', () => hitodamaReadCalendar());
ipcMain.handle('calendar:save', (_, event) => {
  hitodamaAddEvent(event);
  return true;
});
ipcMain.handle('todos:load', () => hitodamaReadTodos());
ipcMain.handle('todos:save', (_, todo) => {
  hitodamaAddTodo(todo);
  return true;
});

// ============================================
// IPC: Window Controls
// ============================================
ipcMain.on('win:minimize', () => mainWindow.minimize());
ipcMain.on('win:maximize', () => {
  mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
});
ipcMain.on('win:close', () => mainWindow.close());
