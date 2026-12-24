const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const DOCKER_ENV = { ...process.env, DOCKER_API_VERSION: '1.45' };

const DEFAULT_SETTINGS = {
  threads: 4,
  closeAction: 'tray',
  downloadDir: path.join(app.getPath('documents'), 'XiaoyaDownloads').replace(/\\/g, '/'),
  baseUrl: 'http://127.0.0.1:5678/',
  username: 'dav',
  password: 'guest_Api789',
  container: 'xiaoya-alist',
  autoRestartAfter: 20,
};

let settings = loadJson(path.join(app.getPath('userData'), 'settings.json'), DEFAULT_SETTINGS);
let queue = loadJson(path.join(app.getPath('userData'), 'queue.json'), []);
queue.forEach(x => {
  if (x.status === 'downloading') {
    x.status = 'queued';
    const metaPath = localPath(x) + '.tmp.parts.json';
    if (fs.existsSync(metaPath)) {
      try {
        x.done = completedBytesFromMeta(JSON.parse(fs.readFileSync(metaPath, 'utf8')), x.size);
      } catch (_) {}
    }
  }
});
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
let tray = null;
let forceQuit = false;
const CHUNK_SIZE = 8 * 1024 * 1024;
let engineGen = 0;
let pumping = false;
let retryTimer = null;
let consecutiveFailures = 0;
let lastContainerStartedAt = '';
let failStreak = 0;
const LOG_FILE = path.join(app.getPath('userData'), 'download.log');

function logLine(msg) {
  try {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const ts = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    try { if (fs.statSync(LOG_FILE).size > 5 * 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.old'); } catch (_) {}
    fs.appendFileSync(LOG_FILE, `[${ts}] ${msg}\n`, 'utf8');
  } catch (_) {}
}
function getLogTail(lines = 300) {
  try {
    if (!fs.existsSync(LOG_FILE)) return '';
    const arr = fs.readFileSync(LOG_FILE, 'utf8').split(/\r?\n/);
    if (arr.length && arr[arr.length - 1] === '') arr.pop();
    return arr.slice(-lines).join('\n');
  } catch (_) { return ''; }
}
function schedulePump(delay) {
  if (retryTimer) return;
  retryTimer = setTimeout(() => { retryTimer = null; pump(); }, delay);
}
function fmtBytes(n) {
  if (!n || n <= 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(2) + ' ' + u[i];
}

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
  return { settings, queue, running, containerStatus, sign, speed, activeKey: activeItem ? activeItem.key : '', tokenHealth };
}
let tokenHealth = { mytoken: 'unknown', opentoken: 'unknown', quark: 'unknown', checkedAt: 0 };
function clampThreads(n) {
  return Math.max(1, Math.min(8, parseInt(n, 10) || 4));
}

async function docker(args, timeout = 20000) {
  return (await execFileAsync('docker', args, { env: DOCKER_ENV, timeout })).stdout.trim();
}
let authWindow = null;
let authBusy = false;
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function wslToWin(p) {
  if (!p) return p;
  const s = String(p).replace(/\\/g, '/');
  const m = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(s);
  if (m) return `${m[1].toUpperCase()}:/${m[2]}`;
  return s;
}
const DOUBAN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
let doubanDb = null;
function getDoubanDb() {
  if (doubanDb) return doubanDb;
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(app.getPath('userData'), 'douban-cache.db'));
  db.exec(`CREATE TABLE IF NOT EXISTS douban_cache (
    key TEXT PRIMARY KEY,
    query_name TEXT,
    subject_id TEXT,
    title TEXT,
    year TEXT,
    rating REAL DEFAULT 0,
    votes INTEGER DEFAULT 0,
    genres TEXT,
    intro TEXT DEFAULT '',
    episodes_count INTEGER DEFAULT 0,
    duration TEXT DEFAULT '',
    url TEXT,
    notfound INTEGER DEFAULT 0,
    updated_at INTEGER
  )`);
  // 老库兼容：之前没有 intro 列，自动补上
  try {
    const cols = db.prepare('PRAGMA table_info(douban_cache)').all().map(r => r.name);
    if (!cols.includes('intro')) db.exec("ALTER TABLE douban_cache ADD COLUMN intro TEXT DEFAULT ''");
    if (!cols.includes('episodes_count')) db.exec("ALTER TABLE douban_cache ADD COLUMN episodes_count INTEGER DEFAULT 0");
    if (!cols.includes('duration')) db.exec("ALTER TABLE douban_cache ADD COLUMN duration TEXT DEFAULT ''");
  } catch (_) {}
  doubanDb = db;
  return db;
}
function normalizeDoubanName(s) {
  return String(s || '')
    .replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)|（[^）]*）/g, '')
    .replace(/[《》「」<>〈〉]/g, '')
    .replace(/[._\-—:：·,，!！?？'"“”‘’]/g, '')
    .replace(/4k|1080p|2160p|720p|hdr|remux|bluray|web-dl|bdrip|中字|中文字幕|国语|粤语|双语|全集|合集|完结|高清|超清|蓝光|修复版?|导演剪辑版?|加长版?/gi, '')
    .replace(/\s+/g, '')
    .trim();
}
function doubanRowToInfo(row) {
  if (!row) return null;
  if (row.notfound) return { notfound: true, updatedAt: row.updated_at };
  return {
    id: row.subject_id, title: row.title, year: row.year,
    rating: row.rating || 0, votes: row.votes || 0,
    genres: row.genres ? String(row.genres).split('/').filter(Boolean) : [],
    intro: row.intro || '',
    episodes: row.episodes_count || 0,
    duration: row.duration || '',
    url: row.url, updatedAt: row.updated_at,
  };
}
function doubanCacheGetMany(names) {
  const out = {};
  try {
    const db = getDoubanDb();
    const stmt = db.prepare('SELECT * FROM douban_cache WHERE key = ?');
    for (const name of names || []) {
      const key = normalizeDoubanName(name);
      if (!key) continue;
      try { const row = stmt.get(key); if (row) out[name] = doubanRowToInfo(row); } catch (_) {}
    }
  } catch (_) {}
  return out;
}
function doubanSim(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const big = (s) => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const A = big(a), B = big(b);
  let inter = 0, tot = 0;
  for (const [g, na] of A) { tot += na; inter += Math.min(na, B.get(g) || 0); }
  for (const [, nb] of B) tot += nb;
  return tot ? (2 * inter) / tot : 0;
}
async function doubanFetchJson(url, referer) {
  const r = await fetch(url, {
    headers: { 'User-Agent': DOUBAN_UA, 'Referer': referer, 'Accept': 'application/json, text/plain, */*' },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error('豆瓣接口 HTTP ' + r.status);
  return await r.json();
}
function doubanTitleScore(nt, key) {
  if (!nt || !key) return 0;
  let score = (nt === key) ? 100 : doubanSim(nt, key) * 70;
  if (nt.includes(key) || key.includes(nt)) score = Math.max(score, 70);
  return score;
}
async function doubanMsearch(term) {
  // suggest 接口查不到部分条目（如「中东铁路」），兜底用移动版搜索页（服务端渲染 HTML）
  try {
    const r = await fetch('https://m.douban.com/search/?query=' + encodeURIComponent(term), {
      headers: { 'User-Agent': DOUBAN_UA, 'Referer': 'https://m.douban.com/' },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return [];
    const html = await r.text();
    const out = [];
    const re = /<a href="\/movie\/subject\/(\d+)\/"[^>]*>[\s\S]*?<span class="subject-title">([\s\S]*?)<\/span>/g;
    let m;
    while ((m = re.exec(html))) out.push({ id: m[1], title: m[2].replace(/<[^>]+>/g, '').trim() });
    return out;
  } catch (_) { return []; }
}
async function doubanQuery(name) {
  const key = normalizeDoubanName(name);
  if (!key) return { ok: false, message: '目录名无法匹配豆瓣' };
  try {
    let best = null, bestScore = 0;
    for (const term of [key, String(name).trim()]) {
      const list = await doubanFetchJson('https://movie.douban.com/j/subject_suggest?q=' + encodeURIComponent(term), 'https://movie.douban.com/');
      if (!Array.isArray(list)) continue;
      for (const c of list) {
        const nt = normalizeDoubanName(c.title || c.sub_title || '');
        const score = doubanTitleScore(nt, key);
        if (score >= 40 && score > bestScore) { bestScore = score; best = c; }
        if (score >= 100) break;
      }
      if (best) break;
    }
    if (!best) {
      for (const term of [key, String(name).trim()]) {
        const list = await doubanMsearch(term);
        for (const c of list) {
          const nt = normalizeDoubanName(c.title || '');
          const score = doubanTitleScore(nt, key);
          if (score >= 40 && score > bestScore) { bestScore = score; best = c; }
          if (score >= 100) break;
        }
        if (best) break;
      }
    }
    const db = getDoubanDb();
    const now = Date.now();
    if (best) {
      const m = await doubanFetchJson('https://m.douban.com/rexxar/api/v2/movie/' + best.id, 'https://m.douban.com/');
      const rating = m && m.rating ? Number(m.rating.value || 0) : 0;
      const votes = m && m.rating ? Number(m.rating.count || 0) : 0;
      const intro = String((m && m.intro) || '').trim();
      const episodes = Number((m && m.episodes_count) || 0) || 0;
      const duration = (Array.isArray(m && m.durations) && m.durations[0]) ? String(m.durations[0]) : '';
      const info = {
        id: String(best.id), title: m.title || best.title || name, year: String(m.year || best.year || ''),
        rating, votes, genres: Array.isArray(m.genres) ? m.genres : [], intro, episodes, duration,
        url: 'https://movie.douban.com/subject/' + best.id + '/',
      };
      db.prepare(`INSERT INTO douban_cache (key, query_name, subject_id, title, year, rating, votes, genres, intro, episodes_count, duration, url, notfound, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,?)
        ON CONFLICT(key) DO UPDATE SET query_name=excluded.query_name, subject_id=excluded.subject_id, title=excluded.title,
        year=excluded.year, rating=excluded.rating, votes=excluded.votes, genres=excluded.genres, intro=excluded.intro,
        episodes_count=excluded.episodes_count, duration=excluded.duration, url=excluded.url, notfound=0, updated_at=excluded.updated_at`)
        .run(key, String(name), info.id, info.title, info.year, info.rating, info.votes, info.genres.join('/'), info.intro, info.episodes, info.duration, info.url, now);
      logLine(`豆瓣查询: ${name} → ${info.title}（${info.year || '?'}）★${info.rating || '暂无评分'} ${info.votes}人评分`);
      return { ok: true, info: { ...info, updatedAt: now } };
    } else {
      db.prepare(`INSERT INTO douban_cache (key, query_name, subject_id, title, year, rating, votes, genres, url, notfound, updated_at)
        VALUES (?,?,?,?,?,0,0,?,?,1,?)
        ON CONFLICT(key) DO UPDATE SET query_name=excluded.query_name, notfound=1, updated_at=excluded.updated_at`)
        .run(key, String(name), '', '', '', '', '', now);
      logLine(`豆瓣查询: ${name} → 未匹配到豆瓣条目`);
      return { ok: true, info: { notfound: true, updatedAt: now } };
    }
  } catch (e) {
    const msg = String((e && e.message) || e);
    logLine(`豆瓣查询失败: ${name}: ${msg}`);
    return { ok: false, message: msg };
  }
}

async function getConfigDir() {
  // 返回给 docker -v 使用的目录原样（可能是 WSL 路径 /mnt/d/... 或 Windows 路径）；
  // 宿主机 Node 读写文件时需要用 wslToWin() 转成 Windows 路径。
  // 每次都优先读取当前配置的小雅容器真实 /data 挂载，避免沿用过期的「小雅配置目录」设置。
  try {
    const out = await docker(['inspect', settings.container, '--format', '{{json .Mounts}}']);
    const mounts = JSON.parse(out);
    const m = mounts.find(x => x.Destination === '/data' || x.Destination === '/data/');
    if (m && m.Source) return m.Source.replace(/\\/g, '/');
  } catch (_) {}
  throw new Error(`无法确定小雅配置目录：容器「${settings.container}」未找到 /data 挂载。请检查设置里的「小雅 Docker 容器名」是否对应正在运行的小雅容器。`);
}

async function refreshAliyunToken(kind) {
  if (authBusy) return { ok: false, message: '正在授权中，请先完成当前扫码窗口' };
  authBusy = true;
  let configDir = '';
  const setAuthStatus = (state, message) => {
    try {
      if (authWindow && !authWindow.isDestroyed()) authWindow.webContents.send('auth-status', { state, message });
    } catch (_) {}
  };
  try {
    configDir = await getConfigDir();
    const hostDir = wslToWin(configDir);
    const kindName = kind === 'mytoken' ? 'Refresh Token（mytoken.txt）' : kind === 'opentoken' ? 'Open Token（myopentoken.txt）' : '夸克 Cookie（quark_cookie.txt）';
    logLine(`开始扫码授权: ${kindName}，配置目录: ${configDir}${hostDir !== configDir ? '（宿主机路径: ' + hostDir + '）' : ''}`);
    await docker(['rm', '-f', 'xiaoya-auth']).catch(() => {});
    await docker(['volume', 'rm', 'xiaoya_auth_tmp']).catch(() => {});
    const rawDocker = async (args, timeout = 20000) => (await execFileAsync('docker', args, { env: DOCKER_ENV, timeout, maxBuffer: 16 * 1024 * 1024 })).stdout;
    const script = kind === 'mytoken'
      ? ['/aliyuntoken/aliyuntoken.py', '--qrcode_mode=web', '--api_url=base']
      : kind === 'opentoken'
        ? ['/aliyunopentoken/aliyunopentoken.py', '--qrcode_mode=web', '--api_url=auth.xiaoya.pro']
        : ['/quark_cookie/quark_cookie.py', '--qrcode_mode=web'];
    let dockerErr = '';
    // 授权容器使用独立的命名卷 /data，不再依赖 docker -v 的宿主路径映射（WSL 路径 /mnt/d 与 Windows 路径不一致时会挂到别处）
    const authProc = spawn('docker', ['run', '--rm', '--name', 'xiaoya-auth', '-p', '34256:34256',
      '-v', 'xiaoya_auth_tmp:/data', '-e', 'LANG=C.UTF-8', 'ddsderek/xiaoya-glue:python', ...script],
      { env: DOCKER_ENV, stdio: ['ignore', 'ignore', 'pipe'] });
    authProc.on('error', (e) => { dockerErr = String((e && e.message) || e); });
    if (authProc.stderr) authProc.stderr.on('data', (d) => { dockerErr = (dockerErr + d.toString()).slice(-500); });
    let ready = false;
    for (let i = 0; i < 120; i++) {
      await sleep(500);
      try {
        const r = await fetch('http://127.0.0.1:34256/status');
        if (r.ok) { ready = true; break; }
      } catch (_) {}
    }
    if (!ready) throw new Error('二维码服务启动超时（首次使用需要拉取镜像 ddsderek/xiaoya-glue:python，请检查网络或 Docker）' + (dockerErr.trim() ? '：' + dockerErr.trim().slice(-300) : ''));
    // 把现有的 token 文件放进授权容器的 /data，供脚本读取
    for (const f of ['mytoken.txt', 'myopentoken.txt', 'opentoken_url.txt', 'quark_cookie.txt', 'temp_transfer_folder_id.txt', 'folder_type.txt']) {
      const p = path.join(hostDir, f);
      if (fs.existsSync(p)) { try { await rawDocker(['cp', p, 'xiaoya-auth:/data/' + f], 15000); } catch (_) {} }
    }
    authWindow = new BrowserWindow({
      width: 440, height: 600, parent: mainWindow || undefined, modal: !!mainWindow, resizable: false,
      title: '扫码授权', backgroundColor: '#ffffff', autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, 'preload-auth.js'), contextIsolation: true },
    });
    authWindow.removeMenu();
    authWindow.loadFile(path.join(__dirname, 'renderer', 'auth.html'), { query: { kind } });
    authWindow.webContents.once('did-finish-load', () => {
      if (authWindow && !authWindow.isDestroyed()) authWindow.webContents.send('auth-status', { state: 'waiting', message: '等待扫码…' });
    });
    let result = 'timeout';
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      await sleep(800);
      if (!authWindow || authWindow.isDestroyed()) { result = 'canceled'; break; }
      try {
        const j = await (await fetch('http://127.0.0.1:34256/status')).json();
        if (j.status === 'success') { result = 'success'; break; }
        if (j.status === 'failure') { result = 'failure'; break; }
      } catch (_) {}
    }
    if (result !== 'success') {
      throw new Error(result === 'canceled' ? '已取消扫码' : result === 'failure' ? '扫码失败，请重试' : '等待扫码超时（3 分钟）');
    }
    setAuthStatus('success', '扫码成功，正在更新配置…');
    const catIn = async (p) => (await rawDocker(['exec', 'xiaoya-auth', 'cat', p], 15000)).toString('utf8');
    const writeHost = (name, content) => {
      const p = path.join(hostDir, name);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const text = content.endsWith('\n') ? content : content + '\n';
      fs.writeFileSync(p, text, 'utf8');
      if (fs.readFileSync(p, 'utf8').trim() !== content.trim()) throw new Error('写入校验失败: ' + p);
      return p;
    };
    let files = [];
    if (kind === 'mytoken') {
      files = ['mytoken.txt', 'temp_transfer_folder_id.txt', 'folder_type.txt'];
      const tok = (await catIn('/data/mytoken.txt')).trim();
      if (!tok) throw new Error('授权容器里没有生成 mytoken.txt');
      writeHost('mytoken.txt', tok);
      logLine('mytoken.txt 已写入配置目录，正在重建「小雅转存文件夹」并更新目录 ID…');
      setAuthStatus('success', '已获取 Refresh Token，正在重建小雅转存文件夹…');
      await rawDocker(['exec', 'xiaoya-auth', '/usr/local/bin/python3', '/get_folder_id/get_folder_id.py', '--data_path=/data', '--drive_mode=r'], 180000);
      const tok2 = (await catIn('/data/mytoken.txt')).trim() || tok;
      let folderId = ''; try { folderId = (await catIn('/data/temp_transfer_folder_id.txt')).trim(); } catch (_) {}
      let folderType = 'r'; try { folderType = (await catIn('/data/folder_type.txt')).trim() || 'r'; } catch (_) {}
      writeHost('mytoken.txt', tok2);
      if (folderId) writeHost('temp_transfer_folder_id.txt', folderId);
      writeHost('folder_type.txt', folderType);
      logLine('转存目录已更新: ' + (folderId || '完成'));
      setAuthStatus('success', '已更新 Refresh Token 和转存目录，正在重启小雅…');
    } else if (kind === 'opentoken') {
      files = ['myopentoken.txt', 'opentoken_url.txt'];
      const a = (await catIn('/data/myopentoken.txt')).trim();
      if (!a) throw new Error('授权容器里没有生成 myopentoken.txt');
      let b = ''; try { b = (await catIn('/data/opentoken_url.txt')).trim(); } catch (_) {}
      writeHost('myopentoken.txt', a);
      if (b) writeHost('opentoken_url.txt', b);
      logLine('Open Token 已更新（myopentoken.txt）');
      setAuthStatus('success', 'Open Token 已更新，正在重启小雅…');
    } else {
      files = ['quark_cookie.txt'];
      const c = (await catIn('/data/quark_cookie.txt')).trim();
      if (!c) throw new Error('授权容器里没有生成 quark_cookie.txt');
      writeHost('quark_cookie.txt', c);
      logLine('夸克 Cookie 已更新（quark_cookie.txt）');
      setAuthStatus('success', '夸克 Cookie 已更新，正在重启小雅…');
    }
    logLine(`已确认 ${files.join('、')} 已写入: ${hostDir}`);
    logLine('正在重启小雅容器以加载新 token…');
    stopEngine();
    token = '';
    tokenTime = 0;
    // 不等待 docker restart 返回：发出重启命令后立即返回成功，重启与加载在后台完成
    const restartPromise = docker(['restart', settings.container], 120000).catch((e) => {
      logLine('重启小雅失败: ' + String((e && e.message) || e));
    });
    const summary = `刷新成功：已更新 ${files.join('、')}，正在重启小雅`;
    logLine('授权完成：' + summary);
    setAuthStatus('success', '授权完成');
    (async () => {
      await restartPromise;
      logLine('小雅已重启，等待存储加载（约 45 秒）…');
      await sleep(45000);
      try { await refreshContainer(); } catch (_) {}
      if (!running) startEngine();
      try { await checkTokenHealth(); } catch (_) {}
      logLine('小雅已完成加载，下载引擎已恢复');
    })();
    return { ok: true, message: summary, files };
  } catch (err) {
    const msg = String((err && err.message) || err);
    logLine('授权失败: ' + msg);
    setAuthStatus('failure', msg);
    return { ok: false, message: msg };
  } finally {
    try { await docker(['rm', '-f', 'xiaoya-auth']); } catch (_) {}
    try { await docker(['volume', 'rm', 'xiaoya_auth_tmp']); } catch (_) {}
    if (authWindow && !authWindow.isDestroyed()) { try { authWindow.close(); } catch (_) {} }
    authWindow = null;
    authBusy = false;
  }
}
async function refreshContainer() {
  try {
    const info = await docker(['inspect', settings.container, '--format', '{{.State.Status}}|{{.State.StartedAt}}']);
    const parts = info.split('|');
    containerStatus = parts[0];
    const startedAt = parts[1] || '';
    sign = containerStatus === 'running' ? await docker(['exec', settings.container, 'cat', '/index/md5']) : '';
    if (!/^[0-9a-f]{32}$/i.test(sign)) sign = '';
    if (startedAt && lastContainerStartedAt && startedAt !== lastContainerStartedAt) {
      // 小雅容器被重启：清零失败退避与登录缓存，等它加载完存储后立刻重试
      consecutiveFailures = 0;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      token = '';
      tokenTime = 0;
      logLine('检测到小雅容器已重启，已清除失败退避，约 45 秒后立即重试…');
      if (running) schedulePump(45000); else startEngine();
    }
    if (startedAt) lastContainerStartedAt = startedAt;
  } catch (_) {
    containerStatus = 'missing';
    sign = '';
    lastContainerStartedAt = '';
  }
  broadcast();
}
async function checkTokenHealth() {
  const h = { mytoken: 'ok', opentoken: 'ok', quark: 'ok', checkedAt: Date.now() };
  let dir = '';
  try { dir = await getConfigDir(); } catch (_) { dir = ''; }
  dir = wslToWin(dir);
  if (!dir || !fs.existsSync(dir)) {
    tokenHealth = { mytoken: 'unknown', opentoken: 'unknown', quark: 'unknown', checkedAt: Date.now() };
    broadcast();
    return tokenHealth;
  }
  const read = (name) => { try { return fs.readFileSync(path.join(dir, name), 'utf8').trim(); } catch (_) { return ''; } };
  // mytoken.txt：不透明 refresh token，只能看文件是否存在 + 小雅日志
  if (!read('mytoken.txt')) h.mytoken = 'missing';
  // myopentoken.txt：JWT，直接解析 exp 判断是否过期
  const openTok = read('myopentoken.txt');
  if (!openTok) h.opentoken = 'missing';
  else {
    try {
      const parts = openTok.split('.');
      if (parts.length === 3) {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        if (payload.exp && payload.exp * 1000 < Date.now()) h.opentoken = 'expired';
      } else h.opentoken = 'invalid';
    } catch (_) { h.opentoken = 'invalid'; }
  }
  if (!read('quark_cookie.txt')) h.quark = 'missing';
  // 结合小雅本次启动后的日志判断（夸克 Cookie 失效、阿里云盘 refresh token 失效/账号不匹配等）
  try {
    const info = await docker(['inspect', settings.container, '--format', '{{.State.Status}}|{{.State.StartedAt}}'], 10000);
    const [status, startedAt] = info.split('|');
    if (status === 'running' && startedAt) {
      let out = '';
      try {
        const r = await execFileAsync('docker', ['logs', '--since', startedAt, settings.container], { env: DOCKER_ENV, timeout: 15000, maxBuffer: 32 * 1024 * 1024 });
        out = (r.stdout || '') + (r.stderr || '');
      } catch (e) { out = ((e && e.stdout) || '') + ((e && e.stderr) || ''); }
      for (const line of out.split(/\r?\n/)) {
        if (!line) continue;
        if (/driver: \[QuarkShare\][^\n]*Error:/i.test(line) || /QuarkShare[^\n]*st invalid/i.test(line)) h.quark = 'invalid';
        if (/driver: \[Aliyundrive/i.test(line) && /(RefreshTokenExpired|expired refresh_token|InvalidParameter\.RefreshToken|invalid_grant|failed to refresh token|refresh token is invalid)/i.test(line)) {
          h.mytoken = 'expired';
          if (h.opentoken === 'ok') h.opentoken = 'invalid';
        }
        if (/ForbiddenNoPermission\.File/.test(line)) {
          if (h.mytoken === 'ok') h.mytoken = 'invalid';
          if (h.opentoken === 'ok') h.opentoken = 'invalid';
        }
      }
    }
  } catch (_) {}
  tokenHealth = h;
  broadcast();
  return h;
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

async function searchXiaoya(keyword, type) {
  let kw = String(keyword || '').trim().replace(/^-+/, '');
  const len = [...kw].length;
  if (len < 2) return { items: [], total: 0, message: '搜索关键词至少需要 2 个字符' };
  if (len > 40) return { items: [], total: 0, message: '搜索关键词最长 40 个字符' };
  const t = ['video', 'music', 'ebook'].includes(type) ? type : 'all';
  const url = settings.baseUrl.replace(/\/$/, '') + '/search?box=' + encodeURIComponent(kw) + '&url=&type=' + encodeURIComponent(t);
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!r.ok) return { items: [], total: 0, message: '搜索请求失败：HTTP ' + r.status };
  const html = await r.text();
  if (/关键词太短|关键词太长|太短了|太长了/.test(html)) return { items: [], total: 0, message: '搜索关键词长度需在 2~40 个字符之间' };
  const items = [];
  const seen = new Set();
  const re = /<a href=\/([^>]+)>([^<]+)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    let href = m[1].trim();
    if (!href || href.startsWith('/')) continue;
    if (/^(https?:|search\?|whatsnew|sou\?|soutv)/i.test(href)) continue;
    href = href.split('#')[0];
    let p;
    try { p = decodeURIComponent(href); } catch (_) { p = href; }
    p = p.replace(/\/+$/, '');
    if (!p || seen.has(p)) continue;
    seen.add(p);
    items.push({ path: '/' + p, name: p.split('/').pop() || p });
  }
  return { items, total: items.length, message: '' };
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
  engineGen++;
  consecutiveFailures = 0;
  failStreak = 0;
  running = true;
  logLine('下载引擎启动');
  speedHistory = [];
  lastSpeedTime = Date.now();
  lastSpeedDone = activeItem ? activeItem.done : 0;
  broadcast();
  pump();
}
function stopEngine() {
  engineGen++;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  consecutiveFailures = 0;
  running = false;
  logLine('下载引擎停止');
  speed = 0;
  speedHistory = [];
  activeControllers.forEach(c => { try { c.abort(); } catch (_) {} });
  activeControllers = [];
  if (activeItem && activeItem.status === 'downloading') {
    activeItem.status = 'queued';
    const local = localPath(activeItem);
    const metaPath = local + '.tmp.parts.json';
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        activeItem.done = completedBytesFromMeta(meta, activeItem.size);
      } catch (_) {}
    }
  }
  saveQueue();
  broadcast();
}
async function restartXiaoya(reason) {
  logLine(`开始重启小雅容器${reason ? '（' + reason + '）' : ''}…`);
  stopEngine();
  try {
    await docker(['restart', settings.container], 120000);
    logLine('小雅已重启，等待存储加载（约 45 秒）…');
    await sleep(45000);
    token = '';
    tokenTime = 0;
    await refreshContainer();
    await checkTokenHealth().catch(() => {});
    if (!running) startEngine();
    logLine('小雅重启完成，下载引擎已恢复');
  } catch (e) {
    logLine('重启小雅失败: ' + String((e && e.message) || e));
    if (!running) startEngine();
    throw e;
  }
}
function pauseAll() {
  stopEngine();
  let changed = false;
  for (const x of queue) {
    if (x.status === 'queued' || x.status === 'downloading') { x.status = 'paused'; changed = true; }
  }
  if (changed) { saveQueue(); broadcast(); }
  logLine('暂停全部任务');
}
function resumeAll() {
  let changed = false;
  for (const x of queue) {
    if (x.status === 'paused') { x.status = 'queued'; changed = true; }
  }
  if (changed) { saveQueue(); broadcast(); }
  logLine('开始全部任务');
  startEngine();
}
function pauseItem(key) {
  const item = queue.find(x => x.key === key);
  if (!item || item.status === 'done' || item.status === 'paused') return;
  item.status = 'paused';
  logLine(`暂停任务: ${key}`);
  if (activeItem && activeItem.key === key) {
    activeControllers.forEach(c => { try { c.abort(); } catch (_) {} });
  }
  saveQueue();
  broadcast();
}
function resumeItem(key) {
  const item = queue.find(x => x.key === key);
  if (!item || item.status === 'done') return;
  if (item.status !== 'paused' && item.status !== 'queued') return;
  item.status = 'queued';
  item.error = '';
  logLine(`开始任务: ${key}`);
  saveQueue();
  broadcast();
  if (!running) startEngine(); else pump();
}
async function redownloadItem(key) {
  const item = queue.find(x => x.key === key);
  if (!item || item.status === 'done') return;
  item.status = 'paused';
  if (activeItem && activeItem.key === key) {
    activeControllers.forEach(c => { try { c.abort(); } catch (_) {} });
    for (let i = 0; i < 100 && activeItem && activeItem.key === key; i++) await sleep(100);
  }
  const idx = queue.indexOf(item);
  if (idx < 0) return;
  const local = localPath(item);
  try { fs.rmSync(local + '.tmp', { force: true }); } catch (_) {}
  try { fs.rmSync(local + '.tmp.parts.json', { force: true }); } catch (_) {}
  item.status = 'queued';
  item.done = 0;
  item.error = '';
  failStreak = 0;
  queue.splice(idx, 1);
  queue.push(item);
  logLine(`重新下载: ${key}（已删除已下载部分并重新加入队列）`);
  saveQueue();
  broadcast();
  if (!running) startEngine(); else pump();
}
function deleteItem(key) {
  const idx = queue.findIndex(x => x.key === key);
  if (idx < 0) return;
  const item = queue[idx];
  if (item.status !== 'done') return;
  queue.splice(idx, 1);
  logLine(`删除已完成任务记录: ${key}`);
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
  logLine(`取消任务: ${key}`);
  if (activeItem && activeItem.key === key) {
    activeControllers.forEach(c => { try { c.abort(); } catch (_) {} });
    activeControllers = [];
  }
  fsp.rm(localPath(queue[idx]) + '.tmp', { force: true }).catch(() => {});
  fsp.rm(localPath(queue[idx]) + '.tmp.parts.json', { force: true }).catch(() => {});
  queue.splice(idx, 1);
  saveQueue();
  broadcast();
  if (running) pump();
}

function chunkRange(idx, size) {
  const start = idx * CHUNK_SIZE;
  return [start, Math.min(size - 1, start + CHUNK_SIZE - 1)];
}
function completedBytesFromMeta(meta, size) {
  if (!meta || !Array.isArray(meta.done) || !size) return 0;
  let total = 0;
  const count = Math.ceil(size / CHUNK_SIZE);
  for (let i = 0; i < Math.min(count, meta.done.length); i++) {
    const len = chunkRange(i, size)[1] - chunkRange(i, size)[0] + 1;
    if (meta.done[i]) total += len;
    else if (Array.isArray(meta.part)) total += Math.min(len, Math.max(0, meta.part[i] || 0));
  }
  return total;
}
async function fetchChunk(urlRef, start, end, controller, depth = 0) {
  const r = await fetch(urlRef.value, {
    headers: { Range: `bytes=${start}-${end}`, 'User-Agent': 'Mozilla/5.0' },
    signal: controller.signal,
  });
  if ((r.status === 403 || r.status === 416) && depth < 1) {
    let snippet = '';
    try { snippet = (await r.text()).replace(/\s+/g, ' ').slice(0, 140); } catch (_) {}
    const fresh = await getFile((activeItem.path ? activeItem.path + '/' : '') + activeItem.name);
    urlRef.value = fresh.raw_url;
    logLine(`直链返回 ${r.status}${snippet ? '（' + snippet + '）' : ''}，已刷新直链后重试: ${start}-${end}`);
    return fetchChunk(urlRef, start, end, controller, depth + 1);
  }
  if (!r.ok) {
    let snippet = '';
    try { snippet = (await r.text()).replace(/\s+/g, ' ').slice(0, 180); } catch (_) {}
    let extra = '';
    if (r.status === 416) {
      try {
        const probe = await fetch(urlRef.value, { headers: { Range: 'bytes=0-0', 'User-Agent': 'Mozilla/5.0' } });
        const cr = probe.headers.get('content-range') || '';
        try { await probe.body?.cancel(); } catch (_) {}
        extra = `（远端实际 ${cr || '未知'}，记录大小 ${activeItem ? activeItem.size : '?'}）`;
      } catch (_) {}
    }
    const err = new Error(`HTTP ${r.status}${snippet ? ' ' + snippet : ''}${extra}`);
    err.status = r.status;
    throw err;
  }
  return r;
}

async function downloadItem(item) {
  const gen = engineGen;
  activeItem = item;
  item.status = 'downloading';
  item.error = '';
  logLine(`开始下载: ${item.key}（${fmtBytes(item.size || 0)}）`);
  broadcast();
  const local = localPath(item);
  const tmp = local + '.tmp';
  const metaPath = tmp + '.parts.json';
  let aborted = false;
  try {
    await fsp.mkdir(path.dirname(local), { recursive: true });
    const info = await getFile(item.key);
    const size = info.size || 0;
    item.size = size;
    if (!info.raw_url || /abnormal\.png/i.test(info.raw_url)) {
      checkTokenHealth().catch(() => {});
      throw new Error('小雅返回异常直链（abnormal.png）：阿里云盘转存/取链失败（可能分享失效、转存额度受限或触发限流），稍后自动重试');
    }
    const urlRef = { value: info.raw_url };
    logLine(`已获取直链: ${item.key}，大小 ${fmtBytes(size)}`);
    const workers = clampThreads(settings.threads);
    const totalChunks = Math.max(1, Math.ceil(size / CHUNK_SIZE));

    let meta = null;
    try {
      const parsed = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
      if (parsed.size === size && Array.isArray(parsed.done) && parsed.done.length === totalChunks) meta = parsed;
    } catch (_) {}
    if (!meta) meta = { size, done: new Array(totalChunks).fill(false), part: new Array(totalChunks).fill(0) };
    if (!Array.isArray(meta.part) || meta.part.length !== totalChunks) meta.part = new Array(totalChunks).fill(0);

    let tmpValid = false;
    try {
      tmpValid = (await fsp.stat(tmp)).size === size;
    } catch (_) {}
    if (!tmpValid) {
      const handle = await fsp.open(tmp, 'w');
      await handle.close();
      await fsp.truncate(tmp, size);
      meta.done.fill(false);
      meta.part = new Array(totalChunks).fill(0);
    }
    item.done = completedBytesFromMeta(meta, size);
    saveJson(metaPath, meta);

    activeControllers = new Array(workers).fill(null).map(() => new AbortController());
    let cursor = 0;
    const tick = setInterval(() => {
      item.done = completedBytesFromMeta(meta, size);
      saveJson(metaPath, meta);
      saveQueue();
      updateSpeed();
      broadcast();
    }, 1000);

    const worker = async (idx) => {
      const controller = activeControllers[idx];
      while (running && !aborted && gen === engineGen) {
        const ci = cursor++;
        if (ci >= totalChunks) break;
        if (meta.done[ci]) continue;
        const [s, e] = chunkRange(ci, size);
        const len = e - s + 1;
        let offset = s + Math.min(len, Math.max(0, meta.part[ci] || 0));
        let attempts = 0;
        while (offset <= e && running && gen === engineGen) {
          try {
            const r = await fetchChunk(urlRef, offset, e, controller);
            const fh = await fsp.open(tmp, 'r+');
            try {
              if (r.body) {
                const reader = r.body.getReader();
                while (true) {
                  const { value, done } = await reader.read();
                  if (done) break;
                  await fh.write(value, 0, value.length, offset);
                  offset += value.length;
                  meta.part[ci] = offset - s;
                }
              }
            } finally {
              await fh.close();
            }
          } catch (err) {
            if (controller.signal.aborted || !running || gen !== engineGen) break;
            const msg = String((err && err.message) || err);
            if (/HTTP (403|416)/.test(msg)) throw err;
            attempts++;
            if (attempts >= 3) throw err;
            logLine(`分片 ${ci} 读取中断，重试 ${attempts}/3: ${msg.slice(0, 120)}`);
            await new Promise(r => setTimeout(r, 1500));
          }
        }
        if (!running || gen !== engineGen) return;
        if (offset - s !== len) throw new Error(`分片 ${ci} 不完整`);
        meta.done[ci] = true;
        meta.part[ci] = len;
        saveJson(metaPath, meta);
        consecutiveFailures = 0;
        failStreak = 0;
        logLine(`完成分片 ${ci + 1}/${totalChunks}: ${item.name}`);
      }
    };

    try {
      await Promise.all(activeControllers.map((_, i) => worker(i)));
    } finally {
      clearInterval(tick);
    }

    if (aborted || !running || gen !== engineGen) {
      if (item.status !== 'paused') item.status = 'queued';
      item.done = completedBytesFromMeta(meta, size);
      return;
    }
    if (!meta.done.every(Boolean)) throw new Error('部分分片未完成');
    item.done = completedBytesFromMeta(meta, size);
    if (size > 0 && item.done !== size) throw new Error(`大小不符: ${item.done} != ${size}`);
    await fsp.rename(tmp, local);
    await fsp.rm(metaPath, { force: true });
    item.status = 'done';
    // 已完成的移到队列末尾，队列里始终未完成在前
    const doneIdx = queue.indexOf(item);
    if (doneIdx >= 0 && doneIdx !== queue.length - 1) { queue.splice(doneIdx, 1); queue.push(item); }
    logLine(`下载完成: ${item.key}（${fmtBytes(item.size || 0)}）`);
  } catch (err) {
    if (gen !== engineGen) return;
    item.status = 'queued';
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      item.done = completedBytesFromMeta(meta, item.size);
    } catch (_) { item.done = 0; }
    item.error = String(err.message || err).slice(0, 200);
    consecutiveFailures++;
    failStreak++;
    const threshold = Math.max(0, Math.min(999, parseInt(settings.autoRestartAfter, 10) || 0));
    let autoRestarting = false;
    if (threshold > 0 && failStreak >= threshold && !authBusy) {
      autoRestarting = true;
      failStreak = 0;
      logLine(`下载失败: ${item.key}: ${item.error}（连续失败已达设定阈值 ${threshold} 次，自动重启小雅后重试）`);
      restartXiaoya(`连续失败 ${threshold} 次`).catch(() => {});
    }
    if (!autoRestarting) {
      const delay = Math.min(120000, 5000 * Math.pow(2, consecutiveFailures - 1));
      logLine(`下载失败: ${item.key}: ${item.error}（${Math.round(delay / 1000)} 秒后重试，连续第 ${consecutiveFailures} 次）`);
      schedulePump(delay);
    }
  } finally {
    activeControllers = [];
    if (activeItem === item) activeItem = null;
    saveQueue();
    broadcast();
    if (running && !retryTimer) schedulePump(100);
  }
}

async function pump() {
  if (!running || activeItem || pumping) return;
  pumping = true;
  try {
    while (running && !activeItem) {
      const item = queue.find(x => x.status === 'queued');
      if (!item) { speed = 0; broadcast(); break; }
      await downloadItem(item);
      if (!running) break;
      if (item.status !== 'done') break; // 失败/中断：等退避定时器再试，避免紧循环狂刷
    }
  } finally {
    pumping = false;
  }
}

const WINDOW_STATE_FILE = path.join(app.getPath('userData'), 'window-state.json');
let windowSaveTimer = null;

function loadWindowState() {
  try {
    if (!fs.existsSync(WINDOW_STATE_FILE)) return null;
    const s = JSON.parse(fs.readFileSync(WINDOW_STATE_FILE, 'utf8'));
    const isMaximized = !!s.isMaximized;
    if (![s.x, s.y, s.width, s.height].every(Number.isFinite)) return { isMaximized };
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      const ix = Math.max(0, Math.min(s.x + s.width, a.x + a.width) - Math.max(s.x, a.x));
      const iy = Math.max(0, Math.min(s.y + s.height, a.y + a.height) - Math.max(s.y, a.y));
      return ix >= 100 && iy >= 50;
    });
    if (!visible) return { isMaximized };
    return { x: Math.round(s.x), y: Math.round(s.y), width: Math.round(s.width), height: Math.round(s.height), isMaximized };
  } catch (_) {
    return null;
  }
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const b = mainWindow.getNormalBounds();
    saveJson(WINDOW_STATE_FILE, {
      x: b.x, y: b.y, width: b.width, height: b.height,
      isMaximized: mainWindow.isMaximized(),
    });
  } catch (_) {}
}

function scheduleSaveWindowState() {
  clearTimeout(windowSaveTimer);
  windowSaveTimer = setTimeout(saveWindowState, 400);
}

function createWindow() {
  const appIcon = path.join(__dirname, 'assets', 'icon.png');
  const saved = loadWindowState();
  const winOpts = {
    width: saved && saved.width ? saved.width : 1160,
    height: saved && saved.height ? saved.height : 800,
    minWidth: 900, minHeight: 600,
    title: '小雅下载器', backgroundColor: '#fafafa',
    autoHideMenuBar: true, icon: appIcon,
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  };
  if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    winOpts.x = saved.x;
    winOpts.y = saved.y;
  } else {
    winOpts.center = true;
  }
  mainWindow = new BrowserWindow(winOpts);
  mainWindow.once('ready-to-show', () => {
    if (saved && saved.isMaximized) mainWindow.maximize();
    mainWindow.show();
  });
  mainWindow.on('resize', scheduleSaveWindowState);
  mainWindow.on('move', scheduleSaveWindowState);
  mainWindow.on('maximize', scheduleSaveWindowState);
  mainWindow.on('unmaximize', scheduleSaveWindowState);
  mainWindow.on('enter-full-screen', scheduleSaveWindowState);
  mainWindow.on('leave-full-screen', scheduleSaveWindowState);
  mainWindow.removeMenu();
  mainWindow.webContents.on('console-message', (_, level, message) => console.log('[renderer]', level, message));
  mainWindow.webContents.on('did-fail-load', (_, code, desc) => console.error('[load]', code, desc));
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('close', (e) => {
    clearTimeout(windowSaveTimer);
    saveWindowState();
    if (forceQuit) return;
    if (settings.closeAction === 'tray') {
      e.preventDefault();
      mainWindow.hide();
      return;
    }
    e.preventDefault();
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'question',
      buttons: ['取消', '退出'],
      defaultId: 0,
      cancelId: 0,
      title: '退出确认',
      message: '确定要退出小雅下载器吗？',
      detail: '当前下载会暂停，下次启动时可继续下载。',
    });
    if (choice === 1) {
      forceQuit = true;
      app.quit();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

async function createTray() {
  let icon;
  try { icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.png')); } catch (_) {}
  if (!icon || icon.isEmpty()) {
    try { icon = await app.getFileIcon(process.execPath); } catch (_) {}
  }
  try {
    tray = new Tray(icon && !icon.isEmpty() ? icon : nativeImage.createEmpty());
  } catch (err) {
    console.error('[tray] create failed', err);
    return;
  }
  tray.setToolTip('小雅下载器');
  tray.setContextMenu(Menu.buildFromTemplate([
    {
      label: '显示主窗口',
      click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } },
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => { forceQuit = true; app.quit(); },
    },
  ]));
  tray.on('double-click', () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
app.on('second-instance', () => {
  if (mainWindow) {
    if (!mainWindow.isVisible()) mainWindow.show();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});
app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  docker(['rm', '-f', 'xiaoya-auth']).catch(() => {});
  createWindow();
  createTray();
  logLine(`应用启动（下载目录: ${settings.downloadDir}，线程: ${settings.threads}）`);
  refreshContainer();
  setTimeout(() => { checkTokenHealth().catch(() => {}); }, 3000);
  setInterval(() => { checkTokenHealth().catch(() => {}); }, 60000);
  startEngine();
  setInterval(refreshContainer, 5000);
  setInterval(() => { updateSpeed(); broadcast(); }, 1500);

  ipcMain.handle('get-state', () => getState());
  ipcMain.handle('start-engine', () => { startEngine(); return getState(); });
  ipcMain.handle('stop-engine', () => { stopEngine(); return getState(); });
  ipcMain.handle('pause-all', () => { pauseAll(); return getState(); });
  ipcMain.handle('resume-all', () => { resumeAll(); return getState(); });
  ipcMain.handle('pause-item', (_, key) => { pauseItem(key); return getState(); });
  ipcMain.handle('resume-item', (_, key) => { resumeItem(key); return getState(); });
  ipcMain.handle('redownload-item', async (_, key) => { await redownloadItem(key); return getState(); });
  ipcMain.handle('delete-item', (_, key) => { deleteItem(key); return getState(); });
  ipcMain.handle('start-container', async () => {
    await docker(['start', settings.container]);
    await new Promise(r => setTimeout(r, 4000));
    await refreshContainer();
    await checkTokenHealth().catch(() => {});
    return getState();
  });
  ipcMain.handle('stop-container', async () => {
    stopEngine();
    await docker(['stop', settings.container]);
    await refreshContainer();
    return getState();
  });
  ipcMain.handle('restart-container', () => {
    stopEngine();
    logLine('正在重启小雅容器…');
    (async () => {
      try {
        await docker(['restart', settings.container], 120000);
        logLine('小雅已重启，等待存储加载（约 45 秒）…');
        await sleep(45000);
        token = '';
        tokenTime = 0;
        await refreshContainer();
        await checkTokenHealth().catch(() => {});
        if (!running) startEngine();
        logLine('小雅重启完成，下载引擎已恢复');
      } catch (e) {
        logLine('重启小雅失败: ' + String((e && e.message) || e));
      }
    })();
    return getState();
  });
  ipcMain.handle('list-dir', async (_, p) => ({ items: await listDir(p), sign, containerStatus }));
  ipcMain.handle('search-xiaoya', async (_, kw, type) => searchXiaoya(kw, type));
  ipcMain.handle('enqueue', async (_, p, names) => enqueue(p, names));
  ipcMain.handle('cancel-item', (_, key) => cancelItem(key));
  ipcMain.handle('clear-done', () => {
    queue = queue.filter(x => x.status !== 'done');
    saveQueue(); broadcast(); return getState();
  });
  ipcMain.handle('save-settings', (_, next) => {
    const oldThreads = settings.threads;
    const oldDir = settings.downloadDir;
    settings = { ...settings, ...next };
    settings.threads = clampThreads(settings.threads);
    settings.autoRestartAfter = Math.max(0, Math.min(999, parseInt(settings.autoRestartAfter, 10) || 0));
    saveSettings();
    if (running && (settings.threads !== oldThreads || settings.downloadDir !== oldDir)) {
      stopEngine();
      startEngine();
    }
    refreshContainer();
    return getState();
  });
  ipcMain.handle('choose-dir', async () => {
    const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
    return r.canceled ? '' : r.filePaths[0].replace(/\\/g, '/');
  });
  ipcMain.handle('open-download-dir', () => shell.openPath(settings.downloadDir));
  ipcMain.handle('open-external', (_, url) => shell.openExternal(url));
  ipcMain.handle('douban-cache-get', (_, names) => doubanCacheGetMany(names));
  ipcMain.handle('douban-query', (_, name) => doubanQuery(name));
  ipcMain.handle('get-log', (_, n) => getLogTail(n || 300));
  ipcMain.handle('clear-log', () => {
    try { fs.writeFileSync(LOG_FILE, '', 'utf8'); return true; } catch (_) { return false; }
  });
  ipcMain.handle('open-log-file', () => {
    if (fs.existsSync(LOG_FILE)) return shell.openPath(LOG_FILE);
    return '日志文件还不存在';
  });
  ipcMain.handle('refresh-aliyun-token', (_, kind) => refreshAliyunToken(kind));
});

app.on('before-quit', () => { forceQuit = true; clearTimeout(windowSaveTimer); saveWindowState(); stopEngine(); });
app.on('window-all-closed', () => {
  stopEngine();
  if (!forceQuit && settings.closeAction === 'tray') return;
  app.quit();
});
}
