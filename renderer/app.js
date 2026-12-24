let state = null;
let currentPath = '';
let browseItems = [];
let browseHistory = [];
let browseScroll = {};
let selected = new Set();
let searchResults = [];
let searchPage = 1;
let searchPageSize = 50;
let searchKeyword = '';

const ICON_DONE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.6 4.4 4.4L19 7.4"/></svg>';
const ICON_DOWNLOADING = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4.8v13.6"/><path d="m6.8 13.4 5.2 5.2 5.2-5.2"/></svg>';
const ICON_QUEUED = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.2"/><path d="M12 7.6V12l3 1.8"/></svg>';
const ICON_FOLDER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.8 7.2A1.7 1.7 0 0 1 5.5 5.5h4.1l2 2h6.9a1.7 1.7 0 0 1 1.7 1.7v7.6a1.7 1.7 0 0 1-1.7 1.7H5.5a1.7 1.7 0 0 1-1.7-1.7V7.2Z"/></svg>';

function fmt(n) {
  if (!n || n <= 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(2) + ' ' + u[i];
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function $(id) { return document.getElementById(id); }

function renderState(s) {
  state = s;
  const th = s.tokenHealth || {};
  const tokenLabels = { mytoken: '阿里云盘 Refresh Token（mytoken.txt）', opentoken: '阿里云盘 Open Token（myopentoken.txt）', quark: '夸克 Cookie（quark_cookie.txt）' };
  const badTokens = [];
  for (const k of ['mytoken', 'opentoken', 'quark']) {
    const st = th[k];
    if (st === 'expired' || st === 'invalid' || st === 'missing') {
      badTokens.push(tokenLabels[k] + (st === 'missing' ? ' 缺失' : st === 'expired' ? ' 已过期' : ' 已失效'));
    }
  }
  const alertEl = $('tokenAlert');
  if (alertEl) {
    if (badTokens.length) {
      $('tokenAlertText').textContent = '需要刷新授权：' + badTokens.join('；');
      alertEl.style.display = 'flex';
    } else {
      alertEl.style.display = 'none';
    }
  }
  const cOk = s.containerStatus === 'running';
  $('containerBadge').textContent = '小雅：' + (cOk ? '运行中' : s.containerStatus === 'missing' ? '未找到容器' : '已停止');
  $('containerBadge').className = 'badge ' + (cOk ? 'ok' : 'off');
  $('btnStartContainer').disabled = cOk;
  $('btnStopContainer').disabled = !cOk;
  $('btnRestartContainer').disabled = !cOk;
  $('btnAdd').disabled = !cOk;
  const done = s.queue.filter(x => x.status === 'done').length;
  const dl = s.queue.filter(x => x.status === 'downloading').length;
  const anyQueued = s.queue.some(x => x.status === 'queued');
  const anyPaused = s.queue.some(x => x.status === 'paused');
  const paused = !s.running && (anyPaused || anyQueued);
  $('summary').textContent = `队列 ${s.queue.length} 项 · 已完成 ${done} · 下载中 ${dl}` + (dl > 0 ? ` · ${fmt(s.speed)}/s` : '') + (paused ? ' · 已暂停' : '');
  $('progressTitle').textContent = `${s.queue.length} 个任务`;
  const canPause = dl > 0 || anyQueued;
  const canResume = anyPaused || (!s.running && anyQueued);
  $('btnPauseAll').style.display = canPause ? '' : 'none';
  $('btnResumeAll').style.display = canResume ? '' : 'none';
  renderProgress();
}
let queueTab = 'active';
function renderProgress() {
  // 未完成的永远排在前面，已完成的排到最后（各自保持原有相对顺序）
  const sorted = state.queue.map((it, i) => ({ it, i }))
    .sort((a, b) => ((a.it.status === 'done' ? 1 : 0) - (b.it.status === 'done' ? 1 : 0)) || (a.i - b.i))
    .map(x => x.it);
  const counts = { active: 0, done: 0, all: sorted.length };
  for (const it of state.queue) { if (it.status === 'done') counts.done++; else counts.active++; }
  document.querySelectorAll('.queue-tab').forEach(t => {
    t.classList.toggle('active', t.dataset.qtab === queueTab);
    const c = t.querySelector('.qtab-count');
    if (c) c.textContent = counts[t.dataset.qtab] ?? 0;
  });
  const filtered = queueTab === 'active' ? sorted.filter(it => it.status !== 'done')
    : queueTab === 'done' ? sorted.filter(it => it.status === 'done') : sorted;
  const rows = filtered.map(it => {
    const pct = it.status === 'done' ? 100 : (it.size > 0 ? Math.min(100, it.done / it.size * 100) : 0);
    const statusText = it.status === 'paused' ? '已暂停'
      : it.status === 'queued' ? (state.running ? '排队中' : '已暂停')
      : ({ done: '已完成', downloading: '下载中' }[it.status] || it.status);
    const icon = it.status === 'done' ? ICON_DONE : it.status === 'downloading' ? ICON_DOWNLOADING : ICON_QUEUED;
    const rowCls = it.status === 'downloading' ? 'row-active' : it.status === 'done' ? 'row-done' : 'row-queued';
    const pillCls = it.status === 'paused' ? 'queued' : it.status;
    const errHtml = it.error ? `<span class="err-text" title="${esc(it.error)}">${esc(it.error.slice(0, 40))}</span>` : '';
    let actionHtml = '<span class="noop">—</span>';
    if (it.status !== 'done') {
      const effPaused = it.status === 'paused' || (it.status === 'queued' && !state.running);
      const toggleBtn = effPaused
        ? `<button class="btn-xs primary" data-resume="${esc(it.key)}">开始</button>`
        : `<button class="btn-xs" data-pause="${esc(it.key)}">暂停</button>`;
      actionHtml = `<div class="search-actions">${toggleBtn}<button class="btn-cancel" data-cancel="${esc(it.key)}">取消</button></div>`;
    }
    return `<tr class="${rowCls}" data-key="${esc(it.key)}">
      <td><span class="pill ${pillCls}">${icon}<span>${statusText}</span></span>${errHtml}</td>
      <td class="cell-dir" title="${esc(it.path)}">${esc(it.path)}</td>
      <td class="cell-file" title="${esc(it.name)}">${esc(it.name)}</td>
      <td><div class="progress-cell"><div class="bar"><div class="bar-fill" style="width:${pct.toFixed(1)}%"></div></div><span class="pct">${Math.round(pct)}%</span></div></td>
      <td class="cell-size"><span class="size-done">${fmt(it.done)}</span><span class="size-total"> / ${it.size ? fmt(it.size) : '?'}</span></td>
      <td class="speed">${it.status === 'downloading' ? fmt(state.speed) + '/s' : ''}</td>
      <td class="cell-action">${actionHtml}</td>
    </tr>`;
  }).join('');
  const emptyText = queueTab === 'active' ? '暂无进行中的任务'
    : queueTab === 'done' ? '暂无已完成的任务' : '队列为空，去「浏览目录」勾选文件加入下载队列';
  $('progressRows').innerHTML = rows || `<tr class="empty-row"><td colspan="7">${emptyText}</td></tr>`;
  $('progressRows').querySelectorAll('[data-pause]').forEach(b => {
    b.onclick = () => window.api.pauseItem(b.dataset.pause);
  });
  $('progressRows').querySelectorAll('[data-resume]').forEach(b => {
    b.onclick = () => window.api.resumeItem(b.dataset.resume);
  });
$('progressRows').querySelectorAll('[data-cancel]').forEach(b => {
    b.onclick = () => {
      const key = b.dataset.cancel;
      const it = state.queue.find(x => x.key === key);
      const nm = it ? it.name : key;
      if (confirm(`确定要取消任务「${nm}」吗？\n已下载的临时文件会被删除，进度不会保留。`)) window.api.cancelItem(key);
    };
  });
}

function hideCtxMenu() {
  const m = $('ctxMenu');
  if (m) m.style.display = 'none';
}
function showCtxMenu(x, y, key) {
  const it = state && state.queue.find(q => q.key === key);
  if (!it) return;
  const menu = $('ctxMenu');
  let html = '';
  if (it.status === 'done') {
    html += '<div class="ctx-item danger" data-act="delete">删除</div>';
  } else {
    const effPaused = it.status === 'paused' || (it.status === 'queued' && !state.running);
    html += effPaused
      ? '<div class="ctx-item" data-act="resume">开始</div>'
      : '<div class="ctx-item" data-act="pause">暂停</div>';
    html += '<div class="ctx-item" data-act="cancel">取消</div>';
    html += '<div class="ctx-item" data-act="redownload">重新下载</div>';
  }
  menu.innerHTML = html;
  menu.style.display = 'block';
  const w = 150, h = menu.offsetHeight || 140;
  menu.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(y, window.innerHeight - h - 4)) + 'px';
  menu.querySelectorAll('[data-act]').forEach(el => {
    el.onclick = (ev) => { ev.stopPropagation(); doCtxAction(el.dataset.act, key); };
  });
}
async function doCtxAction(act, key) {
  const it = state && state.queue.find(q => q.key === key);
  const nm = it ? it.name : key;
  hideCtxMenu();
  if (act === 'pause') { window.api.pauseItem(key); return; }
  if (act === 'resume') { window.api.resumeItem(key); return; }
  if (act === 'cancel') {
    if (confirm(`确定要取消任务「${nm}」吗？\n已下载的临时文件会被删除，进度不会保留。`)) window.api.cancelItem(key);
    return;
  }
  if (act === 'redownload') {
    if (confirm(`确定要重新下载「${nm}」吗？\n已下载的部分会被删除，然后重新加入队列。`)) window.api.redownloadItem(key);
    return;
  }
  if (act === 'delete') {
    if (confirm(`确定要删除已完成任务「${nm}」吗？\n仅从队列移除记录，本地已下载的文件会保留。`)) window.api.deleteItem(key);
    return;
  }
}
$('progressRows').addEventListener('contextmenu', (e) => {
  const tr = e.target.closest('tr[data-key]');
  if (!tr) return;
  e.preventDefault();
  showCtxMenu(e.clientX, e.clientY, tr.dataset.key);
});
document.addEventListener('click', hideCtxMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideCtxMenu(); });
document.addEventListener('scroll', hideCtxMenu, true);
window.addEventListener('resize', hideCtxMenu);

function getMainEl() { return document.querySelector('main'); }
function updateBackBtn() {
  const b = $('btnBack');
  if (!b) return;
  b.disabled = browseHistory.length === 0;
  if (browseHistory.length) {
    const prev = browseHistory[browseHistory.length - 1];
    b.title = '返回上一个目录：' + (prev || '根目录') + '（Backspace / Alt+←）';
  } else b.title = '没有可返回的上一个目录';
}
function goBack() {
  if (!browseHistory.length) return;
  const m = getMainEl();
  if (m) browseScroll[currentPath] = m.scrollTop;
  const target = browseHistory.pop();
  updateBackBtn();
  loadDir(target, { fromHistory: true });
}
async function loadDir(p, opts = {}) {
  if (doubanBatchRunning) stopDoubanBatch();
  const mainEl = getMainEl();
  if (mainEl && currentPath !== undefined && currentPath !== null) browseScroll[currentPath] = mainEl.scrollTop;
  let pushedHistory = false;
  if (p !== currentPath) {
    if (!opts.fromHistory) {
      browseHistory.push(currentPath);
      if (browseHistory.length > 100) browseHistory.shift();
      pushedHistory = true;
    }
    updateBackBtn();
  }
  $('browseError').textContent = '';
  try {
    const r = await window.api.listDir(p);
    if (r.containerStatus) state.containerStatus = r.containerStatus;
    browseItems = r.items || [];
    currentPath = p;
    selected.clear();
    renderBreadcrumb();
    renderBrowse();
    const savedScroll = browseScroll[p];
    const restoreScroll = () => {
      if (currentPath !== p) return;
      const m = getMainEl();
      if (m) m.scrollTop = (typeof savedScroll === 'number') ? savedScroll : 0;
    };
    requestAnimationFrame(restoreScroll);
    setTimeout(restoreScroll, 60);
    const names = browseItems.filter(x => x.isDir).map(x => x.name);
    if (names.length) {
      window.api.doubanCacheGet(names).then(map => {
        if (currentPath !== p) return;
        let changed = false;
        for (const [nm, info] of Object.entries(map || {})) { if (info) { doubanInfo[nm] = info; changed = true; } }
        if (changed) { renderBrowse(); restoreScroll(); }
      }).catch(() => {});
    }
  } catch (e) {
    if (pushedHistory && browseHistory.length) { browseHistory.pop(); updateBackBtn(); }
    const raw = String((e && e.message) || e);
    if (/object not found/i.test(raw)) {
      $('browseError').textContent = '小雅返回：该目录不存在或已失效（object not found）。可能是小雅搜索索引过期或该网盘源不可用，换一个搜索结果试试。';
    } else {
      $('browseError').textContent = '读取目录失败：' + raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
    }
  }
}

function renderBreadcrumb() {
  const parts = currentPath.split('/').filter(Boolean);
  let html = '<a data-path="">根目录</a>';
  parts.forEach((name, i) => {
    html += '<span class="crumb-sep">/</span><a data-path="' + esc(parts.slice(0, i + 1).join('/')) + '">' + esc(name) + '</a>';
  });
  $('breadcrumb').innerHTML = html;
  $('breadcrumb').querySelectorAll('a').forEach(a => {
    a.onclick = () => loadDir(a.dataset.path);
  });
}
let doubanInfo = {};
function doubanCellHtml(it) {
  if (!it.isDir) return '';
  const info = doubanInfo[it.name];
  if (!info) return `<button class="btn-xs douban-btn" data-douban="${esc(it.name)}">豆瓣查询</button>`;
  if (info.notfound) return `<span class="douban-none">豆瓣未匹配到条目</span> <button class="btn-xs douban-btn" data-douban="${esc(it.name)}">重查</button>`;
  const parts = [];
  if (info.votes > 0 && info.rating > 0) {
    parts.push(`<span class="douban-rating">★ ${Number(info.rating).toFixed(1)}</span>`);
    parts.push(`<span class="douban-meta">${Number(info.votes).toLocaleString()}人评</span>`);
  } else {
    parts.push(`<span class="douban-meta">暂无评分</span>`);
  }
  if (info.year) parts.push(`<span class="douban-meta">${esc(String(info.year))}</span>`);
  if (info.genres && info.genres.length) parts.push(`<span class="douban-meta">${esc(info.genres.slice(0, 3).join('/'))}</span>`);
  const wrap = `<span class="douban-wrap" role="link" tabindex="0" data-douban-url="${esc(info.url)}" data-douban-name="${esc(it.name)}">${parts.join(' ')}</span>`;
  const needMore = !info.intro || (!info.episodes && !info.duration);
  const moreLabel = !info.intro ? '补全简介' : '补全信息';
  return wrap + (needMore ? ` <button class="btn-xs douban-btn" data-douban="${esc(it.name)}">${moreLabel}</button>` : '');
}
function buildDoubanTipHtml(name) {
  const info = doubanInfo[name];
  if (!info || info.notfound) return '';
  const rating = (info.votes > 0 && info.rating > 0)
    ? `★ ${Number(info.rating).toFixed(1)} · ${Number(info.votes).toLocaleString()}人评`
    : '暂无评分';
  const metaParts = [];
  if (info.year) metaParts.push(String(info.year));
  if (info.genres && info.genres.length) metaParts.push(info.genres.join('/'));
  if (info.episodes > 0) metaParts.push('共 ' + info.episodes + ' 集');
  if (info.duration) metaParts.push(info.episodes > 1 ? info.duration + '/集' : info.duration);
  const intro = info.intro ? esc(info.intro) : '暂无剧情简介（旧缓存记录，可点旁边「补全简介」重新抓取）';
  return `<div class="dt-title">${esc(info.title || name)}${info.year ? '（' + esc(String(info.year)) + '）' : ''}</div>`
    + `<div class="dt-meta">${rating}${metaParts.length ? ' <span class="dt-meta-sub">· ' + esc(metaParts.join(' · ')) + '</span>' : ''}</div>`
    + `<div class="dt-intro">${intro}</div>`
    + `<div class="dt-hint">点击信息可在浏览器打开豆瓣页面</div>`;
}
function positionDoubanTip(ev) {
  const tip = $('doubanTip');
  if (!tip || tip.style.display === 'none') return;
  const pad = 12, w = tip.offsetWidth, h = tip.offsetHeight;
  let x = ev.clientX + 16, y = ev.clientY + 16;
  if (x + w > window.innerWidth - pad) x = Math.max(pad, ev.clientX - w - 16);
  if (y + h > window.innerHeight - pad) y = Math.max(pad, ev.clientY - h - 16);
  tip.style.left = x + 'px';
  tip.style.top = y + 'px';
}
function showDoubanTip(el, ev) {
  const html = buildDoubanTipHtml(el.dataset.doubanName);
  if (!html) return;
  const tip = $('doubanTip');
  tip.innerHTML = html;
  tip.style.display = 'block';
  positionDoubanTip(ev);
}
function hideDoubanTip() {
  const tip = $('doubanTip');
  if (tip) tip.style.display = 'none';
}
function renderBrowse() {
  hideDoubanTip();
  const rows = browseItems.map(it => {
    const cls = it.isDir ? 'dirlink' : 'filelink';
    const icon = it.isDir ? ICON_FOLDER : '';
    return `<tr>
      <td class="ta-c"><input type="checkbox" class="chk" data-name="${esc(it.name)}" ${selected.has(it.name) ? 'checked' : ''}></td>
      <td><span class="${cls}" data-dir="${esc(it.path)}">${icon}<span>${esc(it.name)}</span></span></td>
      <td class="douban-cell">${doubanCellHtml(it)}</td>
      <td class="ta-r num">${it.isDir ? '-' : fmt(it.size)}</td>
    </tr>`;
  }).join('');
  $('browseRows').innerHTML = rows || '<tr class="empty-row"><td colspan="4">空目录</td></tr>';
  $('browseRows').querySelectorAll('input[type=checkbox]').forEach(cb => {
    cb.onchange = () => { cb.checked ? selected.add(cb.dataset.name) : selected.delete(cb.dataset.name); };
  });
  $('browseRows').querySelectorAll('[data-dir]').forEach(el => {
    el.onclick = () => loadDir(el.dataset.dir);
  });
  $('browseRows').querySelectorAll('[data-douban]').forEach(b => {
    b.onclick = async (e) => {
      e.stopPropagation();
      const nm = b.dataset.douban;
      b.disabled = true;
      b.textContent = '查询中…';
      try {
        const r = await window.api.doubanQuery(nm);
        if (r && r.ok) { doubanInfo[nm] = r.info; renderBrowse(); }
        else { b.disabled = false; b.textContent = '查询失败，重试'; b.title = (r && r.message) || ''; }
      } catch (err) {
        b.disabled = false; b.textContent = '查询失败，重试'; b.title = String((err && err.message) || err);
      }
    };
  });
  $('browseRows').querySelectorAll('[data-douban-url]').forEach(a => {
    a.onclick = (e) => { e.preventDefault(); e.stopPropagation(); hideDoubanTip(); window.api.openExternal(a.dataset.doubanUrl); };
    a.onmouseenter = (e) => showDoubanTip(a, e);
    a.onmousemove = (e) => positionDoubanTip(e);
    a.onmouseleave = hideDoubanTip;
  });
  $('chkAll').checked = false;
}

function fillSettings() {
  const s = state.settings;
  $('setThreads').value = s.threads;
  $('setAutoRestart').value = (s.autoRestartAfter === undefined ? 20 : s.autoRestartAfter);
  $('setDownloadDir').value = s.downloadDir;
  $('setBaseUrl').value = s.baseUrl;
  $('setUser').value = s.username;
  $('setPass').value = s.password;
  $('setContainer').value = s.container;
  $('setCloseAction').value = s.closeAction || 'tray';
}

function activateTab(name) {
  const prevTab = document.querySelector('.tab.active');
  if (prevTab && prevTab.dataset.tab === 'browse' && name !== 'browse') {
    const m = getMainEl(); if (m) browseScroll[currentPath] = m.scrollTop;
  }
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  $('tab-' + name).classList.add('active');
  if (name === 'settings') fillSettings();
  if (name === 'logs') loadLog();
  if (name === 'browse') setTimeout(() => { const m = getMainEl(); if (m) m.scrollTop = browseScroll[currentPath] || 0; }, 0);
}
document.querySelectorAll('.tab').forEach(btn => {
  btn.onclick = () => activateTab(btn.dataset.tab);
});

async function runSearch() {
  const kw = $('searchInput').value.trim();
  $('searchMsg').textContent = '';
  const len = [...kw].length;
  if (len < 2) { $('searchMsg').textContent = '搜索关键词至少需要 2 个字符'; return; }
  if (len > 40) { $('searchMsg').textContent = '搜索关键词最长 40 个字符'; return; }
  searchKeyword = kw;
  $('searchRows').innerHTML = '<tr class="empty-row"><td colspan="4">正在搜索…</td></tr>';
  $('btnSearch').disabled = true;
  try {
    const r = await window.api.searchXiaoya(kw, $('searchType').value);
    searchResults = r.items || [];
    searchPage = 1;
    $('searchMsg').textContent = r.message || '';
    $('searchCount').textContent = searchResults.length + ' 条结果';
    renderSearch();
  } catch (e) {
    searchResults = [];
    $('searchMsg').textContent = '搜索失败：' + (e.message || e);
    $('searchCount').textContent = '0 条结果';
    renderSearch();
  } finally {
    $('btnSearch').disabled = false;
  }
}
function renderSearch() {
  const total = searchResults.length;
  const size = searchPageSize;
  const pages = Math.max(1, Math.ceil(total / size));
  if (searchPage > pages) searchPage = pages;
  if (searchPage < 1) searchPage = 1;
  const start = (searchPage - 1) * size;
  const slice = searchResults.slice(start, start + size);
  const html = slice.map((it, i) => {
    const p = it.path || '';
    const parent = p.replace(/^\/+/, '').split('/').slice(0, -1).join('/');
    const name = it.name || p.split('/').pop() || p;
    return `<tr>
      <td class="ta-c search-idx">${start + i + 1}</td>
      <td class="search-name" title="${esc(name)}">${esc(name)}</td>
      <td class="search-path" title="${esc(p)}">${esc(p)}</td>
      <td><div class="search-actions"><button class="btn-xs" data-open-dir="${esc(parent)}">打开目录</button><button class="btn-xs primary" data-add-dir="${esc(parent)}" data-add-name="${esc(name)}">加入下载</button></div></td>
    </tr>`;
  }).join('');
  $('searchRows').innerHTML = html || '<tr class="empty-row"><td colspan="4">' + (searchKeyword ? '没有找到匹配的资源，换个关键词试试' : '输入关键词开始搜索') + '</td></tr>';
  $('pgInfo').textContent = '共 ' + total + ' 条';
  $('pgPage').textContent = searchPage + ' / ' + pages;
  $('pgFirst').disabled = $('pgPrev').disabled = searchPage <= 1;
  $('pgNext').disabled = $('pgLast').disabled = searchPage >= pages;
  $('searchRows').querySelectorAll('[data-open-dir]').forEach(b => {
    b.onclick = () => { loadDir(b.dataset.openDir); activateTab('browse'); };
  });
  $('searchRows').querySelectorAll('[data-add-dir]').forEach(b => {
    b.onclick = async () => {
      b.disabled = true;
      const old = b.textContent;
      b.textContent = '加入中…';
      try {
        const n = await window.api.enqueue(b.dataset.addDir, [b.dataset.addName]);
        b.textContent = n > 0 ? '已加入 ' + n + ' 项' : '已在队列中';
        setTimeout(() => { b.disabled = false; b.textContent = old; }, 1600);
      } catch (e) {
        b.disabled = false;
        b.textContent = old;
        alert('加入下载队列失败：' + (e.message || e));
      }
    };
  });
}

$('btnSearch').onclick = runSearch;
$('searchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearch(); });
$('pgSize').onchange = () => { searchPageSize = parseInt($('pgSize').value, 10) || 50; searchPage = 1; renderSearch(); };
$('pgFirst').onclick = () => { searchPage = 1; renderSearch(); };
$('pgPrev').onclick = () => { searchPage--; renderSearch(); };
$('pgNext').onclick = () => { searchPage++; renderSearch(); };
$('pgLast').onclick = () => { searchPage = Math.max(1, Math.ceil(searchResults.length / searchPageSize)); renderSearch(); };

let logLoading = false;
let lastLogText = null;
async function loadLog() {
  if (logLoading) return;
  logLoading = true;
  try {
    const text = await window.api.getLog(300);
    const view = $('logView');
    const lines = text ? text.split('\n') : [];
    const changed = text !== lastLogText;
    lastLogText = text;
    if (changed) {
      view.textContent = text || '暂无日志';
      $('logCount').textContent = lines.length + ' 行';
    }
    if ($('chkAutoScroll').checked) {
      const card = view.closest('.log-card');
      if (card) card.scrollTop = card.scrollHeight;
    }
  } catch (e) {
    $('logView').textContent = '读取日志失败：' + (e.message || e);
  } finally {
    logLoading = false;
  }
}
$('btnLogRefresh').onclick = loadLog;
$('btnLogClear').onclick = async () => {
  if (!confirm('确定清空日志吗？当前显示的记录会被清空，之后的新记录会从头开始写入。')) return;
  try {
    await window.api.clearLog();
    lastLogText = null;
    await loadLog();
  } catch (e) {
    alert('清空日志失败：' + (e.message || e));
  }
};
$('btnLogOpen').onclick = () => window.api.openLogFile();
setInterval(() => {
  if (document.querySelector('.tab.active') && document.querySelector('.tab.active').dataset.tab === 'logs') loadLog();
}, 2500);

$('btnStartContainer').onclick = async () => { await window.api.startContainer(); loadDir(currentPath); };
$('btnStopContainer').onclick = () => window.api.stopContainer();
$('btnRestartContainer').onclick = () => { window.api.restartContainer(); };
let doubanBatchRunning = false;
let doubanBatchCancel = false;
let doubanBatchTimer = null;
let doubanBatchWake = null;
let doubanBatchPath = '';
function setDoubanBatchBtn(running, cur, total, stopping) {
  const b = $('btnDoubanAll'), t = $('btnDoubanAllText');
  if (!b || !t) return;
  if (running) {
    b.className = 'btn btn-stop';
    t.textContent = stopping ? '正在停止…' : '停止查询';
    b.title = total ? `正在查询 ${cur}/${total}，点击「停止查询」可中止` : '点击停止';
    b.disabled = !!stopping;
  } else {
    b.className = 'btn btn-refresh';
    t.textContent = '豆瓣查询所有';
    b.title = '依次查询当前目录下所有尚未查询的目录（每次间隔 10 秒）';
    b.disabled = false;
  }
}
function doubanBatchSleep(ms) {
  return new Promise(res => {
    doubanBatchWake = res;
    doubanBatchTimer = setTimeout(() => { doubanBatchTimer = null; doubanBatchWake = null; res(); }, ms);
  });
}
function stopDoubanBatch() {
  if (!doubanBatchRunning) return;
  doubanBatchCancel = true;
  if (doubanBatchTimer) { clearTimeout(doubanBatchTimer); doubanBatchTimer = null; }
  if (doubanBatchWake) { const w = doubanBatchWake; doubanBatchWake = null; w(); }
  setDoubanBatchBtn(true, 0, 0, true);
}
async function toggleDoubanBatch() {
  if (doubanBatchRunning) { stopDoubanBatch(); return; }
  const pending = browseItems.filter(it => it.isDir).map(it => it.name).filter(nm => {
    const info = doubanInfo[nm];
    if (!info) return true;
    if (info.notfound) return false;
    return !info.intro || (!info.episodes && !info.duration); // 旧缓存缺简介/集数的也补一次
  });
  if (!pending.length) {
    alert('当前目录没有需要查询的目录：都已经查询过（或没有子目录）。');
    return;
  }
  doubanBatchRunning = true;
  doubanBatchCancel = false;
  doubanBatchPath = currentPath;
  for (let i = 0; i < pending.length; i++) {
    if (doubanBatchCancel || currentPath !== doubanBatchPath) break;
    setDoubanBatchBtn(true, i + 1, pending.length, false);
    try {
      const r = await window.api.doubanQuery(pending[i]);
      if (r && r.ok) { doubanInfo[pending[i]] = r.info; renderBrowse(); }
    } catch (_) {}
    if (doubanBatchCancel || currentPath !== doubanBatchPath) break;
    if (i < pending.length - 1) {
      await doubanBatchSleep(10000);
    }
  }
  doubanBatchRunning = false;
  doubanBatchCancel = false;
  doubanBatchTimer = null;
  doubanBatchWake = null;
  setDoubanBatchBtn(false);
  if (currentPath === doubanBatchPath) renderBrowse();
}
$('btnDoubanAll').onclick = toggleDoubanBatch;
$('btnOpenDir').onclick = () => window.api.openDownloadDir();
$('btnRefresh').onclick = () => loadDir(currentPath);
$('btnBack').onclick = () => goBack();
document.addEventListener('keydown', (e) => {
  const t = e.target;
  const tag = (t && t.tagName) ? t.tagName.toLowerCase() : '';
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || (t && t.isContentEditable)) return;
  if (!(e.key === 'Backspace' || (e.altKey && e.key === 'ArrowLeft'))) return;
  const activeTab = document.querySelector('.tab.active');
  if (!activeTab || activeTab.dataset.tab !== 'browse') return;
  e.preventDefault();
  goBack();
});
$('chkAll').onchange = () => {
  selected.clear();
  if ($('chkAll').checked) browseItems.forEach(it => selected.add(it.name));
  renderBrowse();
  $('chkAll').checked = browseItems.length > 0 && selected.size === browseItems.length;
};
$('btnAdd').onclick = async () => {
  if (!selected.size) return;
  const n = await window.api.enqueue(currentPath, Array.from(selected));
  selected.clear();
  loadDir(currentPath);
  alert('已将 ' + n + ' 个文件加入下载队列');
};
$('btnClearDone').onclick = () => window.api.clearDone();
$('btnPauseAll').onclick = () => window.api.pauseAll();
$('btnResumeAll').onclick = () => window.api.resumeAll();
$('btnChooseDir').onclick = async () => {
  const d = await window.api.chooseDir();
  if (d) $('setDownloadDir').value = d;
};
$('btnSaveSettings').onclick = async () => {
  await window.api.saveSettings({
    threads: parseInt($('setThreads').value, 10) || 4,
    autoRestartAfter: (() => { const v = parseInt($('setAutoRestart').value, 10); return Number.isFinite(v) ? Math.max(0, Math.min(999, v)) : 20; })(),
    downloadDir: $('setDownloadDir').value.trim(),
    baseUrl: $('setBaseUrl').value.trim(),
    username: $('setUser').value.trim(),
    password: $('setPass').value.trim(),
    container: $('setContainer').value.trim(),
    closeAction: $('setCloseAction').value,
  });
  alert('设置已保存');
};

async function doRefreshToken(kind) {
  const btnMap = { mytoken: 'btnAuthMytoken', opentoken: 'btnAuthOpentoken', quark: 'btnAuthQuark' };
  const btn = $(btnMap[kind] || 'btnAuthMytoken');
  const label = btn.querySelector('span');
  const old = label.textContent;
  const names = { mytoken: 'Refresh Token（mytoken.txt）', opentoken: 'Open Token（myopentoken.txt）', quark: '夸克 Cookie（quark_cookie.txt）' };
  const name = names[kind] || kind;
  if (!confirm(`将用扫码账号的新 token 覆盖当前 ${name} 并重启小雅。\n当前下载会暂停约 1 分钟，确定继续吗？`)) return;
  btn.disabled = true;
  label.textContent = '处理中…';
  try {
    const r = await window.api.refreshAliyunToken(kind);
    const box = $('authResult');
    if (r.ok) {
      const t = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const when = `${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`;
      box.textContent = `✓ ${r.message}（${when}）`;
      box.className = 'auth-result success';
    } else {
      box.textContent = '✗ 授权失败：' + r.message;
      box.className = 'auth-result failure';
    }
  } catch (e) {
    const box = $('authResult');
    box.textContent = '✗ 授权失败：' + (e.message || e);
    box.className = 'auth-result failure';
  } finally {
    btn.disabled = false;
    label.textContent = old;
  }
}
$('btnAuthMytoken').onclick = () => doRefreshToken('mytoken');
$('btnAuthOpentoken').onclick = () => doRefreshToken('opentoken');
$('btnAuthQuark').onclick = () => doRefreshToken('quark');
$('btnTokenAlertGo').onclick = () => {
  activateTab('settings');
  setTimeout(() => {
    const el = document.querySelector('.auth-section');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, 60);
};

window.api.onState(renderState);
(async () => {
  const s = await window.api.state();
  renderState(s);
  loadDir('');
})();

document.querySelectorAll('.queue-tab').forEach(t => {
  t.onclick = () => { queueTab = t.dataset.qtab; renderProgress(); };
});
