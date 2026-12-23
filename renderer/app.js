let state = null;
let currentPath = '';
let browseItems = [];
let selected = new Set();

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
  const cOk = s.containerStatus === 'running';
  $('containerBadge').textContent = '小雅：' + (cOk ? '运行中' : s.containerStatus === 'missing' ? '未找到容器' : '已停止');
  $('containerBadge').className = 'badge ' + (cOk ? 'ok' : 'off');
  $('btnStartContainer').disabled = cOk;
  $('btnStopContainer').disabled = !cOk;
  $('btnAdd').disabled = !cOk;
  const done = s.queue.filter(x => x.status === 'done').length;
  const dl = s.queue.filter(x => x.status === 'downloading').length;
  $('summary').textContent = `队列 ${s.queue.length} 项 · 已完成 ${done} · 下载中 ${dl}` + (dl > 0 ? ` · ${fmt(s.speed)}/s` : '');
  $('progressTitle').textContent = `${s.queue.length} 个任务`;
  renderProgress();
}
function renderProgress() {
  const rows = state.queue.map(it => {
    const pct = it.status === 'done' ? 100 : (it.size > 0 ? Math.min(100, it.done / it.size * 100) : 0);
    const statusText = { done: '已完成', downloading: '下载中', queued: '排队中' }[it.status] || it.status;
    const icon = { done: ICON_DONE, downloading: ICON_DOWNLOADING, queued: ICON_QUEUED }[it.status] || '';
    const rowCls = it.status === 'downloading' ? 'row-active' : it.status === 'done' ? 'row-done' : 'row-queued';
    const errHtml = it.error ? `<span class="err-text" title="${esc(it.error)}">${esc(it.error.slice(0, 40))}</span>` : '';
    return `<tr class="${rowCls}">
      <td><span class="pill ${it.status}">${icon}<span>${statusText}</span></span>${errHtml}</td>
      <td class="cell-dir" title="${esc(it.path)}">${esc(it.path)}</td>
      <td class="cell-file" title="${esc(it.name)}">${esc(it.name)}</td>
      <td><div class="progress-cell"><div class="bar"><div class="bar-fill" style="width:${pct.toFixed(1)}%"></div></div><span class="pct">${Math.round(pct)}%</span></div></td>
      <td class="cell-size"><span class="size-done">${fmt(it.done)}</span><span class="size-total"> / ${it.size ? fmt(it.size) : '?'}</span></td>
      <td class="speed">${it.status === 'downloading' ? fmt(state.speed) + '/s' : ''}</td>
      <td class="cell-action">${it.status === 'done' ? '<span class="noop">—</span>' : '<button class="btn-cancel" data-cancel="' + esc(it.key) + '">取消</button>'}</td>
    </tr>`;
  }).join('');
  $('progressRows').innerHTML = rows || '<tr class="empty-row"><td colspan="7">队列为空，去「浏览目录」勾选文件加入下载队列</td></tr>';
  $('progressRows').querySelectorAll('[data-cancel]').forEach(b => {
    b.onclick = () => window.api.cancelItem(b.dataset.cancel);
  });
}

async function loadDir(p) {
  currentPath = p;
  selected.clear();
  $('browseError').textContent = '';
  try {
    const r = await window.api.listDir(p);
    if (r.containerStatus) state.containerStatus = r.containerStatus;
    browseItems = r.items || [];
    renderBreadcrumb();
    renderBrowse();
  } catch (e) {
    $('browseError').textContent = '读取目录失败：' + e.message;
    browseItems = [];
    renderBrowse();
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
function renderBrowse() {
  const rows = browseItems.map(it => {
    const cls = it.isDir ? 'dirlink' : 'filelink';
    const icon = it.isDir ? ICON_FOLDER : '';
    return `<tr>
      <td class="ta-c"><input type="checkbox" class="chk" data-name="${esc(it.name)}" ${selected.has(it.name) ? 'checked' : ''}></td>
      <td><span class="${cls}" data-dir="${esc(it.path)}">${icon}<span>${esc(it.name)}</span></span></td>
      <td class="ta-r num">${it.isDir ? '-' : fmt(it.size)}</td>
    </tr>`;
  }).join('');
  $('browseRows').innerHTML = rows || '<tr class="empty-row"><td colspan="3">空目录</td></tr>';
  $('browseRows').querySelectorAll('input[type=checkbox]').forEach(cb => {
    cb.onchange = () => { cb.checked ? selected.add(cb.dataset.name) : selected.delete(cb.dataset.name); };
  });
  $('browseRows').querySelectorAll('[data-dir]').forEach(el => {
    el.onclick = () => loadDir(el.dataset.dir);
  });
  $('chkAll').checked = false;
}

function fillSettings() {
  const s = state.settings;
  $('setThreads').value = s.threads;
  $('setDownloadDir').value = s.downloadDir;
  $('setBaseUrl').value = s.baseUrl;
  $('setUser').value = s.username;
  $('setPass').value = s.password;
  $('setContainer').value = s.container;
  $('setCloseAction').value = s.closeAction || 'tray';
}

document.querySelectorAll('.tab').forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    $('tab-' + btn.dataset.tab).classList.add('active');
    if (btn.dataset.tab === 'settings') fillSettings();
    if (btn.dataset.tab === 'browse' && !browseItems.length) loadDir(currentPath);
  };
});

$('btnStartContainer').onclick = async () => { await window.api.startContainer(); loadDir(currentPath); };
$('btnStopContainer').onclick = () => window.api.stopContainer();
$('btnOpenDir').onclick = () => window.api.openDownloadDir();
$('btnRefresh').onclick = () => loadDir(currentPath);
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
$('btnChooseDir').onclick = async () => {
  const d = await window.api.chooseDir();
  if (d) $('setDownloadDir').value = d;
};
$('btnSaveSettings').onclick = async () => {
  await window.api.saveSettings({
    threads: parseInt($('setThreads').value, 10) || 4,
    downloadDir: $('setDownloadDir').value.trim(),
    baseUrl: $('setBaseUrl').value.trim(),
    username: $('setUser').value.trim(),
    password: $('setPass').value.trim(),
    container: $('setContainer').value.trim(),
    closeAction: $('setCloseAction').value,
  });
  alert('设置已保存');
};

window.api.onState(renderState);
(async () => {
  const s = await window.api.state();
  renderState(s);
  loadDir('');
})();
