const { app, BrowserWindow, ipcMain, dialog, safeStorage, nativeImage, shell, net } = require('electron');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const ZZAI = process.env.CANVAS_ZZAI_BASE || 'https://api.seedance.nz';
let win = null;
const dataDir = () => app.getPath('userData');
const dataFile = () => path.join(dataDir(), 'data.json');
const assetsDir = () => path.join(dataDir(), 'assets');

function loadData() {
  try { return JSON.parse(fs.readFileSync(dataFile(), 'utf8')); }
  catch { return null; }
}
function saveData(d) {
  fs.mkdirSync(dataDir(), { recursive: true });
  const tmp = dataFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(d));
  fs.renameSync(tmp, dataFile());
}
// Key 单独存，safeStorage 可用就加密
const keyFile = () => path.join(dataDir(), 'keys.json');
function loadKeys() { try { return JSON.parse(fs.readFileSync(keyFile(), 'utf8')); } catch { return {}; } }
function saveKeys(k) { fs.mkdirSync(dataDir(), { recursive: true }); fs.writeFileSync(keyFile(), JSON.stringify(k), { mode: 0o600 }); }
function enc(v) {
  if (!v) return '';
  if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(v).toString('base64');
  return 'plain:' + Buffer.from(v).toString('base64');
}
function dec(v) {
  if (!v) return '';
  try {
    if (v.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(v.slice(4), 'base64'));
    if (v.startsWith('plain:')) return Buffer.from(v.slice(6), 'base64').toString();
  } catch {}
  return '';
}
const getKey = () => dec(loadKeys().zzai || '');
// 下载自动编号：全局递增、持久保存（userData/download-counter.json），重启不重置、不重号
const counterFile = () => path.join(dataDir(), 'download-counter.json');
function loadCounter() { try { const n = JSON.parse(fs.readFileSync(counterFile(), 'utf8')).next; return Number.isInteger(n) && n > 0 ? n : 1; } catch { return 1; } }
function saveCounter(next) { fs.mkdirSync(dataDir(), { recursive: true }); const tmp = counterFile() + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ next })); fs.renameSync(tmp, counterFile()); }
const padNo = (n) => String(n).padStart(3, '0');

const doFetch = (url, opts) => ((net && net.fetch) ? net.fetch(url, opts) : fetch(url, opts));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function netErrText(e) {
  const code = e?.cause?.code || e?.code || '';
  return `连不上真真（网络/代理问题${code ? '，' + code : ''}）。检查网络或代理是否开着，稍后再试；任务没有提交成功，不会扣费。`;
}
async function zzaiFetch(p, opts = {}, timeoutMs = 90000, retries = 0, onRetry = null) {
  const key = getKey();
  if (!key) throw new Error('还没填 ZZAI API Key，去右上角「设置」里填。');
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) { if (onRetry) onRetry(attempt); await sleep(attempt === 1 ? 2000 : 5000); }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const body = opts.bodyFactory ? opts.bodyFactory() : opts.body;
      const r = await doFetch(ZZAI + p, {
        method: opts.method || 'GET', body,
        signal: ctrl.signal,
        headers: { Authorization: 'Bearer ' + key, 'User-Agent': 'canvas-desktop/' + currentVersion(), ...(opts.headers || {}) },
      });
      const text = await r.text();
      let j = null; try { j = JSON.parse(text); } catch {}
      if (!r.ok) {
        const msg = (j && (j.error?.message || j.message || j.detail || j.error)) || text.slice(0, 500);
        const err = new Error(`真真接口报错（HTTP ${r.status}）：${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
        err.noRetry = true; throw err;
      }
      return j;
    } catch (e) {
      if (e.noRetry) throw e;
      lastErr = e.name === 'AbortError'
        ? new Error(`连真真超时（${timeoutMs / 1000} 秒没响应），已重试 ${attempt} 次，稍后再试。`)
        : new Error(netErrText(e) + (attempt ? `（已重试 ${attempt} 次）` : ''));
    } finally { clearTimeout(t); }
  }
  throw lastErr;
}
async function downloadClip(url, onRetry = null) {
  let lastErr = null;
  for (let attempt = 0; attempt <= 2; attempt++) {
    if (attempt > 0) { if (onRetry) onRetry(attempt); await sleep(attempt === 1 ? 2000 : 5000); }
    try {
      const r = await doFetch(url);
      if (!r.ok) throw new Error('成片下载失败 HTTP ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) { lastErr = new Error('成片已生成但下载失败（网络问题），可点「重新查询」再下：' + e.message); }
  }
  throw lastErr;
}

async function uploadFile(absPath, label) {
  let buf = fs.readFileSync(absPath);
  let name = path.basename(absPath);
  let mime = mimeOf(name);
  if (mime.startsWith('image/')) {
    const img = nativeImage.createFromBuffer(buf);
    if (!img.isEmpty()) {
      const { width, height } = img.getSize();
      const scale = Math.min(1, 1920 / Math.max(width, height));
      const resized = scale < 1 ? img.resize({ width: Math.round(width * scale), height: Math.round(height * scale) }) : img;
      buf = resized.toJPEG(85);
      name = name.replace(/\.[^.]+$/, '') + '.jpg';
      mime = 'image/jpeg';
    }
  }
  const j = await zzaiFetch('/v1/files/upload', { method: 'POST', bodyFactory: () => { const f = new FormData(); f.append('file', new Blob([buf], { type: mime }), name); return f; } }, 120000, 2);
  if (!j || !j.url) throw new Error(`${label} 上传失败：ZZAI 没返回直链（${JSON.stringify(j).slice(0, 300)}）`);
  return j.url;
}
function mimeOf(name) {
  const e = path.extname(name).toLowerCase();
  return { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.mp4': 'video/mp4',
    '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo' }[e] || 'application/octet-stream';
}

function createWindow() {
  win = new BrowserWindow({
    width: 1600, height: 1000, backgroundColor: '#101010', title: '无限画布',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  if (process.env.CANVAS_SMOKE) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise(r => setTimeout(r, 2500));
      const img = await win.webContents.capturePage();
      fs.writeFileSync(process.env.CANVAS_SMOKE, img.toPNG());
      if (process.env.CANVAS_TEST_BALANCE) {
        const r = await win.webContents.executeJavaScript(`(async()=>{ await window.api.saveSettings({zzaiKey:'sk-test'}); try { return 'BAL_OK '+JSON.stringify(await window.api.balance()); } catch(e){ return 'BAL_ERR '+e.message; } })()`);
        console.log('TEST_RESULT:', r);
      }
      const txt = await win.webContents.executeJavaScript('document.body.innerText.slice(0,500)');
      console.log('SMOKE_TEXT:', txt.replace(/\n/g, ' | '));
      app.quit();
    });
  }
}
// ---- 画布内一键升级（JS 代码热更新，更新源 GitHub 公开仓库）----
// 检查 update.json -> 逐文件下载到 userData/versions/<版本>/ -> sha256 校验
// -> 写版本指针 app-version.json -> 重启后 bootstrap 加载新版代码。
// 校验/下载任一失败不写指针，当前版不受影响。设置里可「恢复上一版」。
// 更新源：GitHub raw 为主，jsDelivr 镜像兜底（国内直连 raw 慢/不通时自动切换）
const UPDATE_REPO = 'guojianxin772-commits/infinite-canvas-desktop';
// 清单从 main 拉（带 cache-bust）；文件按清单里的 commit 钉死下载，
// commit 地址不可变，杜绝 CDN 逐文件缓存滞后导致清单与文件版本错位。
const UPDATE_BASES = process.env.CANVAS_UPDATE_BASE
  ? process.env.CANVAS_UPDATE_BASE.split(',').map(u => u.trim().replace(/\/?$/, '/')).filter(Boolean)
  : [
      `https://raw.githubusercontent.com/${UPDATE_REPO}/main/`,
      `https://cdn.jsdelivr.net/gh/${UPDATE_REPO}@main/`,
    ];
let updateBase = UPDATE_BASES[0];
function fileBasesFor(m) {
  if (process.env.CANVAS_UPDATE_BASE) return UPDATE_BASES;
  const c = String(m.commit || '').trim();
  if (/^[0-9a-f]{40}$/i.test(c)) return [
    `https://raw.githubusercontent.com/${UPDATE_REPO}/${c}/`,
    `https://cdn.jsdelivr.net/gh/${UPDATE_REPO}@${c}/`,
  ];
  return UPDATE_BASES; // 旧清单无 commit：退回 main 分支地址
}
const pointerFile = () => path.join(dataDir(), 'app-version.json');
function readPointer() { try { return JSON.parse(fs.readFileSync(pointerFile(), 'utf8')); } catch { return {}; } }
function writePointer(p) {
  fs.mkdirSync(dataDir(), { recursive: true });
  const tmp = pointerFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(p, null, 2));
  fs.renameSync(tmp, pointerFile());
}
function currentVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version; }
  catch { return app.getVersion(); }
}
function cmpVer(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i]||0) !== (pb[i]||0)) return (pa[i]||0) - (pb[i]||0); }
  return 0;
}
function sendUpdate(status, extra = {}) {
  try { win?.webContents.send('update:status', { status, version: currentVersion(), ...extra }); } catch {}
}
async function fetchUpdate(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const doFetch = (net && net.fetch) ? net.fetch.bind(net) : fetch;
    return await doFetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'canvas-desktop/' + currentVersion() } });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('连更新源超时（20 秒没响应），检查网络后重试。');
    throw e;
  } finally { clearTimeout(t); }
}
async function fetchManifest() {
  let lastErr = null;
  for (const base of UPDATE_BASES) {
    try {
      const r = await fetchUpdate(base + 'update.json?t=' + Date.now());
      if (!r.ok) throw new Error('拉更新清单失败 HTTP ' + r.status);
      const m = await r.json();
      if (!m.version || !Array.isArray(m.files) || !m.files.length) throw new Error('更新清单格式不对（缺 version/files）');
      updateBase = base;
      return m;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('拉更新清单失败');
}
async function checkUpdate() {
  try {
    const m = await fetchManifest();
    if (cmpVer(m.version, currentVersion()) > 0)
      return { status: 'available', version: currentVersion(), newVersion: m.version, notes: m.notes || '' };
    return { status: 'latest', version: currentVersion() };
  } catch (e) {
    return { status: 'error', version: currentVersion(), message: String(e?.message || e) };
  }
}
const ALLOWED_FILE = /^(main\.js|preload\.js|package\.json|renderer\/[\w.\-]+)$/;
async function downloadUpdate() {
  const m = await fetchManifest();
  if (cmpVer(m.version, currentVersion()) <= 0) return { status: 'latest', version: currentVersion() };
  const destDir = path.join(dataDir(), 'versions', m.version);
  const tmpDir = destDir + '.tmp-' + Date.now();
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    for (let i = 0; i < m.files.length; i++) {
      const f = m.files[i];
      if (!ALLOWED_FILE.test(f.path) || f.path.includes('..'))
        throw new Error(`更新清单里有不允许的文件路径：${f.path}`);
      sendUpdate('downloading', { newVersion: m.version, percent: Math.round(i / m.files.length * 100), file: f.path });
      // 逐源尝试：某源下载失败或 sha256 不对（如 CDN 缓存滞后）自动换下一源重试，
      // 全部源都失败才放弃升级。
      let buf = null, lastErr = null;
      for (const base of fileBasesFor(m)) {
        try {
          const r = await fetchUpdate(base + f.path.split('/').map(encodeURIComponent).join('/') + '?t=' + Date.now());
          if (!r.ok) throw new Error(`下载 ${f.path} 失败 HTTP ${r.status}`);
          const b = Buffer.from(await r.arrayBuffer());
          const sha = crypto.createHash('sha256').update(b).digest('hex');
          if (sha !== String(f.sha256).toLowerCase())
            throw new Error(`${f.path} 校验不通过（sha256 对不上）`);
          buf = b; break;
        } catch (e) { lastErr = e; }
      }
      if (!buf) throw new Error(`${lastErr?.message || ('下载 ' + f.path + ' 失败')}，已放弃升级，当前版不受影响。`);
      const dest = path.join(tmpDir, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8'));
    if (pkg.version !== m.version) throw new Error(`package.json 版本 ${pkg.version} 与清单 ${m.version} 对不上，已放弃升级。`);
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.renameSync(tmpDir, destDir);
    writePointer({ current: m.version, previous: currentVersion(), at: new Date().toISOString() });
    sendUpdate('downloaded', { newVersion: m.version });
    return { status: 'downloaded', version: currentVersion(), newVersion: m.version, notes: m.notes || '' };
  } catch (e) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    sendUpdate('error', { message: String(e?.message || e) });
    return { status: 'error', version: currentVersion(), message: String(e?.message || e) };
  }
}
ipcMain.handle('update:info', () => {
  const p = readPointer();
  return {
    version: currentVersion(),
    bundledVersion: (global.__canvasBoot && global.__canvasBoot.bundledVersion) || app.getVersion(),
    previous: p.previous || null,
    canRollback: !!(p.current || p.previous),
    bootError: p.bootError || null, bootErrorVersion: p.bootErrorVersion || null,
  };
});
ipcMain.handle('update:check', () => checkUpdate());
ipcMain.handle('update:download', () => downloadUpdate());
ipcMain.handle('update:install', () => { app.relaunch(); app.exit(0); return true; });
ipcMain.handle('update:rollback', () => {
  const p = readPointer();
  if (!p.current && !p.previous) return { status: 'error', message: '没有可恢复的上一版（当前就是安装包版）。' };
  writePointer({ current: p.previous || null, previous: currentVersion(), at: new Date().toISOString() });
  app.relaunch(); app.exit(0);
  return { status: 'ok' };
});

app.whenReady().then(() => {
  fs.mkdirSync(assetsDir(), { recursive: true }); createWindow();
  if (!process.env.CANVAS_NO_AUTO_UPDATE) setTimeout(async () => {
    const r = await checkUpdate();
    if (r.status === 'available') sendUpdate('available', { newVersion: r.newVersion, notes: r.notes });
  }, 4000);
});
app.on('window-all-closed', () => app.quit());

ipcMain.handle('data:load', () => loadData());
ipcMain.handle('data:save', (_e, d) => { saveData(d); return true; });
ipcMain.handle('settings:get', () => { const k = loadKeys(); return { zzaiKeySet: !!k.zzai, autodlTokenSet: !!k.autodl }; });
ipcMain.handle('settings:save', (_e, s) => {
  const k = loadKeys();
  if (s.zzaiKey) k.zzai = enc(s.zzaiKey.trim());
  if (s.zzaiKey === null) delete k.zzai;
  if (s.autodlToken) k.autodl = enc(s.autodlToken.trim());
  saveKeys(k);
  return { zzaiKeySet: !!k.zzai, autodlTokenSet: !!k.autodl };
});
ipcMain.handle('zzai:balance', async () => {
  const j = await zzaiFetch('/api/usage/wallet/', {}, 30000, 2);
  const d = j.data || j;
  return { amount: d.amount, currency: d.display_type || 'CNY', username: d.username || '' };
});
ipcMain.handle('asset:import', (_e, { srcPath, projectId, nodeId }) => {
  const dir = path.join(assetsDir(), projectId);
  fs.mkdirSync(dir, { recursive: true });
  const name = nodeId + '-' + path.basename(srcPath).replace(/[^\w.\-一-龥]/g, '_');
  const dest = path.join(dir, name);
  fs.copyFileSync(srcPath, dest);
  return { rel: path.join(projectId, name), abs: dest, fileName: path.basename(srcPath) };
});
ipcMain.handle('asset:abs', (_e, rel) => path.join(assetsDir(), rel));
ipcMain.handle('asset:saveAs', async (_e, { rel, title }) => {
  const src = path.join(assetsDir(), rel);
  const ext = path.extname(src) || '.mp4';
  const no = loadCounter();
  const r = await dialog.showSaveDialog(win, { defaultPath: `${title || '成片'}-${padNo(no)}${ext}` });
  if (r.canceled || !r.filePath) return { canceled: true }; // 取消不消耗编号
  let dest = r.filePath, used = no;
  // 同名不覆盖：目标已存在就顺延编号改名，直到不重名
  while (fs.existsSync(dest)) {
    used++;
    const d = path.dirname(r.filePath), b = path.basename(r.filePath, path.extname(r.filePath));
    dest = path.join(d, `${b.replace(/-\d{3,}$/, '')}-${padNo(used)}${path.extname(r.filePath)}`);
  }
  fs.copyFileSync(src, dest);
  saveCounter(used + 1);
  return { path: dest, no: used };
});
ipcMain.handle('download:counter', () => ({ next: loadCounter() }));
ipcMain.handle('download:resetCounter', () => { saveCounter(1); return { next: 1 }; });
// 删除历史版本文件：只允许删 assets 目录内的文件，防路径穿越
ipcMain.handle('asset:delete', (_e, rel) => {
  const root = path.resolve(assetsDir());
  const target = path.resolve(root, String(rel || ''));
  if (!target.startsWith(root + path.sep)) throw new Error('不允许删除素材目录外的文件');
  try { fs.unlinkSync(target); return { deleted: true }; }
  catch (e) { if (e.code === 'ENOENT') return { deleted: false }; throw e; }
});
ipcMain.handle('shell:openExternal', (_e, url) => shell.openExternal(url));

// 生成：上传参考素材 -> 提交文戏/通用版 -> 轮询 -> 下载回填
ipcMain.handle('zzai:generate', async (e, job) => {
  const send = (msg) => { try { e.sender.send('gen:progress', { nodeId: job.nodeId, msg }); } catch {} };
  const imageUrls = [];
  for (let i = 0; i < job.images.length; i++) {
    send(`上传图${i + 1}…`);
    imageUrls.push(await uploadFile(path.join(assetsDir(), job.images[i]), `图${i + 1}`));
  }
  const audioUrls = [];
  for (let i = 0; i < job.audios.length; i++) {
    send(`上传 Audio${i + 1}…`);
    audioUrls.push(await uploadFile(path.join(assetsDir(), job.audios[i]), `Audio${i + 1}`));
  }
  send('提交任务…');
  const body = {
    model: job.model === 'max' ? 'minimax-h3-comfyui-max' : 'minimax-h3-comfyui-wenxi',
    prompt: job.prompt,
    seconds: String(job.seconds),
    metadata: { resolution: job.resolution, ratio: job.ratio },
  };
  if (imageUrls.length) body.images = imageUrls;
  if (audioUrls.length) body.metadata.audio_urls = audioUrls;
  const sub = await zzaiFetch('/v1/video/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': job.idempotencyKey },
    body: JSON.stringify(body),
  }, 90000, 1, () => send('网络抖动，正在重试提交（带幂等键，不会重复扣费）…'));
  const taskId = sub.id || sub.data?.id || sub.task_id || sub.data?.task_id;
  if (!taskId) throw new Error('提交后没拿到任务号：' + JSON.stringify(sub).slice(0, 300));
  send(`已提交，任务号 ${taskId}，生成中…`);
  const startedAt = Date.now();
  const deadline = startedAt + 15 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 5000));
    const q = await zzaiFetch('/v1/video/generations/' + encodeURIComponent(taskId), {}, 60000, 2);
    const d = q.data || q;
    const status = String(d.status || '').toUpperCase();
    if (status === 'SUCCESS' || status === 'COMPLETED' || status === 'SUCCEEDED') {
      const url = d.result_url || d.metadata?.url || d.url;
      if (!url) throw new Error('任务完成但没返回成片直链：' + JSON.stringify(d).slice(0, 300));
      send('下载成片…');
      const buf = await downloadClip(url, () => send('下载抖动，正在重试…'));
      const dir = path.join(assetsDir(), job.projectId);
      fs.mkdirSync(dir, { recursive: true });
      const name = job.nodeId + '-output-' + Date.now() + '.mp4';
      fs.writeFileSync(path.join(dir, name), buf);
      const usage = d.usage || q.usage || null;
      return { taskId, rel: path.join(job.projectId, name), usage };
    }
    if (status === 'FAILED' || status === 'FAILURE' || status === 'ERROR') {
      const msg = d.error?.message || d.fail_reason || d.message || JSON.stringify(d).slice(0, 500);
      throw new Error('ZZAI 生成失败：' + msg);
    }
    const el = Math.floor((Date.now() - startedAt) / 1000);
    send(`生成中… 已用 ${Math.floor(el / 60)}分${String(el % 60).padStart(2, '0')}秒`);
  }
  const err = new Error('生成超过 15 分钟未完成（任务号 ' + taskId + '），可点「重新查询」再查一次。'); err.taskId = taskId; throw err;
});

// 重新查询超时任务：查一次状态，成功则下载回填
ipcMain.handle('zzai:requery', async (_e, job) => {
  const q = await zzaiFetch('/v1/video/generations/' + encodeURIComponent(job.taskId), {}, 60000, 2);
  const d = q.data || q;
  const status = String(d.status || '').toUpperCase();
  if (status === 'SUCCESS' || status === 'COMPLETED' || status === 'SUCCEEDED') {
    const url = d.result_url || d.metadata?.url || d.url;
    if (!url) throw new Error('任务完成但没返回成片直链');
    const buf = await downloadClip(url);
    const dir = path.join(assetsDir(), job.projectId);
    fs.mkdirSync(dir, { recursive: true });
    const name = job.nodeId + '-output-' + Date.now() + '.mp4';
    fs.writeFileSync(path.join(dir, name), buf);
    return { done: true, taskId: job.taskId, rel: path.join(job.projectId, name), usage: d.usage || q.usage || null };
  }
  if (status === 'FAILED' || status === 'FAILURE' || status === 'ERROR') {
    throw new Error('ZZAI 生成失败：' + (d.error?.message || d.fail_reason || d.message || status));
  }
  return { done: false, status: d.status || 'IN_PROGRESS' };
});
