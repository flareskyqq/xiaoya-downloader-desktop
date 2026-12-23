const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const DOCKER_ENV = { ...process.env, DOCKER_API_VERSION: '1.45' };

const DEFAULT_SETTINGS = {
  threads: 4,
  downloadDir: path.join(app.getPath('documents'), 'XiaoyaDownloads').replace(/\\/g, '/'),
  baseUrl: 'http://127.0.0.1:5678/',
  username: 'dav',
  password: 'guest_Api789',
  container: 'xiaoya-alist',
};

let settings = loadJson(path.join(app.getPath('userData'), 'settings.json'), DEFAULT_SETTINGS);
let queue = loadJson(path.join(app.getPath('userData'), 'queue.json'), []);
let running = false;
let activeItem = null;
let activeControllers = [];
let containerStatus = 'unknown';
let sign = '';
let token = '';
let tokenTime = 0;
let speed = 0;
let lastSpeedTime = Date.now();
let lastSpeedDone = 0;
let mainWindow = null;

function loadJson(file, fallback) {
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(fallback)) return Array.isArray(parsed) ? parsed : [...fallback];
      return { ...fallback, ...parsed };
    }
  } catch (_) {}
  return Array.isArray(fallback) ? [...fallback] : { ...fallback };
}
function saveJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}
function saveSettings() { saveJson(path.join(app.getPath('userData'), 'settings.json'), settings); }
function saveQueue() { saveJson(path.join(app.getPath('userData'), 'queue.json'), queue); }
function safeJson(text) {
  return JSON.parse(text.replace(/[\u0000-\u001F]/g, ' '));
}
function broadcast() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('state', getState());
  }
}
function getState() {
  return { settings, queue, running, containerStatus, sign, speed, activeKey: activeItem ? activeItem.key : '' };
}
function clampThreads(n) {
  return Math.max(1, Math.min(8, parseInt(n, 10) || 4));
}

async function docker(args) {
  return (await execFileAsync('docker', args, { env: DOCKER_ENV, timeout: 20000 })).stdout.trim();
}
async function refreshContainer() {
  try {
    containerStatus = await docker(['inspect', settings.container, '--format', '{{.State.Status}}']);
    sign = containerStatus === 'running' ? await docker(['exec', settings.container, 'cat', '/index/md5']) : '';
    if (!/^[0-9a-f]{32}$/i.test(sign)) sign = '';
  } catch (_) {
    containerStatus = 'missing';
    sign = '';
  }
  broadcast();
}
async function getToken(force = false) {
  if (!force && token && Date.now() - tokenTime < 1800000) return token;
  const r = await fetch(settings.baseUrl.replace(/\/$/, '') + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: settings.username, password: settings.password }),
  });
  const j = safeJson(await r.text());
  if (j.code !== 200) throw new Error('登录小雅失败: ' + j.message);
  token = j.data.token;
  tokenTime = Date.now();
  return token;
}
async function apiPost(endpoint, body, auth = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = await getToken();
  const r = await fetch(settings.baseUrl.replace(/\/$/, '') + endpoint, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  const j = safeJson(await r.text());
  if (j.code === 401 && auth) {
    await getToken(true);
    return apiPost(endpoint, body, true);
  }
  if (j.code !== 200) throw new Error(j.message || 'API error');
  return j.data;
}
async function listDir(relPath) {
  const p = '/' + String(relPath || '').replace(/^\/+/, '');
  const data = await apiPost('/api/fs/list', { path: p, password: '', page: 1, per_page: 0, refresh: false });
  return (data.content || []).map(x => ({
    name: x.name, size: x.size, isDir: !!x.is_dir, modified: x.modified,
    path: p === '/' ? x.name : p.replace(/\/$/, '') + '/' + x.name,
  }));
}
async function getFile(relPath) {
  return apiPost('/api/fs/get', { path: '/' + relPath.replace(/^\/+/, ''), password: '', page: 1, per_page: 0, refresh: false });
}

function keyOf(pathStr, name) { return pathStr + '/' + name; }
let speedHistory = [];
function updateSpeed() {
  const now = Date.now();
  const totalDone = activeItem ? activeItem.done : 0;
  speedHistory.push([now, totalDone]);
  while (speedHistory.length > 2 && now - speedHistory[0][0] > 8000) speedHistory.shift();
  const first = speedHistory[0];
  const span = (now - first[0]) / 1000;
  speed = activeItem && span > 0.5 ? Math.max(0, (totalDone - first[1]) / span) : 0;
  lastSpeedTime = now;
  lastSpeedDone = totalDone;
}
function startEngine() {
  if (running) return;
  running = true;
  speedHistory = [];
  lastSpeedTime = Date.now();
  lastSpeedDone = activeItem ? activeItem.done : 0;
  broadcast();
  pump();
}
function stopEngine() {
  running = false;
  speed = 0;
  speedHistory = [];
  activeControllers.forEach(c => { try { c.abort(); } catch (_) {} });
  activeControllers = [];
  if (activeItem && activeItem.status === 'downloading') {
    activeItem.status = 'queued';
    activeItem.done = 0;
    const local = localPath(activeItem);
    fsp.rm(local + '.tmp', { force: true }).catch(() => {});
  }
  activeItem = null;
  saveQueue();
  broadcast();
}
function localPath(item) {
  const parts = item.path.split('/').filter(Boolean);
  const leaf = parts.length ? parts[parts.length - 1] : '';
  return leaf ? path.join(settings.downloadDir, leaf, item.name)
              : path.join(settings.downloadDir, item.name);
}
async function collectFiles(dirPath) {
  const items = await listDir(dirPath);
  let out = [];
  for (const it of items) {
    const full = dirPath.replace(/\/$/, '') + '/' + it.name;
    if (it.isDir) out = out.concat(await collectFiles(full));
    else out.push({ path: dirPath, name: it.name, size: it.size || 0 });
  }
  return out;
}
async function enqueue(dirPath, names) {
  let added = 0;
  for (const name of names) {
    const full = (dirPath ? dirPath.replace(/\/$/, '') + '/' : '') + name;
    let entries;
    try {
      const info = await apiPost('/api/fs/get', {
        path: '/' + full, password: '', page: 1, per_page: 0, refresh: false,
      });
      if (info.is_dir) {
        entries = await collectFiles(full);
      } else {
        entries = [{ path: dirPath, name, size: info.size || 0 }];
      }
    } catch (_) {
      entries = [{ path: dirPath, name, size: 0 }];
    }
    for (const e of entries) {
      const k = keyOf(e.path, e.name);
      if (queue.some(x => x.key === k)) continue;
      queue.push({ key: k, path: e.path, name: e.name, size: e.size, done: 0, status: 'queued', error: '' });
      added++;
    }
  }
  saveQueue();
  broadcast();
  if (running) pump();
  return added;
}
function cancelItem(key) {
  const idx = queue.findIndex(x => x.key === key);
  if (idx < 0) return;
  if (activeItem && activeItem.key === key) {
    activeControllers.forEach(c => { try { c.abort(); } catch (_) {} });
    activeControllers = [];
  }
  fsp.rm(localPath(queue[idx]) + '.tmp', { force: true }).catch(() => {});
  queue.splice(idx, 1);
  saveQueue();
  broadcast();
  if (running) pump();
}

async function fetchChunk(url, start, end, controller) {
  const r = await fetch(url, {
    headers: { Range: `bytes=${start}-${end}`, 'User-Agent': 'Mozilla/5.0' },
    signal: controller.signal,
  });
  if (r.status === 403) {
    const fresh = await getFile((activeItem.path ? activeItem.path + '/' : '') + activeItem.name);
    return fetchChunk(fresh.raw_url, start, end, controller);
  }
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r;
}

async function downloadItem(item) {
  activeItem = item;
  item.status = 'downloading';
  item.done = 0;
  item.error = '';
  broadcast();
  const local = localPath(item);
  const tmp = local + '.tmp';
  try {
    await fsp.mkdir(path.dirname(local), { recursive: true });
    const info = await getFile(item.key);
    const size = info.size || 0;
    item.size = size;
    const url = info.raw_url;
    const workers = clampThreads(settings.threads);
    const useRanges = size > 4 * 1024 * 1024 && workers > 1;
    await fsp.rm(tmp, { force: true });
    const handle = await fsp.open(tmp, 'w');
    await handle.close();
    if (useRanges) await fsp.truncate(tmp, size);

    const ranges = [];
    if (useRanges) {
      const part = Math.ceil(size / workers);
      for (let i = 0; i < workers; i++) {
        const s = i * part;
        const e = Math.min(size - 1, s + part - 1);
        if (s <= e) ranges.push([s, e]);
      }
    } else {
      ranges.push([0, size - 1]);
    }

    activeControllers = ranges.map(() => new AbortController());
    const perChunk = new Array(ranges.length).fill(0);
    const tick = setInterval(() => {
      item.done = perChunk.reduce((a, b) => a + b, 0);
      updateSpeed();
      broadcast();
    }, 250);

    try {
      await Promise.all(ranges.map(async ([s, e], idx) => {
        const controller = activeControllers[idx];
        const r = await fetchChunk(url, s, e, controller);
        const fh = await fsp.open(tmp, 'r+');
        try {
          let offset = s;
          if (r.body) {
            const reader = r.body.getReader();
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              await fh.write(value, 0, value.length, offset);
              offset += value.length;
              perChunk[idx] = offset - s;
            }
          }
        } finally {
          await fh.close();
        }
      }));
    } finally {
      clearInterval(tick);
    }

    item.done = perChunk.reduce((a, b) => a + b, 0);
    if (size > 0 && item.done !== size) throw new Error(`大小不符: ${item.done} != ${size}`);
    await fsp.rename(tmp, local);
    item.status = 'done';
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    item.status = 'queued';
    item.done = 0;
    item.error = String(err.message || err).slice(0, 200);
  } finally {
    activeControllers = [];
    activeItem = null;
    saveQueue();
    broadcast();
  }
}

async function pump() {
  if (!running || activeItem) return;
  const item = queue.find(x => x.status === 'queued');
  if (!item) { speed = 0; broadcast(); return; }
  await downloadItem(item);
  if (running) setTimeout(pump, 300);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1160, height: 800, minWidth: 900, minHeight: 600,
    title: '小雅下载器', backgroundColor: '#fafafa',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  mainWindow.webContents.on('console-message', (_, level, message) => console.log('[renderer]', level, message));
  mainWindow.webContents.on('did-fail-load', (_, code, desc) => console.error('[load]', code, desc));
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});
app.whenReady().then(() => {
  createWindow();
  refreshContainer();
  startEngine();
  setInterval(refreshContainer, 5000);
  setInterval(() => { updateSpeed(); broadcast(); }, 1500);

  ipcMain.handle('get-state', () => getState());
  ipcMain.handle('start-engine', () => { startEngine(); return getState(); });
  ipcMain.handle('stop-engine', () => { stopEngine(); return getState(); });
  ipcMain.handle('start-container', async () => {
    await docker(['start', settings.container]);
    await new Promise(r => setTimeout(r, 4000));
    await refreshContainer();
    return getState();
  });
  ipcMain.handle('stop-container', async () => {
    stopEngine();
    await docker(['stop', settings.container]);
    await refreshContainer();
    return getState();
  });
  ipcMain.handle('list-dir', async (_, p) => ({ items: await listDir(p), sign, containerStatus }));
  ipcMain.handle('enqueue', async (_, p, names) => enqueue(p, names));
  ipcMain.handle('cancel-item', (_, key) => cancelItem(key));
  ipcMain.handle('clear-done', () => {
    queue = queue.filter(x => x.status !== 'done');
    saveQueue(); broadcast(); return getState();
  });
  ipcMain.handle('save-settings', (_, next) => {
    settings = { ...settings, ...next };
    settings.threads = clampThreads(settings.threads);
    saveSettings();
    if (running) { stopEngine(); startEngine(); }
    refreshContainer();
    return getState();
  });
  ipcMain.handle('choose-dir', async () => {
    const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
    return r.canceled ? '' : r.filePaths[0].replace(/\\/g, '/');
  });
  ipcMain.handle('open-download-dir', () => shell.openPath(settings.downloadDir));
  ipcMain.handle('open-external', (_, url) => shell.openExternal(url));
});

app.on('before-quit', () => stopEngine());
app.on('window-all-closed', () => { stopEngine(); app.quit(); });
}
