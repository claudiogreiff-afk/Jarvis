const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { exec, spawn } = require('child_process');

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
      ollamaHost: 'http://localhost:11434',
      activeModel: 'claude',
      claudeModel: 'claude-sonnet-4-6',
      ollamaModel: 'qwen3.5:4b'
    };
  }
}

function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
}

// --- Window ---
let mainWindow;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 700,
    minWidth: 500,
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
  if (ollamaWasRunning) return; // already running, don't touch it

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
  if (ollamaWasRunning) return; // we didn't start it, don't kill it
  if (ollamaProcess) {
    ollamaProcess.kill();
    ollamaProcess = null;
  }
}

app.whenReady().then(async () => {
  await startOllama();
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
  // Keep max 500 facts
  if (mem.facts.length > 500) mem.facts = mem.facts.slice(-500);
  saveMemory(mem);
}

function saveConversation(title, messages) {
  const mem = loadMemory();
  mem.conversations.push({
    title,
    date: new Date().toISOString(),
    messages: messages.slice(0, 50) // keep last 50 messages max
  });
  // Keep max 50 conversations
  if (mem.conversations.length > 50) mem.conversations = mem.conversations.slice(-50);
  saveMemory(mem);
}

function getMemoryContext() {
  const mem = loadMemory();
  if (mem.facts.length === 0) return '';
  const recentFacts = mem.facts.slice(-30); // last 30 facts
  return '\n\nDein Gedaechtnis (gespeicherte Fakten ueber den User):\n' +
    recentFacts.map(f => `- [${f.date}] ${f.text}`).join('\n');
}

// --- IPC: Config ---
ipcMain.handle('config:load', () => loadConfig());
ipcMain.handle('config:save', (_, cfg) => { saveConfig(cfg); return true; });

// --- IPC: Memory ---
ipcMain.handle('memory:load', () => loadMemory());
ipcMain.handle('memory:save-chat', (_, title, messages) => {
  saveConversation(title, messages);
  return true;
});

// --- IPC: Window controls ---
ipcMain.on('win:minimize', () => mainWindow.minimize());
ipcMain.on('win:maximize', () => {
  mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
});
ipcMain.on('win:close', () => mainWindow.close());

// --- Tools for Claude ---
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
    name: 'remember',
    description: 'Save an important fact about the user to long-term memory. Use this when the user tells you something personal, a preference, a project detail, or anything worth remembering for future conversations. Examples: name, job, projects, preferences, important dates.',
    input_schema: {
      type: 'object',
      properties: {
        fact: { type: 'string', description: 'The fact to remember (short, clear sentence)' }
      },
      required: ['fact']
    }
  }
];

// --- Tool Execution ---
async function executeTool(name, input) {
  switch (name) {
    case 'web_search': {
      try {
        // Use DuckDuckGo lite (simpler HTML, easier to parse)
        const resp = await fetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(input.query)}`, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
          signal: AbortSignal.timeout(10000)
        });
        const html = await resp.text();
        // Extract text from result table rows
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
        // Fallback: just strip all HTML and return raw text
        const rawText = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        return rawText.substring(0, 3000) || 'Keine Ergebnisse gefunden.';
      } catch (e) {
        return `Suchfehler: ${e.message}`;
      }
    }
    case 'fetch_url': {
      const resp = await fetch(input.url, {
        headers: { 'User-Agent': 'Jarvis/1.0' },
        signal: AbortSignal.timeout(15000)
      });
      const html = await resp.text();
      // Strip HTML tags, keep text
      const text = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      return text.substring(0, 8000); // cap at 8k chars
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
    case 'remember': {
      addMemoryFact(input.fact);
      return `Gespeichert: ${input.fact}`;
    }
    default:
      return `Unbekanntes Tool: ${name}`;
  }
}

// --- IPC: OAuth ---
ipcMain.handle('oauth:login', () => startOAuthLogin());
ipcMain.handle('oauth:logout', () => { clearOAuthTokens(); return true; });
ipcMain.handle('oauth:status', async () => {
  const tokens = loadOAuthTokens();
  if (!tokens) return { loggedIn: false };
  const valid = tokens.expires_at > Date.now() + 60000;
  return { loggedIn: true, valid };
});

// --- IPC: Chat with Claude (with tool use) ---
ipcMain.handle('chat:claude', async (_, messages, model, apiKey) => {
  const memoryCtx = getMemoryContext();
  const SYSTEM = 'Du bist Jarvis, der persoenliche KI-Assistent von Blueboy (Claudio). Du sprichst Deutsch. Du hast Zugriff auf Web-Suche, URL-Abruf, Dateisystem, Shell-Befehle und ein Langzeit-Gedaechtnis. Nutze die Tools aktiv wenn noetig. Wenn der User dir etwas Wichtiges ueber sich erzaehlt, speichere es mit dem remember-Tool. Sein PC: Windows 11, i7-12700KF, RTX 5070, Vault unter C:\\Users\\claud\\Documents\\Brain\\.' + memoryCtx;

  const headers = await getClaudeHeaders(apiKey);
  let currentMessages = [...messages];
  const maxRounds = 10; // max tool-use rounds

  for (let round = 0; round < maxRounds; round++) {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: model,
        max_tokens: 8192,
        system: SYSTEM,
        tools: TOOLS,
        messages: currentMessages
      })
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err?.error?.message || `Claude API Error: ${resp.status}`);
    }

    const data = await resp.json();

    // Check if Claude wants to use tools
    if (data.stop_reason === 'tool_use') {
      // Add assistant response (with tool_use blocks)
      currentMessages.push({ role: 'assistant', content: data.content });

      // Execute each tool call and collect results
      const toolResults = [];
      for (const block of data.content) {
        if (block.type === 'tool_use') {
          const result = await executeTool(block.name, block.input);
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: result
          });
        }
      }

      // Send tool results back
      currentMessages.push({ role: 'user', content: toolResults });
      continue; // next round
    }

    // No more tool use — extract final text
    const textParts = data.content
      .filter(b => b.type === 'text')
      .map(b => b.text);
    return textParts.join('\n') || '(keine Antwort)';
  }

  // If we exhausted rounds, try to return any text Claude gave us
  return '(Jarvis hat zu viele Schritte gebraucht. Versuch die Frage einfacher zu stellen.)';
});

// --- Ollama Tool Format ---
const OLLAMA_TOOLS = TOOLS.map(t => ({
  type: 'function',
  function: {
    name: t.name,
    description: t.description,
    parameters: t.input_schema
  }
}));

// --- IPC: Chat with Ollama (with tool use) ---
ipcMain.handle('chat:ollama', async (_, messages, model, host) => {
  const memoryCtx = getMemoryContext();
  const systemMsg = {
    role: 'system',
    content: 'Du bist Jarvis, der persoenliche KI-Assistent von Blueboy (Claudio). Du sprichst Deutsch. Du hast Zugriff auf Web-Suche, URL-Abruf, Dateisystem, Shell-Befehle und ein Langzeit-Gedaechtnis. Nutze die Tools aktiv wenn noetig. Sein PC: Windows 11, i7-12700KF, RTX 5070, Vault unter C:\\Users\\claud\\Documents\\Brain\\.' + memoryCtx
  };

  let currentMessages = [systemMsg, ...messages];
  const maxRounds = 5;

  for (let round = 0; round < maxRounds; round++) {
    const resp = await fetch(`${host}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: model,
        messages: currentMessages,
        tools: OLLAMA_TOOLS,
        stream: false
      })
    });

    if (!resp.ok) {
      throw new Error(`Ollama Error: ${resp.status}`);
    }

    const data = await resp.json();
    const msg = data.message;

    // Check for tool calls
    if (msg.tool_calls && msg.tool_calls.length > 0) {
      currentMessages.push(msg);

      for (const tc of msg.tool_calls) {
        const result = await executeTool(tc.function.name, tc.function.arguments);
        currentMessages.push({
          role: 'tool',
          content: result
        });
      }
      continue;
    }

    return msg.content || '(keine Antwort)';
  }

  return '(Jarvis hat zu viele Schritte gebraucht.)';
});

// --- IPC: Shell command ---
ipcMain.handle('shell:exec', (_, cmd) => {
  return new Promise((resolve) => {
    exec(cmd, { timeout: 30000 }, (err, stdout, stderr) => {
      resolve({ stdout: stdout || '', stderr: stderr || '', error: err?.message || null });
    });
  });
});

// --- IPC: File system ---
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
