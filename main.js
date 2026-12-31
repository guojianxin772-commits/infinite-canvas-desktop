const { app, BrowserWindow, ipcMain, dialog, safeStorage, nativeImage, shell, net } = require('electron');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const { pathToFileURL } = require('url');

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
// 下载自动编号：按故事（画布）独立计数，存 userData/download-counter.json {byProject:{画布id:下一个编号}}
// 旧版全局计数 {next} 迁移为当前画布计数，不丢号；新故事从 001 开始，互不串号
const counterFile = () => path.join(dataDir(), 'download-counter.json');
function loadCounters() {
  try {
    const j = JSON.parse(fs.readFileSync(counterFile(), 'utf8'));
    const byProject = {};
    if (j.byProject && typeof j.byProject === 'object') for (const [k, v] of Object.entries(j.byProject)) if (Number.isInteger(v) && v > 0) byProject[k] = v;
    const legacy = Number.isInteger(j.next) && j.next > 0 ? j.next : null;
    return { byProject, legacy };
  } catch { return { byProject: {}, legacy: null }; }
}
function saveCounters(byProject) { fs.mkdirSync(dataDir(), { recursive: true }); const tmp = counterFile() + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ byProject })); fs.renameSync(tmp, counterFile()); }
// 旧全局计数还没迁移时，第一次带当前画布id来就落到该画布头上
function migrateLegacy(activeId) {
  const { byProject, legacy } = loadCounters();
  if (legacy !== null && activeId && !(activeId in byProject)) { byProject[activeId] = legacy; saveCounters(byProject); }
  return byProject;
}
const counterNext = (byProject, id) => (id && byProject[id]) || 1;
const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_').trim();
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
  for (let attempt = 0; attempt <= 5; attempt++) {
    if (attempt > 0) { if (onRetry) onRetry(attempt); await sleep(Math.min(30000, 2000 * attempt * attempt)); }
    try {
      const r = await doFetch(url);
      if (!r.ok) throw new Error('成片下载失败 HTTP ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) { lastErr = new Error('成片已生成但下载失败（网络问题），可点「重新查询」再下：' + e.message); }
  }
  throw lastErr;
}

// 真真成功响应直链字段不止一种：文戏实测在 content.video_url（2026-12-19 G02
// 任务成功却因只读 result_url/metadata.url/url 报「没返回直链」、节点空占位）。
// 全部候选字段统一提取，生成/重查/云端去字幕共用，防字段再变漏读。
function extractVideoUrl(d, q) {
  const cands = [d, q, d?.data, q?.data];
  for (const o of cands) {
    if (!o || typeof o !== 'object') continue;
    const u = o.result_url || o.content?.video_url || o.metadata?.url || o.url ||
      o.result?.video_url || o.result?.url || o.output?.video_url || o.output?.url ||
      o.video_url || o.data?.content?.video_url;
    if (u && typeof u === 'string') return u;
  }
  return null;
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
      if (process.env.CANVAS_TEST_AUTODL) {
        // 桩测试：假 Token 报错透传 -> 关机状态 -> 开机 -> 机器生成回填 -> 关机
        const dir = path.join(assetsDir(), 'testproj');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'f01.png'), Buffer.from([137, 80, 78, 71]));
        fs.writeFileSync(path.join(dir, 'board.png'), Buffer.from([137, 80, 78, 71]));
        fs.writeFileSync(path.join(dir, 'voice.mp3'), Buffer.from([73, 68, 51]));
        const r = await win.webContents.executeJavaScript(`(async()=>{
          const out = [];
          await window.api.saveSettings({autodlToken:'bad-token', instanceId:'pro-79019c264c72'});
          try { await window.api.autodlStatus(); out.push('BADTOKEN_NOERR'); }
          catch(e){ out.push('BADTOKEN_ERR:'+e.message); }
          await window.api.saveSettings({autodlToken:'good-token', manualComfyUrl:'${process.env.CANVAS_TEST_COMFY||''}'});
          let s = await window.api.autodlStatus(); out.push('STATUS1:'+s.status);
          try { await window.api.autodlGenerate({nodeId:'n1',projectId:'testproj',prompt:'x',seconds:12,ratio:'16:9',images:[],audios:[]}); out.push('GEN_OFF_NOERR'); }
          catch(e){ out.push('GEN_OFF_ERR:'+e.message); }
          let p = await window.api.autodlPowerOn(); out.push('POWERON:'+p.status);
          s = await window.api.autodlStatus(); out.push('STATUS2:'+s.status+'/ready='+s.comfyReady+'/gpu='+s.gpu+'/elapsed>0='+(s.elapsedSec>0)+'/cost='+s.costYuan);
          const g = await window.api.autodlGenerate({nodeId:'n1',projectId:'testproj',prompt:'<Picture 1> test (S1) says hi',seconds:12,ratio:'16:9',upscale:'1440p',images:['testproj/f01.png','testproj/board.png'],audios:['testproj/voice.mp3']});
          out.push('GEN_OK:'+g.taskId+'/'+g.rel+'/usage='+JSON.stringify(g.usage));
          out.push('UPSCALE:'+JSON.stringify(g.upscale||null)+'/err='+(g.upscaleError||''));
          const g2 = await window.api.autodlGenerate({nodeId:'n2',projectId:'testproj',prompt:'<Picture 1> test (S1) says hi',seconds:12,ratio:'16:9',upscale:'1080p',images:['testproj/f01.png'],audios:['testproj/voice.mp3']});
          out.push('UPSCALE_FAIL_KEEP:'+g2.rel+'/up='+(g2.upscale?'yes':'no')+'/err='+(g2.upscaleError||''));
          await refreshMachine();
          const off = await window.api.autodlPowerOff({}); out.push('POWEROFF:'+(off.needsConfirm?'needsConfirm':off.status));
          s = await window.api.autodlStatus(); out.push('STATUS3:'+s.status);
          out.push('TOPBAR:'+document.querySelector('#machineText').textContent);
          return out.join('\\n');
        })()`);
        console.log('TEST_AUTODL:\\n' + r);
        const img2 = await win.webContents.capturePage();
        fs.writeFileSync(process.env.CANVAS_SMOKE.replace(/\.png$/, '-autodl.png'), img2.toPNG());
      }
      if (process.env.CANVAS_TEST_SCRIPT) {
        const script = fs.readFileSync(process.env.CANVAS_TEST_SCRIPT, 'utf8');
        const r = await win.webContents.executeJavaScript(script);
        console.log('TEST_SCRIPT_RESULT:\n' + r);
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
ipcMain.handle('settings:get', () => { const k = loadKeys(); const a = loadAutodlCfg(); return { zzaiKeySet: !!k.zzai, autodlTokenSet: !!k.autodl, instanceId: a.instanceId, manualComfyUrl: a.manualComfyUrl }; });
ipcMain.handle('settings:save', (_e, s) => {
  const k = loadKeys();
  if (s.zzaiKey) k.zzai = enc(s.zzaiKey.trim());
  if (s.zzaiKey === null) delete k.zzai;
  // Token 清洗：去掉空格/引号（粘贴常带），只存加密版，永不回显
  if (s.autodlToken) k.autodl = enc(s.autodlToken.replace(/[\s"']/g, ''));
  if (s.autodlToken === null) delete k.autodl;
  saveKeys(k);
  const a = loadAutodlCfg();
  if (typeof s.instanceId === 'string' && s.instanceId.trim()) a.instanceId = s.instanceId.trim();
  if (typeof s.manualComfyUrl === 'string') a.manualComfyUrl = s.manualComfyUrl.trim().replace(/\/$/, '');
  saveAutodlCfg(a);
  return { zzaiKeySet: !!k.zzai, autodlTokenSet: !!k.autodl, instanceId: a.instanceId, manualComfyUrl: a.manualComfyUrl };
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

// 音乐包拖入自动处理：zip / 文件夹 / 一批文件 -> 解出音频+清单进素材库（只上音乐+环境）。
// zip 用 zlib 手写解析（打包版不带第三方依赖），防 zip-slip、限大小，只收音频与清单文本。
ipcMain.handle('soundpack:import', (_e, { srcPaths, projectId }) => {
  const zlib = require('zlib');
  const AUDIO_RE = /\.(mp3|wav|m4a|aac|ogg|flac)$/i;
  const MANIFEST_RE = /(清单|manifest|sound|声音|配音|音效|sfx|music|audio).*(\.json|\.md|\.txt)$|(\.json)$/i;
  const stamp = 'soundpack-' + Date.now().toString(36);
  const destDir = path.join(assetsDir(), projectId || '_misc', stamp);
  fs.mkdirSync(destDir, { recursive: true });
  const files = []; let manifestText = '', manifestName = '', totalBytes = 0;
  const usedNames = new Set();
  const saveBuf = (buf, packPath) => {
    totalBytes += buf.length;
    if (totalBytes > 600 * 1024 * 1024) throw new Error('音乐包太大（超过600MB），分开拖');
    let base = path.basename(packPath).replace(/[^\w.\-一-龥]/g, '_');
    let name = base, i = 2;
    while (usedNames.has(name.toLowerCase())) { const ext = path.extname(base); name = base.slice(0, -ext.length || undefined) + '-' + (i++) + ext; }
    usedNames.add(name.toLowerCase());
    fs.writeFileSync(path.join(destDir, name), buf);
    files.push({ rel: path.join(projectId || '_misc', stamp, name), name: path.basename(packPath), packPath: String(packPath).replace(/\\/g, '/') });
  };
  const consider = (buf, packPath) => {
    const p = String(packPath).replace(/\\/g, '/');
    if (p.includes('__MACOSX/') || path.basename(p).startsWith('.')) return;
    if (AUDIO_RE.test(p)) saveBuf(buf, p);
    else if (MANIFEST_RE.test(p) && buf.length < 2 * 1024 * 1024) {
      const text = buf.toString('utf8');
      // 优先含 sfx/music/音效 关键词的清单
      if (!manifestText || /sfx|music|音效|配乐|环境/.test(text) && !/sfx|music|音效|配乐|环境/.test(manifestText)) {
        manifestText = text; manifestName = p;
      }
    }
  };
  const readZip = (zipPath) => {
    const buf = fs.readFileSync(zipPath);
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('这个 zip 读不了（找不到目录），重新打包再拖');
    const count = buf.readUInt16LE(eocd + 10);
    let off = buf.readUInt32LE(eocd + 16);
    for (let n = 0; n < count && off + 46 <= buf.length; n++) {
      if (buf.readUInt32LE(off) !== 0x02014b50) break;
      const method = buf.readUInt16LE(off + 10);
      const compSize = buf.readUInt32LE(off + 20);
      const nameLen = buf.readUInt16LE(off + 28);
      const extraLen = buf.readUInt16LE(off + 30);
      const commentLen = buf.readUInt16LE(off + 32);
      const localOff = buf.readUInt32LE(off + 42);
      const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
      off += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith('/') || name.includes('..')) continue;
      if (!AUDIO_RE.test(name) && !MANIFEST_RE.test(name)) continue;
      if (buf.readUInt32LE(localOff) !== 0x04034b50) continue;
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const comp = buf.subarray(dataStart, dataStart + compSize);
      let data;
      if (method === 0) data = Buffer.from(comp);
      else if (method === 8) data = zlib.inflateRawSync(comp, { maxOutputLength: 250 * 1024 * 1024 });
      else continue;
      consider(data, name);
    }
  };
  const walk = (p, relBase) => {
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      for (const ent of fs.readdirSync(p)) walk(path.join(p, ent), relBase ? relBase + '/' + ent : ent);
    } else if (/\.zip$/i.test(p)) readZip(p);
    else consider(fs.readFileSync(p), relBase || path.basename(p));
  };
  for (const p of srcPaths || []) {
    if (!p || !fs.existsSync(p)) continue;
    walk(p, '');
  }
  return { files, manifestText, manifestName };
});

ipcMain.handle('asset:abs', (_e, rel) => path.join(assetsDir(), rel));
ipcMain.handle('asset:saveAs', async (_e, { rel, title, projectId, projectName }) => {
  const src = path.join(assetsDir(), rel);
  const ext = path.extname(src) || '.mp4';
  const byProject = migrateLegacy(projectId);
  const no = counterNext(byProject, projectId);
  const story = safeName(projectName);
  const base = `${story ? story + '-' : ''}${safeName(title) || '成片'}`;
  const r = await dialog.showSaveDialog(win, { defaultPath: `${base}-${padNo(no)}${ext}` });
  if (r.canceled || !r.filePath) return { canceled: true }; // 取消不消耗编号
  let dest = r.filePath, used = no;
  // 同名不覆盖：目标已存在就顺延编号改名，直到不重名
  while (fs.existsSync(dest)) {
    used++;
    const d = path.dirname(r.filePath), b = path.basename(r.filePath, path.extname(r.filePath));
    dest = path.join(d, `${b.replace(/-\d{3,}$/, '')}-${padNo(used)}${path.extname(r.filePath)}`);
  }
  fs.copyFileSync(src, dest);
  if (projectId) { byProject[projectId] = used + 1; saveCounters(byProject); }
  return { path: dest, no: used };
});
// 设置里按故事列表：传入全部画布与当前画布，返回每个故事下一次编号
ipcMain.handle('download:counter', (_e, a) => {
  const projects = (a && a.projects) || [];
  const byProject = migrateLegacy(a && a.activeId);
  return { list: projects.map(p => ({ id: p.id, name: p.name, next: counterNext(byProject, p.id) })) };
});
ipcMain.handle('download:resetCounter', (_e, a) => {
  const byProject = migrateLegacy(a && a.projectId);
  if (a && a.projectId) { byProject[a.projectId] = 1; saveCounters(byProject); }
  return { next: 1 };
});
// 删除历史版本文件：只允许删 assets 目录内的文件，防路径穿越
ipcMain.handle('asset:delete', (_e, rel) => {
  const root = path.resolve(assetsDir());
  const target = path.resolve(root, String(rel || ''));
  if (!target.startsWith(root + path.sep)) throw new Error('不允许删除素材目录外的文件');
  try { fs.unlinkSync(target); return { deleted: true }; }
  catch (e) { if (e.code === 'ENOENT') return { deleted: false }; throw e; }
});
// 批量下载当前画布全部视频（v1.32.0，SEV指定目录）：G段成片+非G码视频节点+
// 分离/超清等衍生视频节点，每节点只下当前版（rel镜像当前版），历史版不下。
// 本地素材复制、远程URL流式下载；临时名写完改名，不留半成品；单条失败不中断整批。
const batchDlPrefsFile = () => path.join(dataDir(), 'batch-download.json');
function loadBatchDlPrefs() {
  try { const j = JSON.parse(fs.readFileSync(batchDlPrefsFile(), 'utf8')); return { dir: j.dir || '', conflict: ['overwrite', 'skip', 'suffix'].includes(j.conflict) ? j.conflict : 'skip' }; }
  catch { return { dir: '', conflict: 'skip' }; }
}
function saveBatchDlPrefs(p) { fs.mkdirSync(dataDir(), { recursive: true }); const t = batchDlPrefsFile() + '.tmp'; fs.writeFileSync(t, JSON.stringify(p)); fs.renameSync(t, batchDlPrefsFile()); }
ipcMain.handle('batchdl:prefs', () => loadBatchDlPrefs());
ipcMain.handle('batchdl:pickDir', async () => {
  const cur = loadBatchDlPrefs();
  const r = await dialog.showOpenDialog(win, { title: '选批量下载目录', properties: ['openDirectory', 'createDirectory'], defaultPath: cur.dir || undefined });
  if (r.canceled || !r.filePaths[0]) return { canceled: true, dir: cur.dir };
  cur.dir = r.filePaths[0]; saveBatchDlPrefs(cur);
  return { canceled: false, dir: cur.dir };
});
ipcMain.handle('batchdl:existing', (_e, { dir, names }) => (names || []).filter(n => { try { return fs.existsSync(path.join(dir, n)); } catch { return false; } }));
ipcMain.handle('batchdl:openDir', (_e, dir) => shell.openPath(String(dir || '')));
let batchDlCancel = false, batchDlAbort = null;
ipcMain.handle('batchdl:cancel', () => { batchDlCancel = true; if (batchDlAbort) batchDlAbort.abort(); return true; });
ipcMain.handle('batchdl:run', async (e, { dir, conflict, items }) => {
  const prefs = loadBatchDlPrefs();
  prefs.dir = dir; if (['overwrite', 'skip', 'suffix'].includes(conflict)) prefs.conflict = conflict;
  saveBatchDlPrefs(prefs);
  fs.mkdirSync(dir, { recursive: true });
  batchDlCancel = false;
  const send = (m) => { try { e.sender.send('batchdl:progress', m); } catch {} };
  const done = [], failed = [], skipped = [];
  const stamp = () => { const d = new Date(), p = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (batchDlCancel) { skipped.push({ name: it.name, title: it.title, reason: '已取消' }); continue; }
    send({ i: i + 1, total: items.length, title: it.title, name: it.name, phase: 'start' });
    let destName = it.name;
    const dest0 = path.join(dir, destName);
    if (fs.existsSync(dest0)) {
      if (conflict === 'skip') { skipped.push({ name: it.name, title: it.title, reason: '目录已有同名，跳过' }); send({ i: i + 1, total: items.length, title: it.title, name: it.name, phase: 'skip' }); continue; }
      if (conflict === 'suffix') {
        const ext = path.extname(destName), base = destName.slice(0, destName.length - ext.length);
        destName = `${base}-${stamp()}${ext}`;
        let k = 2; while (fs.existsSync(path.join(dir, destName))) destName = `${base}-${stamp()}-${k++}${ext}`;
      }
    }
    const dest = path.join(dir, destName);
    const tmp = dest + '.part-' + Math.random().toString(36).slice(2, 8);
    try {
      if (it.url) {
        batchDlAbort = new AbortController();
        const r = await doFetch(it.url, { signal: batchDlAbort.signal });
        if (!r.ok) throw new Error('远程下载 HTTP ' + r.status);
        const ws = fs.createWriteStream(tmp);
        let got = 0; const total = Number(r.headers.get('content-length')) || 0;
        try {
          for await (const chunk of r.body) {
            if (batchDlCancel) throw new Error('已取消');
            got += chunk.length;
            if (!ws.write(Buffer.from(chunk))) await new Promise(res => ws.once('drain', res));
            send({ i: i + 1, total: items.length, title: it.title, name: it.name, phase: 'downloading', got, bytes: total });
          }
        } finally { ws.end(); await new Promise(res => ws.on('close', res)); }
        batchDlAbort = null;
      } else {
        const src = path.join(assetsDir(), it.rel || '');
        if (!it.rel || !fs.existsSync(src)) throw new Error('本地成片文件不在了（' + (it.rel || '无文件') + '）');
        fs.copyFileSync(src, tmp);
      }
      if (batchDlCancel) throw new Error('已取消');
      fs.renameSync(tmp, dest);
      done.push({ name: destName, title: it.title, path: dest });
      send({ i: i + 1, total: items.length, title: it.title, name: destName, phase: 'done' });
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      if (batchDlCancel || err.message === '已取消' || err.name === 'AbortError') skipped.push({ name: it.name, title: it.title, reason: '已取消' });
      else failed.push({ name: it.name, title: it.title, reason: err.message, item: it });
      send({ i: i + 1, total: items.length, title: it.title, name: it.name, phase: 'fail', reason: err.message });
    }
  }
  return { dir, total: items.length, done, failed, skipped, canceled: batchDlCancel };
});
// 成本账本导出 CSV（带 BOM，Excel 打开中文不乱码）
ipcMain.handle('ledger:export', async (_e, { csv, name }) => {
  const r = await dialog.showSaveDialog(win, { defaultPath: name || '成本账本.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] });
  if (r.canceled || !r.filePath) return { canceled: true };
  fs.writeFileSync(r.filePath, '\ufeff' + String(csv || ''), 'utf8');
  return { path: r.filePath };
});
ipcMain.handle('shell:openExternal', (_e, url) => shell.openExternal(url));
// 通用文本导出（音乐点清单等）
ipcMain.handle('text:export', async (_e, { text, name }) => {
  const ext = path.extname(name || '') || '.md';
  const r = await dialog.showSaveDialog(win, { defaultPath: name || '导出.md', filters: [{ name: ext.slice(1).toUpperCase(), extensions: [ext.slice(1)] }] });
  if (r.canceled || !r.filePath) return { canceled: true };
  fs.writeFileSync(r.filePath, String(text || ''), 'utf8');
  return { path: r.filePath };
});
// 成片审片 + 尾帧串镜（v1.19.0）：本机 ffmpeg/ffprobe 抽帧查时长/音轨/静音，
// whisper CLI 可用才转录（不可用明说待人工，不假报）。画布不内置 ffmpeg，
// 没装明说装法。抽帧存 assets/_review/，尾帧存 assets/<projectId>/。
function runCmd(cmd, args, timeoutMs = 120000) {
  const { spawn } = require('child_process');
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => { try { p.kill(); } catch {} reject(new Error(cmd + ' 超时')); }, timeoutMs);
    p.stdout.on('data', d => { out += d; if (out.length > 200000) out = out.slice(-200000); });
    p.stderr.on('data', d => { err += d; if (err.length > 200000) err = err.slice(-200000); });
    p.on('error', (e) => {
      clearTimeout(timer);
      if (e.code === 'ENOENT') reject(new Error(`本机没检测到 ${cmd}，审片/截尾帧/本地去字幕用不了。装法：Windows 打开 PowerShell 执行 winget install ffmpeg，装完重启画布。`));
      else reject(e);
    });
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}
function assetInside(rel) {
  const root = path.resolve(assetsDir());
  const t = path.resolve(root, String(rel || ''));
  if (!t.startsWith(root + path.sep)) throw new Error('素材路径不合法：' + rel);
  if (!fs.existsSync(t)) throw new Error('素材文件不存在：' + rel);
  return t;
}
async function probeVideo(abs) {
  const r = await runCmd('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', abs], 60000);
  if (r.code !== 0) throw new Error('ffprobe 读不了这个视频：' + r.err.split('\n').filter(Boolean).slice(-2).join(' | '));
  const j = JSON.parse(r.out || '{}');
  const v = (j.streams || []).find(s => s.codec_type === 'video') || {};
  return {
    duration: j.format && j.format.duration ? +j.format.duration : null,
    width: v.width || null, height: v.height || null,
    hasAudio: (j.streams || []).some(s => s.codec_type === 'audio'),
  };
}
async function silenceRatioOf(abs, duration) {
  if (!duration) return null;
  const r = await runCmd('ffmpeg', ['-i', abs, '-af', 'silencedetect=noise=-40dB:d=0.5', '-f', 'null', '-'], 180000);
  const text = r.err || '';
  let total = 0, start = null;
  for (const line of text.split('\n')) {
    const ms = /silence_start:\s*([\d.]+)/.exec(line);
    const me = /silence_end:\s*([\d.]+)/.exec(line);
    if (ms) start = +ms[1];
    if (me && start != null) { total += Math.max(0, +me[1] - start); start = null; }
  }
  if (start != null) total += Math.max(0, duration - start);
  return Math.min(1, total / duration);
}
async function whisperTranscript(abs) {
  // 只在本机已有 whisper CLI 时转录；不自动下载模型之外的东西，失败明说待人工。
  for (const cmd of ['whisper', 'whisper-cli']) {
    let help;
    try { help = await runCmd(cmd, ['--help'], 15000); }
    catch (e) { if (/没检测到/.test(e.message)) continue; throw e; }
    if (!help || (help.code !== 0 && !/usage/i.test(help.out + help.err))) continue;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-whisper-'));
    try {
      const wav = path.join(tmpDir, 'audio.wav');
      const ex = await runCmd('ffmpeg', ['-y', '-i', abs, '-vn', '-ac', '1', '-ar', '16000', wav], 120000);
      if (ex.code !== 0) return { transcript: null, whisperNote: '抽音频失败，台词/串声待人工听' };
      const args = cmd === 'whisper'
        ? [wav, '--model', 'tiny', '--language', 'zh', '--output_format', 'txt', '--output_dir', tmpDir, '--fp16', 'False']
        : ['-f', wav, '-l', 'zh', '-otxt', '-of', path.join(tmpDir, 'audio')];
      const r = await runCmd(cmd, args, 300000);
      const txtFile = fs.readdirSync(tmpDir).find(f => f.endsWith('.txt'));
      if (r.code === 0 && txtFile) {
        const text = fs.readFileSync(path.join(tmpDir, txtFile), 'utf8').trim();
        if (text) return { transcript: text, whisperNote: '' };
      }
      return { transcript: null, whisperNote: `whisper 转录没出结果（退出码 ${r.code}），台词/串声待人工听` };
    } finally { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
  }
  return { transcript: null, whisperNote: '本机无 whisper CLI，未转录：台词/串声待人工听（已抽帧）' };
}
ipcMain.handle('review:analyze', async (_e, { rel, nodeId, title }) => {
  const abs = assetInside(rel);
  const probe = await probeVideo(abs);
  const dir = path.join(assetsDir(), '_review');
  fs.mkdirSync(dir, { recursive: true });
  const base = safeName(title || nodeId || 'seg').replace(/\s+/g, '_') || 'seg';
  const frames = [];
  const dur = probe.duration || 0;
  for (let i = 0; i < 6; i++) {
    const at = dur > 0 ? Math.min(dur - 0.05, dur * (i + 0.5) / 6) : i;
    const name = `${base}-${i + 1}.jpg`;
    const out = path.join(dir, name);
    const r = await runCmd('ffmpeg', ['-y', '-ss', String(Math.max(0, at)), '-i', abs, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', out], 60000);
    if (r.code === 0 && fs.existsSync(out)) frames.push(path.join('_review', name));
  }
  const silenceRatio = probe.hasAudio ? await silenceRatioOf(abs, dur) : null;
  const wh = probe.hasAudio ? await whisperTranscript(abs)
    : { transcript: null, whisperNote: '无音轨，未转录' };
  return { ...probe, silenceRatio, frames, transcript: wh.transcript, whisperNote: wh.whisperNote };
});
ipcMain.handle('review:tailFrame', async (_e, { rel, projectId, title }) => {
  const abs = assetInside(rel);
  const probe = await probeVideo(abs);
  const dir = path.join(assetsDir(), projectId || '_misc');
  fs.mkdirSync(dir, { recursive: true });
  const name = `tail-${safeName(title || 'seg').replace(/\s+/g, '_')}-${Date.now()}.png`;
  const out = path.join(dir, name);
  const at = probe.duration ? Math.max(0, probe.duration - 0.2) : 0;
  const r = await runCmd('ffmpeg', ['-y', '-ss', String(at), '-i', abs, '-frames:v', '1', out], 60000);
  if (r.code !== 0 || !fs.existsSync(out))
    throw new Error('ffmpeg 截尾帧失败：' + r.err.split('\n').filter(Boolean).slice(-2).join(' | '));
  return { rel: path.join(projectId || '_misc', name), fileName: name, duration: probe.duration };
});
// 本地去字幕（v1.21.0）：不连 AutoDL，本机 ffmpeg 三种模式。
// 裁切底部 / delogo 模糊涂抹（非 AI 重绘，大字幕可能留痕）/ 黑条遮盖。
// 输出新文件进 assets/<projectId>/，原片不动，渲染层存为历史新版。
function subtitleFilter(mode, probe, opts = {}) {
  const W = probe.width, H = probe.height;
  if (!W || !H) throw new Error('读不到视频宽高，无法去字幕');
  const clamp01 = (v, d) => Math.min(1, Math.max(0, v == null || isNaN(+v) ? d : +v));
  if (mode === 'crop') {
    const ratio = Math.min(0.5, Math.max(0.02, clamp01(opts.cropRatio, 0.14)));
    const h = Math.max(2, Math.floor(H * (1 - ratio) / 2) * 2);
    const w = Math.floor(W / 2) * 2;
    return opts.scaleBack ? { vf: `crop=${w}:${h}:0:0,scale=${w}:${Math.floor(H/2)*2}:flags=lanczos`, outW: w, outH: Math.floor(H/2)*2 } : { vf: `crop=${w}:${h}:0:0`, outW: w, outH: h };
  }
  let x = clamp01(opts.x, 0.05), y = clamp01(opts.y, 0.80);
  let w = clamp01(opts.w, 0.90), h = clamp01(opts.h, 0.16);
  if (x + w > 1) w = 1 - x;
  if (y + h > 1) h = 1 - y;
  let px = Math.round(x * W), py = Math.round(y * H);
  let pw = Math.max(8, Math.round(w * W)), ph = Math.max(8, Math.round(h * H));
  if (mode === 'delogo') {
    // delogo 靠区域边缘像素插值，区域贴边会报错/无效，四边各留至少 2px
    px = Math.min(Math.max(2, px), W - 10); py = Math.min(Math.max(2, py), H - 10);
    pw = Math.min(pw, W - px - 2); ph = Math.min(ph, H - py - 2);
    if (pw < 8 || ph < 8) throw new Error('涂抹区域太小或太贴边，把区域往画面里收一点');
    return { vf: `delogo=x=${px}:y=${py}:w=${pw}:h=${ph}`, outW: W, outH: H };
  }
  if (mode === 'blackbar') {
    pw = Math.min(pw, W - px); ph = Math.min(ph, H - py);
    return { vf: `drawbox=x=${px}:y=${py}:w=${pw}:h=${ph}:color=black:t=fill`, outW: W, outH: H };
  }
  throw new Error('未知去字幕模式：' + mode);
}
ipcMain.handle('subtitle:preview', async (_e, { rel, title }) => {
  const abs = assetInside(rel);
  const probe = await probeVideo(abs);
  const dir = path.join(assetsDir(), '_subtitle');
  fs.mkdirSync(dir, { recursive: true });
  const name = `${safeName(title || 'seg').replace(/\s+/g, '_') || 'seg'}-${Date.now()}.jpg`;
  const out = path.join(dir, name);
  const at = probe.duration ? Math.min(probe.duration - 0.05, probe.duration / 2) : 0;
  const r = await runCmd('ffmpeg', ['-y', '-ss', String(Math.max(0, at)), '-i', abs, '-frames:v', '1', '-vf', 'scale=960:-2', '-q:v', '4', out], 60000);
  if (r.code !== 0 || !fs.existsSync(out))
    throw new Error('ffmpeg 抽预览帧失败：' + r.err.split('\n').filter(Boolean).slice(-2).join(' | '));
  return { ...probe, frameRel: path.join('_subtitle', name) };
});
ipcMain.handle('subtitle:remove', async (_e, { rel, projectId, title, mode, cropRatio, x, y, w, h, scaleBack }) => {
  const abs = assetInside(rel);
  const probe = await probeVideo(abs);
  const f = subtitleFilter(mode, probe, { cropRatio, x, y, w, h, scaleBack });
  const dir = path.join(assetsDir(), projectId || '_misc');
  fs.mkdirSync(dir, { recursive: true });
  const name = `nosub-${safeName(title || 'seg').replace(/\s+/g, '_')}-${mode}-${Date.now()}.mp4`;
  const out = path.join(dir, name);
  const args = ['-y', '-i', abs, '-vf', f.vf, '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p'];
  if (probe.hasAudio) args.push('-c:a', 'aac', '-b:a', '192k'); else args.push('-an');
  args.push('-movflags', '+faststart', out);
  const r = await runCmd('ffmpeg', args, 1800000);
  if (r.code !== 0 || !fs.existsSync(out)) {
    try { fs.unlinkSync(out); } catch {}
    throw new Error('本地去字幕失败：' + r.err.split('\n').filter(Boolean).slice(-3).join(' | '));
  }
  const outProbe = await probeVideo(out);
  return { rel: path.join(projectId || '_misc', name), fileName: name, mode, ...outProbe };
});

// 云端去字幕（真真 ZZAI，v1.21.0）：SEV 电脑跑不动本地 AI 时用。
// volc-subtitle-erase 火山字幕擦除（standard/high_precision，按源秒计费）；
// ltx-subtitle-watermark-remove LTX-2.3 去字幕水印（5–20 秒，¥0.05/秒）。
// 上传原片 -> 预估（不收费）-> 提交 -> 轮询 -> 下载存新版。失败透传原文。
ipcMain.handle('subtitle:cloud', async (e, { rel, projectId, title, nodeId, cloudModel }) => {
  const abs = assetInside(rel);
  const send = (msg) => { try { e.sender.send('gen:progress', { nodeId, msg }); } catch {} };
  let probe = null;
  try { probe = await probeVideo(abs); } catch { probe = null; } // 无 ffprobe 也能走云端
  if (cloudModel === 'ltx' && probe && probe.duration && (probe.duration < 5 || probe.duration > 20))
    throw new Error(`LTX 去字幕只收 5–20 秒视频，本段 ${probe.duration.toFixed(1)} 秒。换火山字幕擦除，或先裁段。`);
  send('上传原片到真真…');
  const videoUrl = await uploadFile(abs, '原片');
  const body = cloudModel === 'ltx'
    ? { model: 'ltx-subtitle-watermark-remove', metadata: { video_url: videoUrl } }
    : { model: 'volc-subtitle-erase', metadata: { video_url: videoUrl, mode: cloudModel === 'volc-high' ? 'high_precision' : 'standard' } };
  let estimate = null;
  try {
    const est = await zzaiFetch('/v1/video/generations/estimate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, 60000, 0);
    if (est && est.estimate_available && est.amount != null) estimate = { amount: est.amount, currency: est.currency || 'CNY' };
  } catch { /* 预估失败不拦提交，实扣以 usage 为准 */ }
  send('提交云端去字幕' + (estimate ? `（预估 ¥${estimate.amount}）` : '') + '…');
  const sub = await zzaiFetch('/v1/video/generations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, 90000, 0);
  const taskId = sub.id || sub.data?.id || sub.task_id || sub.data?.task_id;
  if (!taskId) throw new Error('提交后没拿到任务号：' + JSON.stringify(sub).slice(0, 300));
  const startedAt = Date.now();
  while (Date.now() - startedAt < 20 * 60 * 1000) {
    await new Promise(r => setTimeout(r, 5000));
    const q = await zzaiFetch('/v1/video/generations/' + encodeURIComponent(taskId), {}, 60000, 2);
    const d = q.data || q;
    const status = String(d.status || '').toUpperCase();
    if (['SUCCESS', 'COMPLETED', 'SUCCEEDED'].includes(status)) {
      const url = extractVideoUrl(d, q);
      if (!url) throw new Error('云端去字幕完成但没返回成片直链：' + JSON.stringify(d).slice(0, 300));
      send('下载去字幕成片…');
      const buf = await downloadClip(url, () => send('下载抖动，正在重试…'));
      const dir = path.join(assetsDir(), projectId || '_misc');
      fs.mkdirSync(dir, { recursive: true });
      const name = `nosub-${safeName(title || 'seg').replace(/\s+/g, '_')}-cloud-${Date.now()}.mp4`;
      fs.writeFileSync(path.join(dir, name), buf);
      return { rel: path.join(projectId || '_misc', name), fileName: name, taskId, usage: d.usage || q.usage || null, estimate };
    }
    if (['FAILED', 'FAILURE', 'ERROR'].includes(status)) {
      const msg = d.error?.message || d.fail_reason || d.message || JSON.stringify(d).slice(0, 500);
      throw new Error('云端去字幕失败：' + msg);
    }
    const el = Math.floor((Date.now() - startedAt) / 1000);
    send(`云端去字幕中… 已用 ${Math.floor(el / 60)}分${String(el % 60).padStart(2, '0')}秒`);
  }
  throw new Error('云端去字幕超过 20 分钟未完成（任务号 ' + taskId + '），费用以真真后台为准。');
});

// 人声/背景分离（本地免费版，v1.29.0，SEV 2026-12-21 明令不接真真、
// 自己做免费的）：MDX-Net Kim_Vocal_2 ONNX 在本机 CPU 推理，
// 不连任何付费 API、不上传音频。首次使用下载模型+运行时到
// userData/sep-cache（约 82MB，sha256 校验，多镜像），之后离线可用。
// 运行时：onnxruntime 原生 win-x64（binding.node + dll 单文件下载，
// 直接调 binding API，不带 JS 包装层）；原生加载失败自动下 wasm 版兜底。
// 推理在 worker_threads 子线程跑（DSP 在 renderer/sep-core.js），
// 界面不堵，可取消。模型预测人声，背景 = 原混音 - 人声*1.009。
const SEP_CACHE = () => path.join(dataDir(), 'sep-cache', 'v1');
const SEP_MODEL_FILE = {
  name: 'Kim_Vocal_2.onnx', size: 66759214,
  sha256: 'ce74ef3b6a6024ce44211a07be9cf8bc6d87728cc852a68ab34eb8e58cde9c8b',
  label: '分离模型 Kim_Vocal_2',
  urls: [
    'https://hf-mirror.com/aaatmy/uvr-mdx-net-onnx/resolve/main/Kim_Vocal_2.onnx',
    'https://huggingface.co/aaatmy/uvr-mdx-net-onnx/resolve/main/Kim_Vocal_2.onnx',
    'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/Kim_Vocal_2.onnx',
    'https://huggingface.co/uddompang/kamvox-voice-separator/resolve/main/kim-vocal-2.onnx',
  ],
};
const SEP_NATIVE_FILES = [
  { name: 'onnxruntime_binding.node', size: 232504, label: '本地运行时绑定',
    sha256: '258f566365f1ccf035ddfe802cd66d7bf54ea59853095849d781e6cfaea34348',
    urls: [
      'https://registry.npmmirror.com/onnxruntime-node/1.20.1/files/bin/napi-v3/win32/x64/onnxruntime_binding.node',
      'https://unpkg.com/onnxruntime-node@1.20.1/bin/napi-v3/win32/x64/onnxruntime_binding.node',
    ] },
  { name: 'onnxruntime.dll', size: 14671872, label: '本地运行时 onnxruntime.dll',
    sha256: 'd6df558b8501e2de6e4aa1532df0dbe2250b5e0b19c7fbeaea328ffd6df883fe',
    urls: [
      'https://registry.npmmirror.com/onnxruntime-node/1.20.1/files/bin/napi-v3/win32/x64/onnxruntime.dll',
      'https://unpkg.com/onnxruntime-node@1.20.1/bin/napi-v3/win32/x64/onnxruntime.dll',
    ] },
];
const SEP_WASM_FILES = [
  { name: 'ort.wasm.min.js', size: 49026, label: 'wasm 运行时脚本',
    sha256: 'e66568724f8848e57cc2a56e4bea3a5b86ce3ff81b2da11eac8ed7ab02b27bd4',
    urls: [
      'https://registry.npmmirror.com/onnxruntime-web/1.20.1/files/dist/ort.wasm.min.js',
      'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.wasm.min.js',
      'https://unpkg.com/onnxruntime-web@1.20.1/dist/ort.wasm.min.js',
    ] },
  { name: 'ort-wasm-simd-threaded.mjs', size: 24618, label: 'wasm 运行时加载器',
    sha256: '745eb7c0ce6f18a6aa521971b2877babc7ffb27eecb58ab3bc6e5ef4692672e8',
    urls: [
      'https://registry.npmmirror.com/onnxruntime-web/1.20.1/files/dist/ort-wasm-simd-threaded.mjs',
      'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort-wasm-simd-threaded.mjs',
      'https://unpkg.com/onnxruntime-web@1.20.1/dist/ort-wasm-simd-threaded.mjs',
    ] },
  { name: 'ort-wasm-simd-threaded.wasm', size: 11246032, label: 'wasm 运行时',
    sha256: '207d02be4591c156b0a98f024f3d58005b5b04c92274d759fb390338c63559ea',
    urls: [
      'https://registry.npmmirror.com/onnxruntime-web/1.20.1/files/dist/ort-wasm-simd-threaded.wasm',
      'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort-wasm-simd-threaded.wasm',
      'https://unpkg.com/onnxruntime-web@1.20.1/dist/ort-wasm-simd-threaded.wasm',
    ] },
];
const sepJobs = new Map(); // nodeId -> {cancelled, worker}
// 分离诊断日志（v1.29.2）：原生失败原因以前被 wasm 报错盖住、
// SEV 真机只看到 protocol 'c'。现在每次尝试都落日志到缓存目录，
// 最终报错同时报原生+wasm 两边原因。
function sepLog(msg) {
  try {
    fs.mkdirSync(SEP_CACHE(), { recursive: true });
    fs.appendFileSync(path.join(SEP_CACHE(), 'sep.log'),
      `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}
function sepDiag() {
  const parts = [`platform=${process.platform} arch=${process.arch}`,
    `electron=${process.versions.electron || '-'} node=${process.versions.node}`,
    `cache=${SEP_CACHE()}`];
  for (const f of [...SEP_NATIVE_FILES, ...SEP_WASM_FILES, SEP_MODEL_FILE]) {
    try { parts.push(`${f.name}=${fs.statSync(path.join(SEP_CACHE(), f.name)).size}B`); }
    catch { parts.push(`${f.name}=缺失`); }
  }
  return parts.join(' ');
}
function sepFileOk(f) {
  try {
    const p = path.join(SEP_CACHE(), f.name);
    if (fs.statSync(p).size !== f.size) return false;
    const sha = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    return sha === f.sha256;
  } catch { return false; }
}
function sepNativeSupported() { return process.platform === 'win32' && process.arch === 'x64'; }
function sepNeededFiles(withWasm) {
  const files = [SEP_MODEL_FILE];
  if (sepNativeSupported()) files.push(...SEP_NATIVE_FILES);
  if (withWasm || !sepNativeSupported()) files.push(...SEP_WASM_FILES);
  return files;
}
async function sepDownloadOne(f, send, job) {
  const dest = path.join(SEP_CACHE(), f.name);
  if (sepFileOk(f)) return;
  fs.mkdirSync(SEP_CACHE(), { recursive: true });
  let lastErr = null;
  for (let ui = 0; ui < f.urls.length; ui++) {
    const url = f.urls[ui];
    if (job && job.cancelled) throw new Error('已取消');
    const tmp = dest + '.part';
    try {
      send(`首次使用下载${f.label}（${(f.size / 1048576).toFixed(1)}MB）…`);
      const ctrl = new AbortController();
      // 交替用 Chromium 网络栈（走系统代理）与 Node fetch，一条路不通换另一条
      const fetchImpl = ui % 2 === 0 ? doFetch : fetch;
      const r = await Promise.race([
        fetchImpl(url, { signal: ctrl.signal, headers: { 'User-Agent': 'canvas-desktop/' + currentVersion() } }),
        sleep(30000).then(() => { ctrl.abort(); throw new Error('连接超时 30 秒'); }),
      ]);
      if (!r.ok || !r.body) throw new Error('HTTP ' + r.status);
      const hash = crypto.createHash('sha256');
      const ws = fs.createWriteStream(tmp);
      let got = 0, lastSend = 0;
      const reader = r.body.getReader();
      for (;;) {
        if (job && job.cancelled) { ctrl.abort(); ws.destroy(); throw new Error('已取消'); }
        // 停滞超时：25 秒没收到数据就断开换镜像，不无限挂住
        const { done, value } = await Promise.race([
          reader.read(),
          sleep(25000).then(() => { ctrl.abort(); throw new Error('下载停滞 25 秒没数据'); }),
        ]);
        if (done) break;
        got += value.length;
        hash.update(value);
        if (!ws.write(Buffer.from(value))) await new Promise(res => ws.once('drain', res));
        if (Date.now() - lastSend > 600) {
          lastSend = Date.now();
          send(`下载${f.label} ${(got / 1048576).toFixed(1)}/${(f.size / 1048576).toFixed(1)}MB（${Math.min(100, Math.round(got / f.size * 100))}%）…`);
        }
      }
      await new Promise((res, rej) => { ws.end(res); ws.on('error', rej); });
      if (got !== f.size) throw new Error(`大小不对（${got} ≠ ${f.size}）`);
      if (hash.digest('hex') !== f.sha256) throw new Error('sha256 校验不通过');
      fs.renameSync(tmp, dest);
      return;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      if (job && job.cancelled) throw e;
      lastErr = e;
      send(`${f.label}这个源没下成（${e.message}），换镜像重试…`);
    }
  }
  throw new Error(`下载${f.label}失败（所有镜像都试了）：${lastErr ? lastErr.message : ''}。检查网络后重点一次人声分离重试，已下好的文件不会重下。`);
}
async function sepEnsureAssets(send, job, withWasm) {
  for (const f of sepNeededFiles(withWasm)) await sepDownloadOne(f, send, job);
}
// worker 代码（eval 注入，require sep-core 与缓存里的运行时）
const SEP_WORKER_SRC = `
const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const path = require('path');
const Sep = require(workerData.corePath);
(async () => {
  try {
    const wav = Sep.parseWav(fs.readFileSync(workerData.wavPath));
    if (wav.sampleRate !== 44100) throw new Error('采样率不是 44.1k：' + wav.sampleRate);
    let runModel, engine;
    if (workerData.mode === 'native') {
      const binding = require(path.join(workerData.cacheDir, 'onnxruntime_binding.node'));
      const sess = new binding.InferenceSession();
      // 模型按 ArrayBuffer 喂，不传路径：Windows 下 ORT 按 ANSI 编码
      // 读路径，用户目录带中文时 loadModel(路径) 会挂（v1.29.2）
      const mbuf = fs.readFileSync(path.join(workerData.cacheDir, 'Kim_Vocal_2.onnx'));
      const mab = mbuf.buffer.slice(mbuf.byteOffset, mbuf.byteOffset + mbuf.byteLength);
      sess.loadModel(mab, 0, mab.byteLength, {
        executionProviders: ['cpu'], graphOptimizationLevel: 'all',
        intraOpNumThreads: workerData.threads, interOpNumThreads: 1, executionMode: 'sequential',
      });
      const inName = sess.inputNames[0], outName = sess.outputNames[0];
      engine = 'native';
      runModel = async (spec) => {
        const out = sess.run(
          { [inName]: { data: spec, dims: [1, 4, 3072, 256], type: 'float32' } },
          { [outName]: null }, {});
        return out[outName].data;
      };
    } else {
      const ort = require(path.join(workerData.cacheDir, 'ort.wasm.min.js'));
      // wasm 兜底三件套（v1.29.2 沙箱实证，缺一在 Windows/Node 挂）：
      // ① mjs 给 file:// URL——ort 内部 ESM import() 拼路径，传裸
      //    C:\... 被当 protocol 'c'（SEV 真机 v1.29.1 实证）；
      // ② wasm 字节直接喂 wasmBinary——否则 ort 用 fetch(file://)
      //    读 .wasm，Node fetch 不支持 file: 直接 fetch failed；
      // ③ 单线程——多线程 pthread worker 在 Node 里走 blob:/fetch
      //    加载脚本，同样挂。单线程慢但真能跑，只作原生失败兜底。
      ort.env.wasm.wasmPaths = { mjs: workerData.wasmMjsUrl };
      ort.env.wasm.wasmBinary = fs.readFileSync(path.join(workerData.cacheDir, 'ort-wasm-simd-threaded.wasm'));
      ort.env.wasm.numThreads = 1;
      const sess = await ort.InferenceSession.create(
        fs.readFileSync(path.join(workerData.cacheDir, 'Kim_Vocal_2.onnx')),
        { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
      const inName = sess.inputNames[0], outName = sess.outputNames[0];
      engine = 'wasm';
      runModel = async (spec) => {
        const out = await sess.run({ [inName]: new ort.Tensor('float32', spec, [1, 4, 3072, 256]) });
        return out[outName].data;
      };
    }
    parentPort.postMessage({ type: 'ready', engine });
    const r = await Sep.separateStereo(wav.L, wav.R, runModel,
      (done, total) => parentPort.postMessage({ type: 'progress', done, total }));
    fs.writeFileSync(workerData.outVocal, Sep.encodeWav16(r.vocalL, r.vocalR, 44100));
    fs.writeFileSync(workerData.outBg, Sep.encodeWav16(r.bgL, r.bgR, 44100));
    parentPort.postMessage({ type: 'done', engine, chunks: r.chunks });
  } catch (e) {
    parentPort.postMessage({ type: 'error', message: String(e && e.message || e), stack: String(e && e.stack || '').slice(0, 800) });
  }
})();
`;
function sepRunWorker(mode, wavPath, outVocal, outBg, send, job) {
  const { Worker } = require('worker_threads');
  return new Promise((resolve, reject) => {
    const worker = new Worker(SEP_WORKER_SRC, {
      eval: true,
      workerData: {
        corePath: path.join(__dirname, 'renderer', 'sep-core.js'),
        cacheDir: SEP_CACHE(), wavPath, outVocal, outBg, mode,
        wasmMjsUrl: pathToFileURL(path.join(SEP_CACHE(), 'ort-wasm-simd-threaded.mjs')).href,
        threads: Math.max(1, Math.min(8, os.cpus().length || 4)),
      },
    });
    job.worker = worker;
    const startedAt = Date.now();
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; job.worker = null; worker.terminate().catch(() => {}); fn(v); } };
    worker.on('message', (m) => {
      if (m.type === 'progress') {
        const el = (Date.now() - startedAt) / 1000;
        const eta = m.done > 0 ? Math.round(el / m.done * (m.total - m.done)) : 0;
        send(`本地分离中 ${m.done}/${m.total} 块（${Math.round(m.done / m.total * 100)}%）` +
          (eta > 2 ? `，预计还要约 ${eta >= 60 ? Math.floor(eta / 60) + '分' + (eta % 60) + '秒' : eta + '秒'}` : '') +
          '，点节点菜单可取消');
      } else if (m.type === 'done') done(resolve, m);
      else if (m.type === 'error') done(reject, new Error(m.message));
    });
    worker.on('error', (e) => done(reject, e));
    worker.on('exit', (code) => {
      if (!settled) done(reject, new Error(job.cancelled ? '已取消分离' : '分离子线程退出（代码 ' + code + '）'));
    });
  });
}
ipcMain.handle('audio:separateStatus', async () => {
  const files = sepNeededFiles(false);
  const missing = files.filter(f => !sepFileOk(f));
  return {
    ready: missing.length === 0,
    downloadMB: Math.round(missing.reduce((s, f) => s + f.size, 0) / 1048576),
    engine: sepNativeSupported() ? 'native' : 'wasm',
  };
});
ipcMain.handle('audio:separateCancel', async (_e, { nodeId }) => {
  const job = sepJobs.get(nodeId);
  if (job) { job.cancelled = true; if (job.worker) job.worker.terminate().catch(() => {}); }
  return true;
});
ipcMain.handle('audio:separateLocal', async (e, { rel, kind, projectId, title, nodeId, want }) => {
  // want: 'voice' 只留人声 / 'bg' 只留环境音 / 'both' 两轨都要（默认）
  const wantRole = want === 'voice' || want === 'bg' ? want : 'both';
  const abs = assetInside(rel);
  const send = (msg) => { try { e.sender.send('gen:progress', { nodeId, msg }); } catch {} };
  if (sepJobs.has(nodeId)) throw new Error('这个节点正在分离中，等它跑完或先取消。');
  const job = { cancelled: false, worker: null };
  sepJobs.set(nodeId, job);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-sep-'));
  const startedAt = Date.now();
  try {
    let probe = null;
    try { probe = await probeVideo(abs); } catch (err) {
      throw new Error('读不了源文件（需要本机 ffmpeg/ffprobe）：' + err.message);
    }
    if (kind === 'video' && probe && !probe.hasAudio) throw new Error('这个视频没有音轨，没法分离人声/背景。');
    const duration = probe && probe.duration ? probe.duration : null;
    if (duration && duration > 900)
      throw new Error(`源音频 ${Math.round(duration / 60)} 分钟太长，本地分离上限 15 分钟，先裁段再分。`);
    if (duration && duration < 0.5) throw new Error('源音频太短（不到 0.5 秒），没法分离。');
    await sepEnsureAssets(send, job, false);
    send('本机抽音轨转 44.1k 立体声…');
    const wavPath = path.join(tmpDir, 'source.wav');
    const ex = await runCmd('ffmpeg', ['-y', '-i', abs, '-vn', '-ac', '2', '-ar', '44100',
      '-c:a', 'pcm_s16le', wavPath], 600000);
    if (ex.code !== 0 || !fs.existsSync(wavPath))
      throw new Error('抽音轨失败（可能没有音轨）：' + ex.err.split('\n').filter(Boolean).slice(-2).join(' | '));
    const dir = path.join(assetsDir(), projectId || '_misc');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = Date.now();
    const base = safeName(title || 'seg').replace(/\s+/g, '_') || 'seg';
    const nameV = `sep-${base}-voice-${stamp}.wav`;
    const nameB = `sep-${base}-bg-${stamp}.wav`;
    // worker 先写临时目录，只把用户选的那轨拷进素材库（选单轨不留另一轨文件）
    const tmpVocal = path.join(tmpDir, 'vocal.wav'), tmpBg = path.join(tmpDir, 'bg.wav');
    send('本地分离中（CPU 推理，免费不上传）…');
    sepLog(`开始分离 want=${wantRole} kind=${kind} ${sepDiag()}`);
    let result, nativeErr = null;
    if (sepNativeSupported()) {
      try {
        result = await sepRunWorker('native', wavPath, tmpVocal, tmpBg, send, job);
        sepLog('原生运行时分离成功');
      } catch (err) {
        if (job.cancelled) throw err;
        nativeErr = err;
        sepLog('原生运行时失败：' + (err.stack || err.message || err));
        send('原生运行时没跑起来（' + err.message + '），改用 wasm 兜底（单线程、较慢）再试…');
        await sepEnsureAssets(send, job, true);
        try {
          result = await sepRunWorker('wasm', wavPath, tmpVocal, tmpBg, send, job);
          sepLog('wasm 兜底分离成功');
        } catch (werr) {
          if (job.cancelled) throw werr;
          sepLog('wasm 兜底也失败：' + (werr.stack || werr.message || werr));
          throw new Error(`原生运行时失败：${nativeErr.message}；wasm 兜底也失败：${werr.message}（诊断日志在 ${path.join(SEP_CACHE(), 'sep.log')}）`);
        }
      }
    } else {
      result = await sepRunWorker('wasm', wavPath, tmpVocal, tmpBg, send, job);
    }
    if (!fs.existsSync(tmpVocal) || !fs.existsSync(tmpBg)) throw new Error('分离完成但输出文件没生成');
    const tracks = [];
    if (wantRole !== 'bg') {
      fs.copyFileSync(tmpVocal, path.join(dir, nameV));
      tracks.push({ role: 'voice', rel: path.join(projectId || '_misc', nameV), fileName: nameV });
    }
    if (wantRole !== 'voice') {
      fs.copyFileSync(tmpBg, path.join(dir, nameB));
      tracks.push({ role: 'bg', rel: path.join(projectId || '_misc', nameB), fileName: nameB });
    }
    return {
      tracks, want: wantRole,
      engine: result.engine, chunks: result.chunks,
      nativeError: nativeErr ? String(nativeErr.message || nativeErr) : '',
      elapsedSec: Math.round((Date.now() - startedAt) / 1000), duration,
    };
  } finally {
    sepJobs.delete(nodeId);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
// 用分离轨替换成片音轨：本机 ffmpeg mux 新视频（画面 copy 不重编，
// copy 失败才重编），原片保留。label=人声/背景，进文件名。
ipcMain.handle('audio:replaceTrack', async (_e, { videoRel, audioRel, projectId, title, label }) => {
  const vAbs = assetInside(videoRel), aAbs = assetInside(audioRel);
  const dir = path.join(assetsDir(), projectId || '_misc');
  fs.mkdirSync(dir, { recursive: true });
  const name = `mux-${safeName(title || 'seg').replace(/\s+/g, '_')}-${label === 'voice' ? 'voice' : 'bg'}-${Date.now()}.mp4`;
  const out = path.join(dir, name);
  let r = await runCmd('ffmpeg', ['-y', '-i', vAbs, '-i', aAbs, '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out], 600000);
  if (r.code !== 0 || !fs.existsSync(out)) {
    r = await runCmd('ffmpeg', ['-y', '-i', vAbs, '-i', aAbs, '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out], 1800000);
  }
  if (r.code !== 0 || !fs.existsSync(out)) {
    try { fs.unlinkSync(out); } catch {}
    throw new Error('换音轨失败：' + r.err.split('\n').filter(Boolean).slice(-3).join(' | '));
  }
  return { rel: path.join(projectId || '_misc', name), fileName: name };
});
// 时间线混音导出：本机 ffmpeg 把各段（硬切）+黑屏结尾+音乐轨（按音乐点音量自动化）
// 混成一个 MP4。画布不内置 ffmpeg，没装就明说装法，不假装导出。
// 音量表达式与预览同一平滑曲线：段界 smoothstep 过渡不断流，抽空渐弱到
// 基准 8% 留底不归零，恢复渐强、砸满快速推起，黑屏 2 秒淡出。
// 与 renderer tlMusicVolAt 同一曲线：smoothstep 平滑过渡、音乐不断流。
// 抽空 T 秒渐弱到基准 8% 留底不归零；抽空后恢复 1.25T 渐强；砸满 0.5T 推起；
// 压低/抬高/淡入 T 秒；黑屏段 2 秒淡出到 0。T=过渡时长（默认1.2，0.3–3）。
function mixVolExpr(segments, musicVol, transition, endSec) {
  const T = Math.min(3, Math.max(0.3, +transition || 1.2));
  const f = (x) => (+x).toFixed(4);
  const level = (sg) => {
    const base = Math.min(1, musicVol * (sg.vol != null ? sg.vol : 0.8) / 0.6);
    switch (sg.mode) {
      case 'mute': return base * 0.08;
      case 'duck': return base * 0.35;
      case 'full': return Math.min(1, base * 1.5);
      case 'raise': return Math.min(0.85, base * 0.85);
      default: return base;
    }
  };
  const transDur = (prevMode, curMode) =>
    curMode === 'mute' ? T : prevMode === 'mute' ? T * 1.25 : curMode === 'full' ? T * 0.5 : T;
  // smoothstep(clip((t-a)/d,0,1)) 的 ffmpeg 表达式
  const smooth = (a, d) => {
    const x = `clip((t-${f(a)})/${f(d)},0,1)`;
    return `((${x})*(${x})*(3-2*(${x})))`;
  };
  const terms = [];
  segments.forEach((sg, i) => {
    const a = sg.start, b = sg.start + sg.dur;
    const cur = level(sg);
    const prev = i === 0 ? (sg.mode === 'fadein' ? 0 : cur) : level(segments[i - 1]);
    const prevMode = i === 0 ? null : segments[i - 1].mode;
    let v = `(${f(prev)}+(${f(cur - prev)})*${smooth(a, transDur(prevMode, sg.mode))})`;
    if (sg.mode === 'fadeout') { // 段尾渐弱到留底
      const fd = Math.min(2, sg.dur / 2);
      const floor = level({ ...sg, mode: 'mute' });
      v = `(${v}+(${f(floor)}-${v})*${smooth(b - fd, fd)})`;
    }
    terms.push(`(gte(t,${f(a)})*lt(t,${f(b)}))*${v}`);
  });
  if (segments.length && endSec > 0) { // 黑屏 2 秒淡出
    const last = segments[segments.length - 1];
    const totalSeg = last.start + last.dur;
    const endLevel = last.mode === 'fadeout' ? level({ ...last, mode: 'mute' }) : level(last);
    terms.push(`(gte(t,${f(totalSeg)})*lt(t,${f(totalSeg + endSec)}))*(${f(endLevel)}*(1-${smooth(totalSeg, 2)}))`);
  }
  return terms.length ? terms.join('+') : '0';
}
function assTime(sec) {
  sec = Math.max(0, sec);
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), ss = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${ss.toFixed(2).padStart(5, '0')}`;
}
const assEsc = (t) => String(t || '').replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}').replace(/\r?\n/g, '\\N');

function splitSubtitleText(text) {
  const src = String(text || '').replace(/\s+/g, ' ').trim();
  if (!src) return [];
  const chunks = src.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || [src];
  const out = [];
  for (let chunk of chunks) {
    chunk = chunk.trim();
    while (chunk.length > 20) {
      const win = chunk.slice(0, 20);
      let cut = Math.max(win.lastIndexOf('，'), win.lastIndexOf('、'), win.lastIndexOf(','), win.lastIndexOf('……'), win.lastIndexOf('——'));
      if (cut < 7) cut = 17; else cut += chunk[cut] === '…' || chunk[cut] === '—' ? 2 : 1;
      out.push(chunk.slice(0, cut).trim()); chunk = chunk.slice(cut).trim();
    }
    if (chunk) out.push(chunk);
  }
  return out.filter(Boolean);
}
function wrapSubtitleText(text, maxChars = 18) {
  const t = String(text || '').trim();
  if (t.length <= maxChars || t.includes('\n')) return t;
  const mid = Math.floor(t.length / 2); let cut = -1;
  for (let d = 0; d < t.length && cut < 0; d++) for (const i of [mid + d, mid - d]) {
    if (i > 5 && i < t.length - 5 && /[，、；：,;:]/.test(t[i])) { cut = i + 1; break; }
  }
  if (cut < 0) cut = mid;
  return t.slice(0, cut).trim() + '\n' + t.slice(cut).trim();
}
function autoSubtitleCues(subtitles, durIn) {
  const dur = Math.max(0.5, +durIn || 12);
  const groups = (subtitles || []).map(splitSubtitleText).filter(g => g.length);
  const flat = [];
  groups.forEach((g, gi) => g.forEach(text => {
    const chars = (text.match(/[\u3400-\u9fffA-Za-z0-9]/g) || []).length;
    const pauses = ((text.match(/……|\.\.\./g) || []).length * 0.35) + ((text.match(/[，、,]/g) || []).length * 0.14) + ((text.match(/[。！？!?；;]/g) || []).length * 0.22);
    flat.push({ text, gi, speech: Math.min(6.5, Math.max(0.9, chars / 3.8 + pauses)) });
  }));
  if (!flat.length) return [];
  const gapOf = i => i >= flat.length - 1 ? 0 : (flat[i + 1].gi !== flat[i].gi ? 0.55 : 0.15);
  const rawTotal = flat.reduce((sum, c, i) => sum + c.speech + gapOf(i), 0);
  const headPad = Math.min(1, Math.max(0.5, dur * 0.06));
  const avail = Math.max(1, dur - headPad - 0.5);
  let scale = Math.min(1.28, Math.max(0.72, avail / rawTotal));
  if (rawTotal * scale > avail) scale = avail / rawTotal;
  let cursor = headPad;
  const slack = Math.max(0, avail - rawTotal * scale);
  const headExtra = Math.min(2.5, slack * 0.45); cursor += headExtra;
  const interGaps = flat.filter((c, i) => i < flat.length - 1 && flat[i + 1].gi !== c.gi).length;
  const extraInter = interGaps ? Math.max(0, slack - headExtra) * 0.55 / interGaps : 0;
  const cues = flat.map((c, i) => {
    const speechStart = cursor;
    const speechEnd = Math.min(dur - 0.15, speechStart + c.speech * scale);
    cursor = speechEnd + gapOf(i) * scale + (i < flat.length - 1 && flat[i + 1].gi !== c.gi ? extraInter : 0);
    return { text: c.text, start: +Math.max(0, speechStart - 0.2).toFixed(2), end: +Math.min(dur, speechEnd + 0.2).toFixed(2) };
  });
  // 与renderer extendCueEnds兜底一致：最短显示0.22秒/字+0.4(下限1.2)，句间≤1.5秒留到下一句前0.05，末句留到段尾前0.1，防话没说完字幕先消失
  cues.forEach((c, i) => {
    const chars = (c.text.match(/[\u3400-\u9fffA-Za-z0-9]/g) || []).length;
    let end = Math.max(c.end, c.start + Math.max(1.2, chars * 0.22 + 0.4));
    const next = cues[i + 1];
    if (next) { if (next.start - end <= 1.5) end = Math.max(end, next.start - 0.05); end = Math.min(end, next.start - 0.05); }
    else end = Math.max(end, dur - 0.1);
    c.end = +Math.min(dur, Math.max(c.start + 0.2, end)).toFixed(2);
  });
  return cues;
}

// 通用画幅（v1.34.0，与renderer同公式）：导出尺寸长边1280任意比例；
// 文字缩放sqrt(W/1280)，窄画幅字相对画面更醒目又塞得下。
function parseRatioM(r) { const [a, b] = String(r || '').split(':').map(Number); return a > 0 && b > 0 ? a / b : null; }
function exportDimsFor(job) {
  const d = job && job.exportDims;
  if (d && d.W >= 2 && d.H >= 2) return { W: Math.round(d.W / 2) * 2, H: Math.round(d.H / 2) * 2 };
  const v = parseRatioM(job && job.ratio) || 16 / 9, even = (x) => Math.max(2, Math.round(x / 2) * 2);
  return v >= 1 ? { W: 1280, H: even(1280 / v) } : { W: even(1280 * v), H: 1280 };
}
const textScaleFor = (W) => Math.sqrt(Math.max(320, W) / 1280);
// 黄字自动排版（预览与导出共用同一逻辑）：按字宽估算，超宽按标点断成最多两排，
// 字号自适应缩小保证不出画。可用宽=导出画布宽的90.6%。
function layoutYellowCard(text, baseSize, baseW = 1280) {
  // 手动回车分行优先（SEV 2026-12-25：黄字要能自己加两排）：写几排就几排（上限3排），只缩字号保证不出画
  const manual = String(text || '').split(/\r?\n/).map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const t = manual.join(' ');
  const base = Math.max(20, +baseSize || 46);
  if (!t) return { lines: [], size: base };
  const emW = (s) => [...s].reduce((w, ch) => {
    const c = ch.codePointAt(0);
    if (ch === ' ') return w + 0.3;
    if (c >= 0x1100 && (c <= 0x115f || c >= 0x2e80)) return w + 1; // CJK/全角
    if (/[0-9]/.test(ch)) return w + 0.56;
    if (/[A-Za-z]/.test(ch)) return w + 0.55;
    return w + 0.35;
  }, 0);
  const AVAIL = Math.round(baseW * 0.906);
  const minSize = Math.max(14, Math.round(18 * textScaleFor(baseW)));
  if (manual.length >= 2) {
    const lines = manual.length > 3 ? [...manual.slice(0, 2), manual.slice(2).join(' ')] : manual;
    const widest = Math.max(...lines.map(emW));
    return { lines, size: Math.max(minSize, Math.min(base, Math.floor(AVAIL / Math.max(1, widest)))) };
  }
  const total = emW(t);
  if (total * base <= AVAIL) return { lines: [t], size: base };
  // 两排：找断点使两行宽度尽量均衡，断在标点后优先
  let best = null;
  for (let i = 2; i < t.length - 1; i++) {
    const a = t.slice(0, i).trim(), b = t.slice(i).trim();
    if (!a || !b) continue;
    const wa = emW(a), wb = emW(b);
    let score = Math.max(wa, wb);
    if (/[，。、：；！？,.!?;:]/.test(t[i - 1])) score -= total * 0.06; // 标点断句奖励
    if (/[，。、：；！？]/.test(b[0])) score += total; // 行首不许标点
    if (!best || score < best.score) best = { a, b, wa, wb, score };
  }
  if (!best) return { lines: [t], size: Math.max(minSize, Math.floor(AVAIL / total)) };
  const size = Math.max(minSize, Math.min(base, Math.floor(AVAIL / Math.max(best.wa, best.wb))));
  return { lines: [best.a, best.b], size };
}
function buildAss(job, segs, totalSeg, endSec) {
  const st = Object.assign({ on: true, yellowOn: true, font: 'Microsoft YaHei', fontCustom: '', size: 40, margin: 42, yellowSize: 46 }, job.subStyle || {});
  const font = (st.fontCustom || st.font || 'Microsoft YaHei').replace(/,/g, ' ');
  const { W, H } = exportDimsFor(job), portrait = H > W, ts = textScaleFor(W);
  const subPx = Math.max(18, Math.round(st.size * ts));
  const yelPx = Math.max(20, Math.round(st.yellowSize * ts));
  const mLR = Math.round(W * 0.047), mSub = Math.round(st.margin * H / 720); // 底距滑杆直管：720高基准px按导出高折算，与预览同公式
  const mYel = Math.round(H * (portrait ? 0.07 : 0.05));
  const end1Px = Math.max(24, Math.round(54 * ts)), end2Px = Math.max(16, Math.round(30 * ts));
  const lines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 0', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Sub,${font},${subPx},&H00FFFFFF,&H000000FF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,3,1,2,${mLR},${mLR},${mSub},1`,
    `Style: Yellow,${font},${yelPx},&H003DD8FF,&H000000FF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,3,1,8,${mLR},${mLR},${mYel},1`,
    `Style: End1,${font},${end1Px},&H00FFFFFF,&H000000FF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,2,0,5,${mLR + 20},${mLR + 20},0,1`,
    `Style: End2,${font},${end2Px},&H00CCCCCC,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,0,5,${mLR + 20},${mLR + 20},0,1`,
    '', '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  for (const sg of segs) {
    if (st.yellowOn && sg.yellowCard) {
      const yl = layoutYellowCard(sg.yellowCard, yelPx, W);
      lines.push(`Dialogue: 1,${assTime(sg.start + 0.3)},${assTime(sg.start + Math.min(4.5, sg.dur))},Yellow,,0,0,0,,{\\fs${yl.size}}${assEsc(yl.lines.join('\n'))}`);
    }
    if (st.on) {
      // 与预览共用 renderer 算好的逐句 cues（句前0.2秒入、说完出）；旧调用没传 cues 时才在主进程同法拆句排时。
      const cues = Array.isArray(sg.subtitleCues) && sg.subtitleCues.length
        ? sg.subtitleCues
        : autoSubtitleCues(sg.subtitles || [], sg.dur);
      for (const cue of cues) {
        const text = wrapSubtitleText(cue.text, Math.max(10, Math.min(24, Math.floor(W * 0.88 / subPx))));
        if (!text.trim()) continue;
        const start = sg.start + Math.min(sg.dur - 0.1, Math.max(0, +cue.start || 0));
        const end = sg.start + Math.min(sg.dur, Math.max((+cue.start || 0) + 0.2, +cue.end || 0));
        lines.push(`Dialogue: 0,${assTime(start)},${assTime(end)},Sub,,0,0,0,,${assEsc(text)}`);
      }
    }
  }
  if (endSec > 0 && (job.endLine1 || job.endLine2)) {
    if (job.endLine1) lines.push(`Dialogue: 2,${assTime(totalSeg + 0.3)},${assTime(totalSeg + endSec)},End1,,0,0,40,,${assEsc(job.endLine1)}`);
    if (job.endLine2) lines.push(`Dialogue: 2,${assTime(totalSeg + 0.8)},${assTime(totalSeg + endSec)},End2,,0,0,-70,,${assEsc(job.endLine2)}`);
  }
  return lines.join('\n');
}
// 五大痛点2/6：响度测量与语音活动检测（本机 ffmpeg）
// loudnorm print_format=json 测 integrated LUFS/true peak；silencedetect 取语音段
function runFfmpeg(args) {
  const { spawn } = require('child_process');
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', args, { windowsHide: true });
    let err = '';
    ff.stderr.on('data', d => { err += d; if (err.length > 60000) err = err.slice(-60000); });
    ff.on('error', e => reject(e.code === 'ENOENT'
      ? new Error('本机没检测到 ffmpeg。装法：Windows 打开 PowerShell 执行 winget install ffmpeg，装完重启画布。') : e));
    ff.on('close', code => resolve({ code, err }));
  });
}
async function measureLoudnorm(file) {
  const { err } = await runFfmpeg(['-hide_banner', '-i', file, '-vn',
    '-af', 'loudnorm=I=-15:TP=-1:LRA=11:print_format=json', '-f', 'null', '-']);
  const m = err.match(/\{\s*"input_i"[\s\S]*?\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    return { i: parseFloat(j.input_i), tp: parseFloat(j.input_tp), lra: parseFloat(j.input_lra),
      thresh: parseFloat(j.input_thresh), offset: parseFloat(j.target_offset) };
  } catch { return null; }
}
ipcMain.handle('audio:loudness', async (_e, { items }) => {
  const root = path.resolve(assetsDir());
  const out = [];
  for (const it of (items || []).slice(0, 80)) {
    const p = path.resolve(root, String(it.rel || ''));
    if (!p.startsWith(root + path.sep) || !fs.existsSync(p)) { out.push({ ...it, error: '文件不存在' }); continue; }
    const m = await measureLoudnorm(p).catch(e => ({ error: e.message }));
    out.push({ ...it, ...(m || { error: '测不出(无音轨?)' }) });
  }
  return out;
});
ipcMain.handle('audio:speechSpans', async (_e, { rel }) => {
  const root = path.resolve(assetsDir());
  const p = path.resolve(root, String(rel || ''));
  if (!p.startsWith(root + path.sep) || !fs.existsSync(p)) throw new Error('素材文件不存在：' + rel);
  const { err } = await runFfmpeg(['-hide_banner', '-i', p, '-vn',
    '-af', 'silencedetect=noise=-38dB:d=0.18', '-f', 'null', '-']);
  const spans = []; let silStart = null, dur = 0;
  const dm = err.match(/Duration: (\d+):(\d+):([\d.]+)/);
  if (dm) dur = (+dm[1]) * 3600 + (+dm[2]) * 60 + parseFloat(dm[3]);
  const events = [];
  for (const m of err.matchAll(/silence_(start|end): ([\d.]+)/g)) events.push({ k: m[1], t: parseFloat(m[2]) });
  let cursor = 0;
  for (const ev of events) {
    if (ev.k === 'start') { if (ev.t > cursor + 0.05) spans.push({ start: cursor, end: ev.t }); silStart = ev.t; }
    else cursor = ev.t;
  }
  if (dur > cursor + 0.05) spans.push({ start: cursor, end: dur });
  return { dur, spans: spans.filter(s => s.end - s.start > 0.08) };
});
ipcMain.handle('timeline:exportMix', async (_e, job) => {
  const { spawn } = require('child_process');
  const segsIn = job.segments || [];
  if (!segsIn.length) throw new Error('没有可导出的段');
  const root = path.resolve(assetsDir());
  const inside = (rel) => {
    const t = path.resolve(root, String(rel || ''));
    if (!t.startsWith(root + path.sep)) throw new Error('素材路径不合法：' + rel);
    if (!fs.existsSync(t)) throw new Error('素材文件不存在：' + rel);
    return t;
  };
  const segPaths = segsIn.map(s => inside(s.rel));
  const musicPath = job.musicRel ? inside(job.musicRel) : '';
  const ambPath = job.ambRel ? inside(job.ambRel) : '';
  const endSec = Math.min(30, Math.max(0, +job.endSeconds || 0));
  const tr = job.segTransition || { type: 'cut', dur: 0.6 };
  const td = tr.type === 'cut' ? 0 : Math.min(2, Math.max(0.2, +tr.dur || 0.6));
  // 转场重叠 td 秒：段起始整体前移，字幕/音乐点同步
  const segs = segsIn.map((s, i) => ({ ...s, start: Math.max(0, s.start - i * td) }));
  const totalSeg = segs.length ? segs[segs.length - 1].start + segs[segs.length - 1].dur : 0;
  const total = totalSeg + (endSec > 0 ? Math.max(0, endSec - td) : 0);
  const r = await dialog.showSaveDialog(win, {
    defaultPath: `${safeName(job.projectName) || '故事'}-成品.mp4`,
    filters: [{ name: 'MP4', extensions: ['mp4'] }],
  });
  if (r.canceled || !r.filePath) return { canceled: true };
  const args = ['-y'];
  segPaths.forEach(p => args.push('-i', p));
  let nextIdx = segPaths.length;
  const musicIdx = musicPath ? nextIdx++ : -1;
  if (musicPath) args.push('-stream_loop', '-1', '-i', musicPath);
  const ambIdx = ambPath ? nextIdx++ : -1;
  if (ambPath) args.push('-stream_loop', '-1', '-i', ambPath);
  const stemDlgPath = job.stemDialogueRel ? inside(job.stemDialogueRel) : '';
  const stemDlgIdx = stemDlgPath ? nextIdx++ : -1;
  if (stemDlgPath) args.push('-i', stemDlgPath);
  const filters = [];
  const outDims = exportDimsFor(job); // 通用画幅：按项目比例出片，不同比例段等比缩放+黑边，不裁画面
  segs.forEach((s, i) => {
    filters.push(`[${i}:v]scale=${outDims.W}:${outDims.H}:force_original_aspect_ratio=decrease,pad=${outDims.W}:${outDims.H}:(ow-iw)/2:(oh-ih)/2,fps=30,format=yuv420p,setsar=1,trim=duration=${s.dur.toFixed(3)},setpts=PTS-STARTPTS[v${i}]`);
    const sgGain = job.loudnessOn && isFinite(+s.gainDb) ? `,volume=${(+s.gainDb).toFixed(2)}dB` : '';
    const sgFade = job.segFade ? `,afade=t=in:st=0:d=0.03,afade=t=out:st=${Math.max(0, s.dur - 0.03).toFixed(3)}:d=0.03` : '';
    filters.push(`[${i}:a]aresample=48000,atrim=duration=${s.dur.toFixed(3)},asetpts=PTS-STARTPTS${sgGain}${sgFade}[a${i}]`);
  });
  const parts = segs.map((s, i) => ({ v: `v${i}`, a: `a${i}`, dur: s.dur }));
  if (endSec > 0) {
    filters.push(`color=c=black:s=${outDims.W}x${outDims.H}:r=30:d=${endSec.toFixed(3)},format=yuv420p[vend]`);
    filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${endSec.toFixed(3)}[aend]`);
    parts.push({ v: 'vend', a: 'aend', dur: endSec, isEnd: true });
  }
  let vLabel, aLabel;
  if (td > 0 && parts.length > 1) {
    let curV = parts[0].v, curA = parts[0].a, acc = parts[0].dur;
    for (let i = 1; i < parts.length; i++) {
      const off = Math.max(0, acc - td);
      const trans = parts[i].isEnd ? 'fade' : (['fade', 'fadewhite', 'zoomin'].includes(tr.type) ? tr.type : 'fade');
      filters.push(`[${curV}][${parts[i].v}]xfade=transition=${trans}:duration=${td.toFixed(3)}:offset=${off.toFixed(3)}[vx${i}]`);
      filters.push(`[${curA}][${parts[i].a}]acrossfade=d=${td.toFixed(3)}[ax${i}]`);
      curV = `vx${i}`; curA = `ax${i}`;
      acc = acc + parts[i].dur - td;
    }
    vLabel = curV; aLabel = curA;
  } else {
    const concatInputs = parts.map(p => `[${p.v}][${p.a}]`).join('');
    filters.push(`${concatInputs}concat=n=${parts.length}:v=1:a=1[vcat][acat]`);
    vLabel = 'vcat'; aLabel = 'acat';
  }
  // 字幕/黄字/黑屏字烧录（ASS 临时文件，导出后删）
  const assPath = path.join(os.tmpdir(), 'canvas-sub-' + Date.now() + '.ass');
  fs.writeFileSync(assPath, buildAss(job, segs, totalSeg - (endSec > 0 ? td : 0), endSec), 'utf8');
  const assArg = assPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
  filters.push(`[${vLabel}]ass='${assArg}'[vout]`);
  // 对白轨：stem对白轨优先（整轨锚定0秒），否则段拼接轨
  let dlgLabel = aLabel;
  if (stemDlgPath) {
    filters.push(`[${stemDlgIdx}:a]aresample=48000,atrim=duration=${total.toFixed(3)},asetpts=PTS-STARTPTS,apad=whole_dur=${total.toFixed(3)}[astemdlg]`);
    dlgLabel = 'astemdlg';
  }
  // 原片音量整体增益（SEV 2026-12-22）：只乘原片轨（段拼接轨或对白stem轨），
  // 在与音乐/环境混音之前套用，拉开原片相对音乐的比例；音乐/环境轨增益不变。
  // 顺序：段归一增益→原片整体增益→侧链ducking(key用放大后的对白)→混音→限幅→loudnorm。
  // loudnorm在最后只做整体响度归一，不抹掉原片相对音乐的比例。100%时不加滤镜，旧行为不变。
  const srcVol = isFinite(+job.srcVol) ? Math.min(2, Math.max(0, +job.srcVol)) : 1;
  if (Math.abs(srcVol - 1) > 0.001) {
    filters.push(`[${dlgLabel}]volume=${srcVol.toFixed(3)}[asrcvol]`);
    dlgLabel = 'asrcvol';
  }
  const audioIns = [`[${dlgLabel}]`];
  if (musicPath) {
    const expr = mixVolExpr(segs, job.musicVol != null ? job.musicVol : 0.8, job.transition, endSec);
    const mGain = job.loudnessOn && isFinite(+job.musicGainDb) ? `,volume=${(+job.musicGainDb).toFixed(2)}dB` : '';
    // 侧链ducking+EQ挖槽：对白作key压音乐3-6dB，250Hz-2kHz挖-2.5dB让对白中频
    if (job.sidechainDuck) {
      filters.push(`[${dlgLabel}]asplit=2[adlgout][akey]`);
      audioIns[0] = '[adlgout]';
      filters.push(`[${musicIdx}:a]aresample=48000,atrim=duration=${total.toFixed(3)},asetpts=PTS-STARTPTS${mGain},equalizer=f=700:width_type=o:width=3:g=-2.5,volume='${expr}':eval=frame[amuspre]`);
      filters.push(`[amuspre][akey]sidechaincompress=threshold=0.02:ratio=4:attack=35:release=500:makeup=1[amus]`);
    } else {
      filters.push(`[${musicIdx}:a]aresample=48000,atrim=duration=${total.toFixed(3)},asetpts=PTS-STARTPTS${mGain},volume='${expr}':eval=frame[amus]`);
    }
    audioIns.push('[amus]');
  }
  if (ambPath) {
    const av = Math.min(1, Math.max(0, job.ambVol != null ? +job.ambVol : 0.12));
    const ambGain = job.loudnessOn && isFinite(+job.ambGainDb) ? `volume=${(+job.ambGainDb).toFixed(2)}dB,` : '';
    filters.push(`[${ambIdx}:a]aresample=48000,atrim=duration=${total.toFixed(3)},asetpts=PTS-STARTPTS,${ambGain}volume=${av.toFixed(3)},afade=t=in:st=0:d=1,afade=t=out:st=${Math.max(0, total - 2).toFixed(3)}:d=2[aamb]`);
    audioIns.push('[aamb]');
  }
  // 防爆音：原片放大>100%时混音后加限幅（-1dB天花板），只压峰不改相对比例；
  // ≤100%不加，旧导出行为不变。loudnorm随后做最终整体归一。
  const limiter = srcVol > 1.001 ? ',alimiter=limit=0.891:level=false' : '';
  if (audioIns.length > 1) filters.push(`${audioIns.join('')}amix=inputs=${audioIns.length}:duration=first:dropout_transition=0:normalize=0${limiter}[aout]`);
  else filters.push(`[${dlgLabel}]anull${limiter}[aout]`);
  const renderPath = job.loudnorm ? r.filePath.replace(/\.mp4$/i, '') + '.tmp-loudnorm.mp4' : r.filePath;
  args.push('-filter_complex', filters.join(';'), '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-c:a', 'aac', '-b:a', '192k',
    '-t', total.toFixed(3), renderPath);
  try {
    await new Promise((resolve, reject) => {
      const ff = spawn('ffmpeg', args, { windowsHide: true });
      let err = '';
      ff.stderr.on('data', d => { err += d; if (err.length > 20000) err = err.slice(-20000); });
      ff.on('error', (e) => {
        if (e.code === 'ENOENT') reject(new Error('本机没检测到 ffmpeg，成片导出用不了。装法：Windows 打开 PowerShell 执行 winget install ffmpeg，装完重启画布再导。预览不受影响。'));
        else reject(e);
      });
      ff.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error('ffmpeg 退出码 ' + code + '：' + err.split('\n').filter(Boolean).slice(-3).join(' | ')));
      });
    });
  } finally { try { fs.unlinkSync(assPath); } catch {} }
  if (!job.loudnorm) return { path: r.filePath };
  // loudnorm两遍：第一遍已渲染，测响度后第二遍线性归一到-15LUFS/TP-1，出报告
  try {
    const before = await measureLoudnorm(renderPath);
    if (!before || !isFinite(before.i)) throw new Error('响度测不出');
    const ln = `loudnorm=I=-15:TP=-1:LRA=11:measured_I=${before.i}:measured_TP=${before.tp}:measured_LRA=${before.lra}:measured_thresh=${before.thresh}:offset=${before.offset}:linear=true`;
    const second = await runFfmpeg(['-y', '-i', renderPath, '-map', '0:v', '-map', '0:a',
      '-c:v', 'copy', '-af', ln + ',aresample=48000', '-c:a', 'aac', '-b:a', '192k', r.filePath]);
    if (second.code !== 0) throw new Error('loudnorm第二遍失败：' + second.err.split('\n').filter(Boolean).slice(-2).join(' | '));
    const after = await measureLoudnorm(r.filePath).catch(() => null);
    return { path: r.filePath, loudness: { target: -15, before, after } };
  } catch (e) {
    // 归一失败不丢成片：把第一遍改名交付并明说
    try { fs.renameSync(renderPath, r.filePath); } catch {}
    return { path: r.filePath, loudnessError: e.message };
  } finally { try { fs.unlinkSync(renderPath); } catch {} }
});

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
  // v1.35.0 新模型映射（真真文档 2027-01-01 核）：同接口同密钥。
  // JY/TD/Fisher 不支持 21:9，遇到回退 16:9 防整单被拒。
  const ZZAI_MODELS = {
    wenxi: 'minimax-h3-comfyui-wenxi',
    max: 'minimax-h3-comfyui-max',
    jy1440: 'minimax-h3-comfyui-wuxia-1440p',
    tudou: 'minimax-h3-turbo/se-tudou-drama',
    td768: 'minimax-h3-comfyui-ref-768p',
    fisher: 'minimax-h3-comfyui-turbo-1mp',
  };
  const noWide = ['jy1440', 'td768', 'fisher'].includes(job.model);
  const body = {
    model: ZZAI_MODELS[job.model] || ZZAI_MODELS.wenxi,
    prompt: job.prompt,
    seconds: String(job.seconds),
    metadata: { resolution: job.resolution, ratio: (noWide && job.ratio === '21:9') ? '16:9' : job.ratio },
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
  const deadline = startedAt + 45 * 60 * 1000;
  let pollFails = 0;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 5000));
    let q;
    try {
      q = await zzaiFetch('/v1/video/generations/' + encodeURIComponent(taskId), {}, 60000, 2);
      pollFails = 0;
    } catch (e) {
      // 轮询断线不等于任务失败：任务号已存节点，继续重查到终态/45分钟，
      // 绝不因一次网络抖动把已提交任务报失败让用户重复提交扣费。
      pollFails++;
      send(`生成中… 查询断线，正在自动重查（第${pollFails}次，任务号 ${taskId}）`);
      continue;
    }
    const d = q.data || q;
    const status = String(d.status || '').toUpperCase();
    if (status === 'SUCCESS' || status === 'COMPLETED' || status === 'SUCCEEDED') {
      const url = extractVideoUrl(d, q);
      if (!url) throw new Error('任务完成但没返回成片直链（任务号 ' + taskId + '，可点「重新查询」再查）：' + JSON.stringify(d).slice(0, 300));
      send('下载成片…');
      let buf;
      try { buf = await downloadClip(url, () => send('下载抖动，正在重试…')); }
      catch (e) { throw new Error(e.message + '（任务号 ' + taskId + '）'); }
      const dir = path.join(assetsDir(), job.projectId);
      fs.mkdirSync(dir, { recursive: true });
      const name = job.nodeId + '-output-' + Date.now() + '.mp4';
      fs.writeFileSync(path.join(dir, name), buf);
      const usage = d.usage || q.usage || null;
      return { taskId, rel: path.join(job.projectId, name), usage };
    }
    if (status === 'FAILED' || status === 'FAILURE' || status === 'ERROR') {
      const msg = d.error?.message || d.fail_reason || d.message || JSON.stringify(d).slice(0, 500);
      throw new Error('ZZAI 生成失败（任务号 ' + taskId + '）：' + msg);
    }
    const el = Math.floor((Date.now() - startedAt) / 1000);
    const rawPct = d.progress ?? d.percent ?? d.percentage ?? d.metadata?.progress;
    const pct = typeof rawPct === 'number' && rawPct >= 0 ? Math.min(100, Math.round(rawPct <= 1 ? rawPct * 100 : rawPct)) : null;
    send(`生成中… 已用 ${Math.floor(el / 60)}分${String(el % 60).padStart(2, '0')}秒${pct != null ? ' · 进度 ' + pct + '%' : ''}${status && status !== 'IN_PROGRESS' ? ' · 状态 ' + status : ''}`);
  }
  const err = new Error('生成超过 45 分钟未完成（任务号 ' + taskId + '），可点「重新查询」再查一次。'); err.taskId = taskId; throw err;
});

// 重新查询任务：持续轮询到终态（45分钟），成功自动下载回填；
// 断线自动重查，只有真真明确 FAILED 才报失败。
ipcMain.handle('zzai:requery', async (e, job) => {
  const send = (msg) => { try { e.sender.send('gen:progress', { nodeId: job.nodeId, msg }); } catch {} };
  const startedAt = Date.now();
  const deadline = startedAt + 45 * 60 * 1000;
  let pollFails = 0;
  while (Date.now() < deadline) {
    let q;
    try {
      q = await zzaiFetch('/v1/video/generations/' + encodeURIComponent(job.taskId), {}, 60000, 2);
      pollFails = 0;
    } catch (err) {
      pollFails++;
      send(`重新查询断线，正在自动重查（第${pollFails}次，任务号 ${job.taskId}）`);
      await new Promise(r => setTimeout(r, 5000));
      continue;
    }
    const d = q.data || q;
    const status = String(d.status || '').toUpperCase();
    if (status === 'SUCCESS' || status === 'COMPLETED' || status === 'SUCCEEDED') {
      const url = extractVideoUrl(d, q);
      if (!url) throw new Error('任务完成但没返回成片直链（任务号 ' + job.taskId + '，可点「重新查询」再查）');
      send('下载成片…');
      let buf;
      try { buf = await downloadClip(url, () => send('下载抖动，正在重试…')); }
      catch (err) { throw new Error(err.message + '（任务号 ' + job.taskId + '）'); }
      const dir = path.join(assetsDir(), job.projectId);
      fs.mkdirSync(dir, { recursive: true });
      const name = job.nodeId + '-output-' + Date.now() + '.mp4';
      fs.writeFileSync(path.join(dir, name), buf);
      return { done: true, taskId: job.taskId, rel: path.join(job.projectId, name), usage: d.usage || q.usage || null };
    }
    if (status === 'FAILED' || status === 'FAILURE' || status === 'ERROR') {
      throw new Error('ZZAI 生成失败（任务号 ' + job.taskId + '）：' + (d.error?.message || d.fail_reason || d.message || status));
    }
    const el = Math.floor((Date.now() - startedAt) / 1000);
    send(`任务还在生成中… 已查 ${Math.floor(el / 60)}分${String(el % 60).padStart(2, '0')}秒（任务号 ${job.taskId}）`);
    await new Promise(r => setTimeout(r, 5000));
  }
  throw new Error('重新查询超过 45 分钟未完成（任务号 ' + job.taskId + '），可点「重新查询」再查一次。');
});

// ================= AutoDL 纯算力机器 H3 通道 =================
// 实例 pro-79019c264c72（ZEALMAN H3，4090D，¥1.88/小时），6006=ComfyUI。
// 规矩：绝不自动开机；开机/关机只由用户在画布里点（二次确认在前端）；
// 关机前查 ComfyUI 队列，有任务先警告；不清队列、不重启服务。
// Token 只在主进程用，snapshot 里的密码等敏感字段绝不回传前端/不落日志。
const AUTODL_BASE = process.env.CANVAS_AUTODL_BASE || 'https://www.autodl.art';
const AUTODL_RATE = 1.88; // 元/小时
const autodlCfgFile = () => path.join(dataDir(), 'autodl.json');
function loadAutodlCfg() {
  try { const a = JSON.parse(fs.readFileSync(autodlCfgFile(), 'utf8')); return { instanceId: a.instanceId || 'pro-79019c264c72', manualComfyUrl: a.manualComfyUrl || '' }; }
  catch { return { instanceId: 'pro-79019c264c72', manualComfyUrl: '' }; }
}
function saveAutodlCfg(a) { fs.mkdirSync(dataDir(), { recursive: true }); fs.writeFileSync(autodlCfgFile(), JSON.stringify(a)); }
const getAutodlToken = () => dec(loadKeys().autodl || '');
// 机器状态缓存：comfyUrl 只存主进程；startedAt 用于顶栏时长/费用
let machine = { status: 'unknown', startedAt: 0, comfyUrl: '', comfyReady: false, gpu: '', checkedAt: 0 };

async function autodlFetch(p, { method = 'GET', query = null, body = null } = {}, timeoutMs = 30000) {
  const token = getAutodlToken();
  if (!token) throw new Error('还没填 AutoDL Token，去右上角「设置」里填（控制台 → 账号 → 设置 → 开发者Token）。');
  const url = AUTODL_BASE + p + (query ? '?' + new URLSearchParams(query) : '');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await doFetch(url, {
      method, signal: ctrl.signal,
      headers: { Authorization: token, 'Content-Type': 'application/json', 'User-Agent': 'canvas-desktop/' + currentVersion() },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch {}
    if (!r.ok || (j && j.code && j.code !== 'Success')) {
      const msg = (j && (j.msg || j.message)) || text.slice(0, 400);
      throw new Error(`AutoDL 接口报错（HTTP ${r.status}${j?.code ? ' ' + j.code : ''}）：${msg}`);
    }
    return j;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`连 AutoDL 超时（${timeoutMs / 1000} 秒没响应），检查网络/代理后重试。`);
    if (/AutoDL 接口报错|还没填/.test(e.message)) throw e;
    throw new Error('连不上 AutoDL（网络/代理问题）：' + e.message);
  } finally { clearTimeout(t); }
}
// snapshot/status 必须 GET 查询参数（文档写 body，实测 body 报 RequestParameterIsWrong）
async function autodlStatusRaw() {
  const { instanceId } = loadAutodlCfg();
  const j = await autodlFetch('/api/v1/adl_dev/dev/instance/pro/status', { query: { instance_uuid: instanceId } });
  return String(j.data || 'unknown');
}
async function autodlSnapshotComfyUrl() {
  const { instanceId, manualComfyUrl } = loadAutodlCfg();
  if (process.env.CANVAS_COMFY_BASE) return process.env.CANVAS_COMFY_BASE.replace(/\/$/, '');
  if (manualComfyUrl) return manualComfyUrl;
  const j = await autodlFetch('/api/v1/adl_dev/dev/instance/pro/snapshot', { query: { instance_uuid: instanceId } });
  const d = j.data || {};
  const domain = d.service_6006_domain || '';
  if (!domain) throw new Error('snapshot 里没拿到 6006 地址（机器可能还没就绪），稍后再试，或在设置里填手动地址兜底。');
  // 只取域名拼地址，其余字段（含密码）不保存不回传
  return 'https://' + domain.replace(/^https?:\/\//, '').replace(/\/$/, '');
}
async function autodlStartedAt() {
  try {
    const { instanceId } = loadAutodlCfg();
    const j = await autodlFetch('/api/v1/adl_dev/dev/instance/pro/list', { method: 'POST', body: { page_index: 1, page_size: 50 } });
    const item = (j.data?.list || []).find(x => x.uuid === instanceId);
    const t = item?.started_at?.Time;
    const ms = t ? Date.parse(t) : 0;
    return ms > 0 ? ms : 0;
  } catch { return 0; }
}
async function comfyFetch(p, opts = {}, timeoutMs = 60000) {
  if (!machine.comfyUrl) machine.comfyUrl = await autodlSnapshotComfyUrl();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await doFetch(machine.comfyUrl + p, { ...opts, signal: ctrl.signal, headers: { 'User-Agent': 'canvas-desktop/' + currentVersion(), ...(opts.headers || {}) } });
    return r;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`连机器 ComfyUI 超时（${timeoutMs / 1000} 秒），机器可能还在启动，稍后再试。`);
    throw new Error('连不上机器 ComfyUI（6006）：' + e.message);
  } finally { clearTimeout(t); }
}
async function comfyJson(p, opts = {}, timeoutMs = 60000) {
  const r = await comfyFetch(p, opts, timeoutMs);
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  if (!r.ok) {
    // 400 校验失败带 node_errors 全文（哪个节点哪个输入不合法），不截断成一句话
    const detail = j ? JSON.stringify(j) : text;
    throw new Error(`ComfyUI 报错（HTTP ${r.status}）：${detail.slice(0, 4000)}`);
  }
  return j;
}
async function probeComfy() {
  try {
    const j = await comfyJson('/system_stats', {}, 10000);
    machine.comfyReady = true;
    machine.gpu = j.devices?.[0]?.name || '';
    return true;
  } catch { machine.comfyReady = false; return false; }
}
async function refreshMachine() {
  const status = await autodlStatusRaw();
  machine.status = status; machine.checkedAt = Date.now();
  if (status === 'running') {
    if (!machine.startedAt) machine.startedAt = await autodlStartedAt() || Date.now();
    if (!machine.comfyUrl) { try { machine.comfyUrl = await autodlSnapshotComfyUrl(); } catch {} }
    if (machine.comfyUrl) await probeComfy();
  } else {
    machine.comfyReady = false;
    if (status === 'stopped' || status === 'shutdown') { machine.startedAt = 0; machine.comfyUrl = ''; }
  }
  return machineView();
}
function machineView() {
  const elapsedSec = machine.status === 'running' && machine.startedAt ? Math.max(0, Math.floor((Date.now() - machine.startedAt) / 1000)) : 0;
  return {
    status: machine.status, comfyReady: machine.comfyReady, gpu: machine.gpu,
    startedAt: machine.startedAt, elapsedSec,
    costYuan: +(elapsedSec / 3600 * AUTODL_RATE).toFixed(2), rate: AUTODL_RATE,
    instanceId: loadAutodlCfg().instanceId, tokenSet: !!getAutodlToken(),
  };
}
ipcMain.handle('autodl:status', async () => {
  if (!getAutodlToken()) return { ...machineView(), status: 'no-token' };
  return refreshMachine();
});
ipcMain.handle('autodl:test', async () => {
  const v = await refreshMachine(); // 只查状态/地址，不开机不计费
  return { ...v, message: v.status === 'running'
    ? (v.comfyReady ? `连接正常：机器运行中，ComfyUI 就绪${v.gpu ? '（' + v.gpu + '）' : ''}` : '机器运行中，但 ComfyUI 还没就绪（启动中），稍等再测')
    : `连接正常：机器当前状态 ${v.status}（测试不会开机、不计费）` };
});
ipcMain.handle('autodl:powerOn', async () => {
  const { instanceId } = loadAutodlCfg();
  const cur = await autodlStatusRaw().catch(() => 'unknown');
  if (cur === 'running') { machine.status = 'running'; return { ...machineView(), message: '机器已经在运行，不重复开机。' }; }
  await autodlFetch('/api/v1/adl_dev/dev/instance/pro/power_on', { method: 'POST', body: { instance_uuid: instanceId, payload: 'gpu' } }, 60000);
  machine.status = 'starting'; machine.startedAt = Date.now(); machine.comfyUrl = ''; machine.comfyReady = false;
  return { ...machineView(), message: '已发开机指令，机器启动中（约 ¥1.88/小时开始计费），ComfyUI 就绪后可生成。' };
});
ipcMain.handle('autodl:powerOff', async (_e, { force } = {}) => {
  const { instanceId } = loadAutodlCfg();
  // 关机前核队列：有任务在跑/排队先警告（可能是用户自己的任务），确认后才关
  if (!force && machine.comfyUrl) {
    try {
      const q = await comfyJson('/queue', {}, 10000);
      const running = (q.queue_running || []).length, pending = (q.queue_pending || []).length;
      if (running || pending) return { needsConfirm: true, running, pending, ...machineView() };
    } catch {}
  }
  await autodlFetch('/api/v1/adl_dev/dev/instance/pro/power_off', { method: 'POST', body: { instance_uuid: instanceId } }, 60000);
  machine.status = 'stopping'; machine.comfyReady = false;
  return { ...machineView(), message: '已发关机指令，停止计费。' };
});

// ---- ComfyUI 工作流：读取 + 转换 + 注入 ----
// 工作流 七爷-全能-首帧参考音频：T8 双采，两颗 MiniMaxH3AudioConditioningT8。
// 注入规矩（云端实证）：ref_image_0=图1、ref_image_1=图2…，first_frame 同图1，
// ref_audio_0/1…，旧参考槽全清，strict_prompt_tags 开，枚举 auto 修正。
// 机器工作流选择（2026-12-19 SEV拍板接U24）：默认仍七爷-全能，U24试通再切默认。
const H3_WORKFLOWS = {
  qiye: { label: '七爷-全能-首帧参考音频', candidates: ['U视频-MINIMAX-H3/七爷-全能-首帧参考音频.json'] },
  u24: { label: 'U24-文武双修T8版双采参考生视频（V927优先）', candidates: ['U视频-MINIMAX-H3/U24-文武双修T8版MiniMaxH3双采参考生视频V927.json', 'U视频-MINIMAX-H3/U24-文武双修T8版MiniMaxH3双采参考生视频V2.json', 'U视频-H3专项/U24-文武双修版MiniMaxH3双采参考生视频-API.json'] },
};
async function fetchH3Workflow(key) {
  const spec = H3_WORKFLOWS[key] || H3_WORKFLOWS.qiye;
  for (const name of spec.candidates) {
    const wf = await fetchWorkflowByName(name);
    if (wf) return { wf, label: spec.label };
  }
  throw new Error('机器上没找到工作流「' + spec.label + '」，确认 ZEALMAN 面板里这个工作流还在。');
}
async function fetchH3WorkflowLegacy() {
  const tryGet = async (p) => {
    const r = await comfyFetch('/userdata/' + encodeURIComponent(p), {}, 30000);
    if (!r.ok) return null;
    return JSON.parse(await r.text());
  };
  let wf = await tryGet(H3_WORKFLOW).catch(() => null);
  if (!wf) { // 路径对不上就按文件名在 workflows 里找
    const list = await comfyJson('/userdata?dir=workflows&recurse=true', {}, 30000).catch(() => []);
    const hit = (Array.isArray(list) ? list : []).find(x => String(x).includes('七爷-全能-首帧参考音频'));
    if (hit) wf = await tryGet(hit.startsWith('workflows/') ? hit : 'workflows/' + hit).catch(() => null);
  }
  if (!wf || !Array.isArray(wf.nodes)) throw new Error('机器上没找到工作流「七爷-全能-首帧参考音频」，确认 ZEALMAN 面板里这个工作流还在。');
  return wf;
}

// ---- 机器超清放大（SeedVR2 优先）----
// 盘点实证工作流名（2026-12-14 470 个工作流清单）：
// M10 视频高清放大-补帧-SeedVR2 / M05 SeedVR2.5-FlashVSR视频修复放大 / M15 FlashVSR视频超分
const UPSCALE_WORKFLOWS = [
  'M高清放大去水印/M10-视频高清放大-补帧-SeedVR2.json',
  'M高清放大去水印/M05-视频修复-SeedVR2.5-FlashVSR视频修复放大.json',
  'M高清放大去水印/M15-FlashVSR视频超分.json',
  'M超分类/M15-FlashVSR视频超分.json',
];
async function fetchWorkflowByName(name) {
  const tryGet = async (p) => {
    const r = await comfyFetch('/userdata/' + encodeURIComponent(p), {}, 30000);
    if (!r.ok) return null;
    return JSON.parse(await r.text());
  };
  let wf = await tryGet('workflows/' + name).catch(() => null);
  if (!wf) {
    const base = name.split('/').pop().replace(/\.json$/, '');
    const list = await comfyJson('/userdata?dir=workflows&recurse=true', {}, 30000).catch(() => []);
    const hit = (Array.isArray(list) ? list : []).find(x => String(x).includes(base));
    if (hit) wf = await tryGet(hit.startsWith('workflows/') ? hit : 'workflows/' + hit).catch(() => null);
  }
  return wf && Array.isArray(wf.nodes) ? wf : null;
}
function upscaleDims(target, ratio) {
  const short = target === '1440p' ? 1440 : 1080;
  const v = parseRatioM(ratio) || 16 / 9, even = (x) => Math.max(2, Math.round(x / 2) * 2);
  return v >= 1 ? { width: even(short * v), height: short } : { width: short, height: even(short / v) };
}
// 通用注入：视频加载节点换成刚上传的成片；尺寸/倍率类 widget 按目标分辨率写。
// 真机工作流节点名未逐一核对，注入不到关键项时报错透传、不瞎提交。
function injectUpscale(prompt, { videoName, target, ratio }) {
  const dims = upscaleDims(target, ratio);
  const scale = +(dims.height / ((parseRatioM(ratio) || 1) < 1 ? 1344 : 768)).toFixed(3);
  let loaderHit = 0, sizeHit = 0;
  for (const node of Object.values(prompt)) {
    const ct = node.class_type || '', inp = node.inputs || {};
    if (/LoadVideo|VHS_LoadVideo|LoadImage|VideoLoader/i.test(ct)) {
      for (const k of ['video', 'file', 'path', 'image', 'filename']) if (k in inp) { inp[k] = videoName; loaderHit++; }
    }
    const sizeNode = /seedvr|flashvsr|upscal|resize|vsr/i.test(ct);
    for (const k of Object.keys(inp)) {
      if (typeof inp[k] !== 'number') continue;
      if (/^(width|target_width|out_width|output_width)$/i.test(k) && sizeNode) { inp[k] = dims.width; sizeHit++; }
      else if (/^(height|target_height|out_height|output_height)$/i.test(k) && sizeNode) { inp[k] = dims.height; sizeHit++; }
      else if (/^(resolution|max_resolution|target_resolution|short_side)$/i.test(k) && sizeNode) { inp[k] = Math.min(dims.width, dims.height); sizeHit++; }
      else if (/^(scale|scale_by|upscale_by|factor|upscale_factor)$/i.test(k) && sizeNode) { inp[k] = scale; sizeHit++; }
    }
    // 字符串型分辨率档位（如 "1080p"/"1440p"）
    for (const k of Object.keys(inp)) if (typeof inp[k] === 'string' && /^\d{3,4}p$/i.test(inp[k]) && /resol|size/i.test(k)) { inp[k] = target; sizeHit++; }
  }
  if (!loaderHit) throw new Error('超清工作流里没找到视频加载节点（LoadVideo 类），注入不了成片，已停超清（原版保留）。真机验收时把工作流名发我对节点。');
  return { dims, scale, loaderHit, sizeHit };
}
async function runMachineUpscale({ rel, target, ratio, projectId, nodeId, send }) {
  const startedAt = Date.now();
  send(`超清放大到 ${target}：上传成片到机器…`);
  const videoName = await comfyUpload(path.join(assetsDir(), rel), '成片');
  let wf = null, wfName = '';
  for (const name of UPSCALE_WORKFLOWS) { wf = await fetchWorkflowByName(name); if (wf) { wfName = name; break; } }
  if (!wf) throw new Error('机器上没找到超清工作流（试过 ' + UPSCALE_WORKFLOWS.join('、') + '），原版保留。');
  send(`超清放大到 ${target}：用工作流 ${wfName.split('/').pop()}…`);
  const classes = [...(wf.nodes || []).map(n => n.type), 'LoadImage', 'LoadVideo'];
  const objectInfo = await fetchObjectInfo(classes);
  const { prompt, warnings } = convertWorkflow(wf, objectInfo);
  const inj = injectUpscale(prompt, { videoName, target, ratio });
  fillRequiredDefaults(prompt, objectInfo, warnings);
  if (process.env.CANVAS_DEBUG_PROMPT) fs.writeFileSync(process.env.CANVAS_DEBUG_PROMPT.replace(/(\.json)?$/, '-upscale.json'), JSON.stringify({ prompt, warnings, inj, wfName }, null, 2));
  const sub = await comfyJson('/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt, client_id: 'canvas-desktop' }) }, 60000);
  const promptId = sub.prompt_id;
  if (!promptId) throw new Error('超清提交后没拿到任务号：' + JSON.stringify(sub).slice(0, 400));
  const file = await comfyWaitResult(promptId, send, startedAt, 30 * 60 * 1000, `超清放大 ${target} 中`);
  send(`超清 ${target} 完成，下载中…`);
  const upRel = await comfyDownloadOutput(file, projectId, nodeId, '-up' + target.replace('p', ''));
  const sec = (Date.now() - startedAt) / 1000;
  return { taskId: promptId, rel: upRel, label: '超清' + target, workflow: wfName,
    usage: { amount: +(sec / 3600 * AUTODL_RATE).toFixed(3), currency: '元（超清机器时长约）' } };
}
async function fetchObjectInfo(classes) {
  const out = {};
  await Promise.all([...new Set(classes)].map(async (c) => {
    try { const j = await comfyJson('/object_info/' + encodeURIComponent(c), {}, 30000); if (j && j[c]) out[c] = j[c]; } catch {}
  }));
  return out;
}
const WIDGET_TYPES = new Set(['STRING', 'INT', 'FLOAT', 'BOOLEAN', 'COMBO', 'COMFY_DYNAMICCOMBO_V3']);
function inputSpecParts(spec) {
  if (Array.isArray(spec)) return { type: spec[0], options: (spec[1] && typeof spec[1] === 'object') ? spec[1] : {} };
  return { type: spec, options: {} };
}
function isWidgetSpec(spec) {
  const { type } = inputSpecParts(spec);
  return Array.isArray(type) || (typeof type === 'string' && WIDGET_TYPES.has(type));
}
function comboOptions(spec) {
  const { type, options } = inputSpecParts(spec);
  if (Array.isArray(type)) return type.filter(v => typeof v === 'string');
  if (type === 'COMBO' && Array.isArray(options.options)) return options.options.filter(v => typeof v === 'string');
  if (type === 'COMFY_DYNAMICCOMBO_V3' && Array.isArray(options.options))
    return options.options.map(o => (o && typeof o.key === 'string') ? o.key : '').filter(Boolean);
  return null;
}
const enumToken = (x) => String(x).trim().toLowerCase().split(/\s*[—–\-（(:：]\s*/)[0]?.trim() ?? '';
function repairEnumValue(nodeType, inputName, value, spec, warnings) {
  const options = comboOptions(spec);
  if (!options || !options.length || typeof value !== 'string' || options.includes(value)) return value;
  const token = enumToken(value);
  const candidates = [...new Set(options.filter(o => enumToken(o) === token ||
    o.toLowerCase().startsWith(value.trim().toLowerCase()) || value.trim().toLowerCase().startsWith(o.toLowerCase())))];
  let fixed = candidates.length === 1 ? candidates[0] : null;
  if (!fixed) {
    const def = inputSpecParts(spec).options.default;
    const looksLikeFiles = options.some(o => /\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i.test(o));
    if (!looksLikeFiles && typeof def === 'string' && options.includes(def)) fixed = def;
  }
  if (!fixed) {
    warnings.push(`节点 ${nodeType} 枚举 ${inputName} 原值「${value}」不在合法列表 [${options.join(', ')}] 且无法唯一匹配，保持原值提交（ComfyUI 会报错）`);
    return value;
  }
  warnings.push(`节点 ${nodeType} 枚举 ${inputName}「${value}」修正为「${fixed}」（合法列表：${options.join(', ')}）`);
  return fixed;
}
// litegraph 工作流 JSON -> ComfyUI API prompt（object_info 驱动，语义对齐云端实证版）：
// widgets_values 游标对每个 widget 输入都推进（连线占位也占一格），
// control_after_generate / image_upload / audio_upload 各多占一格；
// 枚举按 token 唯一匹配或默认值修正；bypass 节点透传、muted 断开、
// Set/Get/Reroute/Primitive 解析；查不到类型且有输出连线的节点报错不瞎提交。
function convertWorkflow(wf, objectInfo) {
  const warnings = [];
  const uiNodes = (wf.nodes || []).filter(n => n && typeof n === 'object');
  const byId = new Map(uiNodes.map(n => [n.id, n]));
  const subgraphTypes = new Set(((wf.definitions?.subgraphs) || []).map(sg => sg?.id).filter(x => typeof x === 'string'));
  const linkById = new Map();
  for (const l of wf.links || []) {
    if (Array.isArray(l) && typeof l[0] === 'number') linkById.set(l[0], { from: Number(l[1]), fromSlot: Number(l[2]) });
    else if (l && typeof l.id === 'number') linkById.set(l.id, { from: Number(l.origin_id), fromSlot: Number(l.origin_slot) });
  }
  const setNodeByName = new Map();
  for (const n of uiNodes) if (n.type === 'SetNode') {
    const name = (n.widgets_values || [])[0];
    if (typeof name === 'string') setNodeByName.set(name, n);
  }
  const resolveSource = (fromId, fromSlot, depth = 0) => {
    if (depth > 24) return null;
    const node = byId.get(fromId);
    if (!node || node.mode === 2) return null;
    const follow = (input) => {
      if (!input || typeof input.link !== 'number') return null;
      const link = linkById.get(input.link);
      return link ? resolveSource(link.from, link.fromSlot, depth + 1) : null;
    };
    if (node.type === 'Reroute') return follow((node.inputs || [])[0]);
    if (node.type === 'GetNode') {
      const name = (node.widgets_values || [])[0];
      const setter = typeof name === 'string' ? setNodeByName.get(name) : undefined;
      return setter ? follow((setter.inputs || [])[0]) : null;
    }
    if (node.mode === 4) {
      const outType = (node.outputs || [])[fromSlot]?.type;
      const inputs = node.inputs || [];
      return follow(inputs.find(i => i.type === outType && typeof i.link === 'number') ?? inputs.find(i => typeof i.link === 'number'));
    }
    return [String(node.id), fromSlot];
  };
  const prompt = {};
  const unsupported = [];
  for (const node of uiNodes) {
    if (node.mode === 2 || node.mode === 4) continue;
    if (['Note', 'MarkdownNote', 'Reroute', 'SetNode', 'GetNode'].includes(node.type)) continue;
    if (subgraphTypes.has(node.type)) { unsupported.push(`子图节点「${node.title ?? node.type}」`); continue; }
    const title = node.title ?? (typeof node.properties?.['Node name for S&R'] === 'string' ? node.properties['Node name for S&R'] : undefined);
    if (node.type === 'PrimitiveNode') {
      const value = (node.widgets_values || [])[0];
      const cls = typeof value === 'boolean' ? 'PrimitiveBoolean' : typeof value === 'number' && Number.isInteger(value) ? 'PrimitiveInt' : typeof value === 'number' ? 'PrimitiveFloat' : 'PrimitiveStringMultiline';
      prompt[String(node.id)] = { class_type: cls, inputs: { value: value ?? '' }, ...(title ? { _meta: { title } } : {}) };
      continue;
    }
    const spec = objectInfo[node.type];
    if (!spec) {
      const linkedOut = (node.outputs || []).some(o => Array.isArray(o.links) && o.links.length > 0);
      if (linkedOut) unsupported.push(`节点类型 ${node.type}（ComfyUI 里查不到，插件可能没装）`);
      else warnings.push(`跳过了无关节点 ${node.type}`);
      continue;
    }
    const inputs = {};
    const linkedNames = new Set();
    for (const input of node.inputs || []) {
      if (typeof input.link !== 'number') continue;
      const link = linkById.get(input.link);
      if (!link) continue;
      const source = resolveSource(link.from, link.fromSlot);
      if (source) { inputs[input.name] = source; linkedNames.add(input.name); }
      else warnings.push(`节点 ${node.type} 输入 ${input.name} 连着已静音/缺失节点，已断开`);
    }
    const specs = [...Object.entries(spec.input?.required || {}), ...Object.entries(spec.input?.optional || {})];
    const widgetValues = node.widgets_values;
    if (widgetValues && typeof widgetValues === 'object' && !Array.isArray(widgetValues)) {
      for (const [name, sp] of specs) {
        if (linkedNames.has(name) || !isWidgetSpec(sp)) continue;
        if (name in widgetValues) inputs[name] = repairEnumValue(node.type, name, widgetValues[name], sp, warnings);
      }
    } else {
      const values = Array.isArray(widgetValues) ? widgetValues : [];
      let cursor = 0;
      for (const [name, sp] of specs) {
        if (!isWidgetSpec(sp)) continue;
        const { options } = inputSpecParts(sp);
        if (!linkedNames.has(name)) {
          if (cursor < values.length) inputs[name] = repairEnumValue(node.type, name, values[cursor], sp, warnings);
          else if (options.default !== undefined) inputs[name] = options.default;
        }
        cursor += 1; // 连线占位的 widget 在 widgets_values 里也占一格，必须推进否则后面全错位
        if (options.control_after_generate === true) cursor += 1;
        if (options.image_upload === true || options.audio_upload === true || options.video_upload === true) cursor += 1;
      }
    }
    prompt[String(node.id)] = { class_type: node.type, inputs, ...(title ? { _meta: { title } } : {}) };
  }
  if (unsupported.length)
    throw new Error(`工作流里有当前转换器处理不了的节点：${[...new Set(unsupported)].join('、')}。请在 ComfyUI 里展开子图/补装插件后另存，再提交；没有假装提交。`);
  if (!Object.keys(prompt).length) throw new Error('工作流转换后一个可用节点都没有，无法提交。');
  return { prompt, warnings };
}
// 提交前全工作流必填兜底：object_info 里 required 的 widget 输入若缺失
// （模板 widgets_values 比插件新版少一格、或注入误删），按规格默认值补，
// 没默认值时枚举取 auto/match/original/768/1024 档或首项，数值取 min 与 1024 之间合理值。
// 连线型必填缺失无法臆造，收集后报错停提交，不让 ComfyUI 400 才发现。
function fillRequiredDefaults(prompt, objectInfo, warnings) {
  const missingLinks = [];
  for (const [id, node] of Object.entries(prompt)) {
    const spec = objectInfo[node.class_type];
    if (!spec) continue;
    node.inputs = node.inputs || {};
    for (const [name, sp] of Object.entries(spec.input?.required || {})) {
      if (name in node.inputs && node.inputs[name] !== undefined && node.inputs[name] !== null) continue;
      if (!isWidgetSpec(sp)) { missingLinks.push(`${node.class_type}#${id}.${name}`); continue; }
      const { type, options } = inputSpecParts(sp);
      let v = options.default;
      if (v === undefined) {
        const opts = comboOptions(sp);
        if (opts && opts.length)
          v = opts.find(o => /^(auto|match|original|same)/i.test(o)) || opts.find(o => /768|1024/.test(o)) || opts[0];
        else if (type === 'BOOLEAN') v = false;
        else if (type === 'STRING') v = '';
        else if (type === 'INT' || type === 'FLOAT') {
          const lo = typeof options.min === 'number' ? options.min : 0;
          const hi = typeof options.max === 'number' ? options.max : Infinity;
          v = /size|width|height|resolution/i.test(name) ? Math.min(Math.max(1024, lo), hi) : lo;
          if (type === 'INT') v = Math.round(v);
        }
      }
      if (v !== undefined) {
        node.inputs[name] = v;
        warnings.push(`节点 ${node.class_type}#${id} 必填 ${name} 缺失，已补默认值 ${JSON.stringify(v)}`);
      } else missingLinks.push(`${node.class_type}#${id}.${name}`);
    }
  }
  if (missingLinks.length)
    throw new Error('工作流有必填输入没接上，已停提交（不瞎猜连线）：' + missingLinks.join('、') + '。在 ComfyUI 里打开工作流补齐后另存再跑。');
}
function pruneUnlinkedLoadNodes(prompt) {
  const referenced = new Set();
  for (const node of Object.values(prompt))
    for (const v of Object.values(node.inputs || {}))
      if (Array.isArray(v) && typeof v[0] === 'string') referenced.add(v[0]);
  let pruned = 0;
  for (const [id, node] of Object.entries(prompt))
    if ((node.class_type === 'LoadImage' || node.class_type === 'LoadAudio') && !referenced.has(id)) { delete prompt[id]; pruned++; }
  return pruned;
}
function injectH3(prompt, { promptText, seconds, ratio, imageNames, audioNames, objectInfo = {} }) {
  const condIds = Object.keys(prompt).filter(id => prompt[id].class_type === 'MiniMaxH3AudioConditioningT8');
  if (!condIds.length) throw new Error('工作流里没有 MiniMaxH3AudioConditioningT8 节点，不是预期的 H3 工作流，已停提交。');
  let nextId = Math.max(900000, ...Object.keys(prompt).map(Number)) + 1;
  const imgNodeIds = imageNames.map(name => { const id = String(nextId++); prompt[id] = { class_type: 'LoadImage', inputs: { image: name } }; return id; });
  const audNodeIds = audioNames.map(name => { const id = String(nextId++); prompt[id] = { class_type: 'LoadAudio', inputs: { audio: name } }; return id; });
  const frames = Math.max(5, 5 + 17 * Math.round((Math.round(seconds * 24) - 5) / 17)); // 吸附 17n+5 网格
  // 一采 = 宽高面积最小的那路（或标题带一采），first_frame 只接一采（云端实证）
  const area = (id) => { const i = prompt[id].inputs; return (typeof i.width === 'number' && typeof i.height === 'number') ? i.width * i.height : Infinity; };
  const rank = (id) => { const t = prompt[id]._meta?.title || ''; return /一采|stage\s*1/i.test(t) ? 0 : /二采|stage\s*2/i.test(t) ? 2 : 1; };
  const baseId = [...condIds].sort((a, b) => rank(a) - rank(b) || area(a) - area(b))[0];
  // 宽高方向按比例纠正（v1.19.1 真机实证）：高清 Conditioning 模板 640x1120 竖屏、
  // learned latent 1120x640 横屏，shape 转置生成中失败。旧代码只在 width/height
  // 是数字时比较交换；连线到 Primitive/手动尺寸/upscaler 输出时是数组，比较不成立。
  // 现解析连线后的实际数值，方向与比例不符就交换 width/height 入口本身
  // （数字、Primitive 连线、upscaler 输出连线三种形态都成立），并连带纠正
  // 上游手动尺寸节点自身的宽高（报错原话：不要维护第二套手动尺寸）。
  const [ra, rb] = String(ratio || '16:9').split(':').map(Number);
  const wantLandscape = ra > rb, wantPortrait = rb > ra;
  const numVal = (v) => {
    if (typeof v === 'number') return v;
    if (Array.isArray(v)) {
      const src = prompt[String(v[0])];
      if (src && /^Primitive(Int|Float)$/.test(src.class_type) && typeof src.inputs?.value === 'number')
        return src.inputs.value;
    }
    return null;
  };
  const dimsOf = (inp) => ({ w: numVal(inp?.width), h: numVal(inp?.height) });
  const mismatched = ({ w, h }) => w != null && h != null && w !== h &&
    ((wantLandscape && h > w) || (wantPortrait && w > h));
  const swappedNodes = new Set();
  const fixPair = (inp) => {
    if (!inp || !('width' in inp) || !('height' in inp)) return false;
    if (!mismatched(dimsOf(inp))) return false;
    [inp.width, inp.height] = [inp.height, inp.width];
    return true;
  };
  // 上游手动尺寸/upscaler/latent 节点：数字宽高方向不符先纠正，
  // 这样 Conditioning 连它的 width/height 输出时拿到的是对的方向。
  for (const [id, node] of Object.entries(prompt)) {
    if (condIds.includes(id)) continue;
    if (/conditioning|latent|upscal|resize|size/i.test(node.class_type || '') && fixPair(node.inputs))
      swappedNodes.add(id);
  }
  for (const id of condIds) {
    const inp = prompt[id].inputs;
    // width/height 连到同一上游节点但接反了输出口（width 接 height 口）：交换连线，
    // 等于按报错要求把 upscaler 的 width/height 输出直连对位。
    if (Array.isArray(inp.width) && Array.isArray(inp.height) && String(inp.width[0]) === String(inp.height[0])) {
      const src = prompt[String(inp.width[0])];
      const names = objectInfo[src?.class_type]?.output_name || [];
      const wn = String(names[inp.width[1]] || ''), hn = String(names[inp.height[1]] || '');
      if (/height/i.test(wn) && /width/i.test(hn)) { [inp.width, inp.height] = [inp.height, inp.width]; swappedNodes.add(id); }
      // 上游是手动尺寸节点且还没纠正过（类名不在上面名单里）：纠正它本身
      else if (src && !swappedNodes.has(String(inp.width[0])) && fixPair(src.inputs)) swappedNodes.add(String(inp.width[0]));
    }
    if (fixPair(inp)) swappedNodes.add(id);
  }
  // 两颗 Conditioning 尺寸互为转置时与一采对齐到完全一致（shape 必须 identical）
  const baseDims = dimsOf(prompt[baseId].inputs);
  if (baseDims.w != null && baseDims.h != null) {
    for (const id of condIds) {
      if (id === baseId) continue;
      const d = dimsOf(prompt[id].inputs);
      if (d.w === baseDims.h && d.h === baseDims.w && d.w !== d.h) {
        const inp = prompt[id].inputs;
        [inp.width, inp.height] = [inp.height, inp.width];
        swappedNodes.add(id);
      }
    }
  }
  for (const id of condIds) {
    const inp = prompt[id].inputs;
    inp.prompt = promptText;
    inp.length = frames;
    if ('strict_prompt_tags' in inp) inp.strict_prompt_tags = true;
    // 清旧参考槽：只清带编号的槽位。ref_image_size 这类参数名不是槽位，
    // 旧正则 /^ref_(image|audio|video)(_|$)/ 把它误删，真机报 required_input_missing（v1.19.0 G01 实证）
    for (const k of Object.keys(inp))
      if (/^ref_(images|audios|videos|video_audios)\.ref_(image|audio|video|video_audio)_\d+$/.test(k) ||
          /^ref_(image|audio|video|video_audio)_\d+$/.test(k) ||
          ['drive_audio', 'final_audio', 'last_frame', 'first_frame'].includes(k)) delete inp[k];
    imgNodeIds.forEach((nid, i) => { inp[`ref_images.ref_image_${i}`] = [nid, 0]; });
    audNodeIds.forEach((nid, i) => { inp[`ref_audios.ref_audio_${i}`] = [nid, 0]; });
    if (audNodeIds.length && inp.audio_mode === 'lock_source') inp.audio_mode = 'reference_only';
  }
  // 烧字幕防线（#177 G02 实证）：工作流模板若带字幕/文字叠加开关，默认关死。
  // 扫全部节点 inputs，键名含 subtitle/caption/burn_text/text_overlay 的
  // 布尔置 false、枚举 on/enable 置 off；没有这类开关则无操作（模型自发烧字幕靠预检黄标+防字幕句）。
  const subtitleOff = [];
  for (const [id, node] of Object.entries(prompt)) {
    for (const [k, v] of Object.entries(node.inputs || {})) {
      if (!/subtitle|caption|burn.?text|text.?overlay|overlay.?text/i.test(k)) continue;
      if (v === true) { node.inputs[k] = false; subtitleOff.push(id + '.' + k); }
      else if (typeof v === 'string' && /^(on|enable|enabled|true)$/i.test(v)) { node.inputs[k] = 'off'; subtitleOff.push(id + '.' + k); }
    }
  }
  if (imgNodeIds.length) prompt[baseId].inputs.first_frame = [imgNodeIds[0], 0];
  const pruned = pruneUnlinkedLoadNodes(prompt);
  return { condIds, frames, baseId, pruned, swappedNodes: [...swappedNodes], condDims: Object.fromEntries(condIds.map(id => [id, dimsOf(prompt[id].inputs)])), subtitleOff };
}
async function comfyUpload(absPath, label) {
  const buf = fs.readFileSync(absPath);
  const name = 'canvas-' + Date.now() + '-' + path.basename(absPath).replace(/[^\w.\-一-龥]/g, '_');
  const form = new FormData();
  form.append('image', new Blob([buf], { type: mimeOf(name) }), name);
  form.append('type', 'input');
  form.append('overwrite', 'true');
  const r = await comfyFetch('/upload/image', { method: 'POST', body: form }, 120000);
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  if (!r.ok || !j?.name) throw new Error(`${label} 上传到机器失败（HTTP ${r.status}）：${text.slice(0, 400)}`);
  return j.subfolder ? j.subfolder + '/' + j.name : j.name;
}
async function comfyQueueInfo() {
  const q = await comfyJson('/queue', {}, 15000);
  return { running: (q.queue_running || []).length, pending: (q.queue_pending || []).length };
}
async function comfyWaitResult(promptId, send, startedAt, timeoutMs = 30 * 60 * 1000, label = '机器生成中', extRe = /\.(mp4|webm|mov|mkv)$/i, kindLabel = '视频') {
  const deadline = startedAt + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(5000);
    const h = await comfyJson('/history/' + encodeURIComponent(promptId), {}, 30000).catch(() => null);
    const entry = h && h[promptId];
    if (entry) {
      const status = entry.status || {};
      if (status.status_str === 'error') {
        const msgs = (status.messages || []).filter(m => m[0] === 'execution_error').map(m => m[1]?.exception_message || '').join(' ');
        throw new Error(label.replace(/中$/, '') + '失败：' + (msgs || JSON.stringify(status).slice(0, 600)));
      }
      if (status.completed || status.status_str === 'success') {
        for (const out of Object.values(entry.outputs || {})) {
          for (const key of ['videos', 'gifs', 'images', 'audio', 'audios', 'files']) {
            const f = (out[key] || []).find(x => extRe.test(x.filename || ''));
            if (f) return f;
          }
        }
        throw new Error('机器任务完成但输出里没找到' + kindLabel + '文件：' + JSON.stringify(entry.outputs || {}).slice(0, 400));
      }
    }
    const el = Math.floor((Date.now() - startedAt) / 1000);
    // 查本发在 ComfyUI 队列的真实位置：排队前面几发 / 已在跑。无百分比数据不编。
    let qNote = '';
    try {
      const q = await comfyJson('/queue', {}, 15000);
      const run = q.queue_running || [], pen = q.queue_pending || [];
      const inRun = run.some(x => Array.isArray(x) && x[1] === promptId);
      const penIdx = pen.findIndex(x => Array.isArray(x) && x[1] === promptId);
      if (penIdx >= 0) qNote = `，机器排队中（前面 ${run.length + penIdx} 发）`;
      else if (inRun) qNote = '，机器正在跑本发' + (pen.length ? `（后面还有 ${pen.length} 发排队）` : '');
      else if (pen.length) qNote = `，队列还有 ${pen.length} 发排队`;
    } catch {}
    send(`${label}… 已用 ${Math.floor(el / 60)}分${String(el % 60).padStart(2, '0')}秒${qNote}`);
  }
  const err = new Error(`${label.replace(/中$/, '')}超过 ${timeoutMs / 60000} 分钟未完成（任务号 ${promptId}），可点「重新查询」再查一次。机器还在计费，查完记得关机。`);
  err.taskId = promptId; throw err;
}
async function comfyDownloadOutput(file, projectId, nodeId, suffix = '') {
  const qs = new URLSearchParams({ filename: file.filename, type: file.type || 'output', subfolder: file.subfolder || '' });
  const r = await comfyFetch('/view?' + qs, {}, 180000);
  if (!r.ok) throw new Error('成片从机器下载失败 HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  const dir = path.join(assetsDir(), projectId);
  fs.mkdirSync(dir, { recursive: true });
  const name = nodeId + '-machine' + suffix + '-' + Date.now() + path.extname(file.filename || '.mp4');
  fs.writeFileSync(path.join(dir, name), buf);
  return path.join(projectId, name);
}

// ---- 机器生图（Qwen-Image）/ Fish 配音：共用工作流提交 ----
// 盘点实证工作流名（2026-12-14）：A01 文生图-Qwen2512 / B03 编辑-Qwen2511单双三图编辑V2 /
// N02 单人声音克隆FishAudioS2pro。盘点清单里没有专用扩图(outpaint)工作流，
// 扩图由前端垫边到目标比例 + Qwen 编辑补边实现（见 renderer padImageForOutpaint）。
const IMAGE_T2I_WORKFLOWS = ['A图像-Qwen生成/A01-文生图-Qwen2512高清放大.json','A图像类/A01-文生图-Qwen2512高清放大.json','A图像-Qwen生成/A10-文生图-Qwen-Nunchaku加速.json'];
const IMAGE_EDIT_WORKFLOWS = ['B图像-Qwen编辑/B03-编辑-Qwen2511单双三图编辑V2.json','B图像-Qwen编辑/B02-编辑-Qwen2511单双三图编辑.json','B图像-Qwen编辑/B20-Qwen-Image-2.1-Turbo高速编辑版.json','B图像-Qwen编辑/B01-编辑-Qwen编辑合集.json'];
const FISH_WORKFLOWS = ['N声音生成-音乐生成-声音克隆/N02-单人声音克隆FishAudioS2pro.json','N声音类/N02-单人声音克隆FishAudioS2pro.json'];
async function requireMachineReady() {
  const view = await refreshMachine();
  if (view.status !== 'running') throw new Error(`机器没开机（当前状态 ${view.status}）。点顶栏「开机」后再生成——画布不会自动开机计费。`);
  if (!view.comfyReady) throw new Error('机器运行中但 ComfyUI 还没就绪，等一两分钟再点生成。');
  return view;
}
async function runMachineWorkflow({ candidates, inject, send, label, extRe, kindLabel, projectId, nodeId, suffix }) {
  const startedAt = Date.now();
  const q0 = await comfyQueueInfo().catch(() => ({ running: 0, pending: 0 }));
  if (q0.running || q0.pending) send(`队列里已有 ${q0.running} 发在跑、${q0.pending} 发排队，本发排在后面（不清队列）…`);
  let wf = null, wfName = '';
  for (const name of candidates) { wf = await fetchWorkflowByName(name); if (wf) { wfName = name; break; } }
  if (!wf) throw new Error('机器上没找到工作流（试过 ' + candidates.join('、') + '），确认 ZEALMAN 面板里还在。');
  send(`${label}：用工作流 ${wfName.split('/').pop()}…`);
  const classes = [...(wf.nodes || []).map(n => n.type), 'LoadImage', 'LoadAudio'];
  const objectInfo = await fetchObjectInfo(classes);
  const { prompt, warnings } = convertWorkflow(wf, objectInfo);
  const inj = inject(prompt);
  fillRequiredDefaults(prompt, objectInfo, warnings);
  if (process.env.CANVAS_DEBUG_PROMPT) fs.writeFileSync(process.env.CANVAS_DEBUG_PROMPT.replace(/(\.json)?$/, suffix + '.json'), JSON.stringify({ prompt, warnings, inj, wfName }, null, 2));
  send(`${label}：提交到机器队列…`);
  const sub = await comfyJson('/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt, client_id: 'canvas-desktop' }) }, 60000);
  const promptId = sub.prompt_id;
  if (!promptId) throw new Error('提交后没拿到任务号：' + JSON.stringify(sub).slice(0, 400));
  const file = await comfyWaitResult(promptId, send, startedAt, 30 * 60 * 1000, label + '中', extRe, kindLabel);
  send(`${label}完成，下载中…`);
  const rel = await comfyDownloadOutput(file, projectId, nodeId, suffix);
  const sec = (Date.now() - startedAt) / 1000;
  return { taskId: promptId, rel, workflow: wfName, usage: { amount: +(sec / 3600 * AUTODL_RATE).toFixed(3), currency: '元（机器时长约，整机开机费另计）' } };
}
function imageDims(ratio, size) {
  const long = size === '2048' ? 2048 : size === '1024' ? 1024 : 1536;
  const [a, b] = String(ratio || '16:9').split(':').map(Number);
  if (!a || !b) return { width: long, height: Math.round(long * 9 / 16) };
  if (a >= b) return { width: long, height: Math.round(long * b / a / 16) * 16 };
  return { width: Math.round(long * a / b / 16) * 16, height: long };
}
// 通用注入：正向提示词写进文本编码节点（跳过 negative），参考图换 LoadImage，
// 尺寸写 EmptyLatent/Qwen 类节点的 width/height，seed 随机。
function injectImage(prompt, { promptText, imageNames, ratio, size }) {
  const dims = imageDims(ratio, size);
  let textHit = 0, imgHit = 0, sizeHit = 0;
  const loaders = Object.values(prompt).filter(n => /LoadImage/i.test(n.class_type || ''));
  loaders.forEach((n, i) => { if (imageNames[i]) { n.inputs.image = imageNames[i]; imgHit++; } });
  if (imageNames.length && !loaders.length) throw new Error('生图工作流里没找到 LoadImage 节点，参考图注入不了，已停提交。真机验收时把工作流名发我对节点。');
  for (const node of Object.values(prompt)) {
    const ct = node.class_type || '', inp = node.inputs || {};
    const isText = /CLIPTextEncode|TextEncode|Prompt/i.test(ct);
    for (const k of ['text', 'prompt', 'positive', 'instruction']) {
      if (typeof inp[k] === 'string' && (isText || k !== 'text')) {
        if (/negative/i.test(ct) || /negative/i.test(k)) continue;
        if (!textHit || (inp[k].length > 0 && textHit === 1 && /qwen/i.test(ct))) { inp[k] = promptText; textHit++; }
      }
    }
    if (/EmptyLatent|EmptySD3Latent|Qwen|Latent/i.test(ct)) {
      if (typeof inp.width === 'number') { inp.width = dims.width; sizeHit++; }
      if (typeof inp.height === 'number') { inp.height = dims.height; sizeHit++; }
    }
    if (typeof inp.seed === 'number') inp.seed = Math.floor(Math.random() * 2 ** 31);
    if (typeof inp.noise_seed === 'number') inp.noise_seed = Math.floor(Math.random() * 2 ** 31);
  }
  if (!textHit) throw new Error('生图工作流里没找到提示词文本节点，注入不了，已停提交。真机验收时把工作流名发我对节点。');
  return { dims, textHit, imgHit, sizeHit };
}
ipcMain.handle('autodl:imageGenerate', async (e, job) => {
  const send = (msg) => { try { e.sender.send('gen:progress', { nodeId: job.nodeId, msg }); } catch {} };
  await requireMachineReady();
  const imageNames = [];
  for (let i = 0; i < (job.images || []).length; i++) { send(`上传参考图${i + 1}到机器…`); imageNames.push(await comfyUpload(path.join(assetsDir(), job.images[i]), `参考图${i + 1}`)); }
  const edit = imageNames.length > 0;
  return runMachineWorkflow({
    candidates: edit ? IMAGE_EDIT_WORKFLOWS : IMAGE_T2I_WORKFLOWS,
    inject: (p) => injectImage(p, { promptText: job.prompt, imageNames, ratio: job.ratio, size: job.size }),
    send, label: job.mode === 'outpaint' ? '机器扩图' : edit ? '机器参考图编辑' : '机器文生图',
    extRe: /\.(png|jpg|jpeg|webp)$/i, kindLabel: '图片', projectId: job.projectId, nodeId: job.nodeId, suffix: '-img',
  });
});
// 前端垫边图/九宫格导出等 dataURL 落盘为素材
ipcMain.handle('asset:saveDataUrl', async (_e, { dataUrl, projectId, nodeId, suffix }) => {
  const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(dataUrl || '');
  if (!m) throw new Error('图片数据格式不对');
  const dir = path.join(assetsDir(), projectId || '_misc');
  fs.mkdirSync(dir, { recursive: true });
  const name = (nodeId || 'img') + (suffix || '') + '-' + Date.now() + '.' + (m[1] === 'jpeg' ? 'jpg' : 'png');
  fs.writeFileSync(path.join(dir, name), Buffer.from(m[2], 'base64'));
  return { rel: path.join(projectId || '_misc', name) };
});


// Fish 克隆注入：台词写进 FishS2 节点 text，参考声换 LoadAudio；
// 参考文本类字段（ref_text/prompt_text）不覆盖，避免把台词写进参考转写。
function injectFish(prompt, { text, audioName }) {
  let textHit = 0, audHit = 0;
  for (const node of Object.values(prompt)) {
    const ct = node.class_type || '', inp = node.inputs || {};
    if (/LoadAudio/i.test(ct) && audioName) { inp.audio = audioName; audHit++; }
    if (/Fish/i.test(ct)) {
      for (const k of ['text', 'tts_text', 'input_text']) if (typeof inp[k] === 'string') { inp[k] = text; textHit++; }
    }
  }
  if (!textHit) { // 兜底：非参考转写的长文本字段
    for (const node of Object.values(prompt)) {
      const inp = node.inputs || {};
      for (const k of Object.keys(inp)) if (k === 'text' && typeof inp[k] === 'string' && !/ref/i.test(node.class_type || '')) { inp[k] = text; textHit++; }
    }
  }
  if (!textHit) throw new Error('Fish 工作流里没找到台词文本节点，注入不了，已停提交。真机验收时把工作流名发我对节点。');
  if (audioName && !audHit) throw new Error('Fish 工作流里没找到 LoadAudio 节点，参考声注入不了，已停提交。真机验收时把工作流名发我对节点。');
  return { textHit, audHit };
}
ipcMain.handle('autodl:fishGenerate', async (e, job) => {
  const send = (msg) => { try { e.sender.send('gen:progress', { nodeId: job.nodeId, msg }); } catch {} };
  await requireMachineReady();
  let audioName = '';
  if (job.refAudio) { send('上传参考声到机器…'); audioName = await comfyUpload(path.join(assetsDir(), job.refAudio), '参考声'); }
  return runMachineWorkflow({
    candidates: FISH_WORKFLOWS,
    inject: (p) => injectFish(p, { text: job.text, audioName }),
    send, label: 'Fish 克隆配音', extRe: /\.(mp3|wav|flac|m4a|ogg)$/i, kindLabel: '音频',
    projectId: job.projectId, nodeId: job.nodeId, suffix: '-fish',
  });
});

ipcMain.handle('autodl:generate', async (e, job) => {
  const send = (msg) => { try { e.sender.send('gen:progress', { nodeId: job.nodeId, msg }); } catch {} };
  const view = await refreshMachine();
  if (view.status !== 'running') throw new Error(`机器没开机（当前状态 ${view.status}）。点顶栏「开机」后再生成——画布不会自动开机计费。`);
  if (!view.comfyReady) throw new Error('机器运行中但 ComfyUI 还没就绪，等一两分钟再点生成。');
  const startedAt = Date.now();
  const q0 = await comfyQueueInfo().catch(() => ({ running: 0, pending: 0 }));
  if (q0.running || q0.pending) send(`队列里已有 ${q0.running} 发在跑、${q0.pending} 发排队，本发排在后面（不清队列）…`);
  const imageNames = [];
  for (let i = 0; i < job.images.length; i++) { send(`上传图${i + 1}到机器…`); imageNames.push(await comfyUpload(path.join(assetsDir(), job.images[i]), `图${i + 1}`)); }
  const audioNames = [];
  for (let i = 0; i < job.audios.length; i++) { send(`上传 Audio${i + 1}到机器…`); audioNames.push(await comfyUpload(path.join(assetsDir(), job.audios[i]), `Audio${i + 1}`)); }
  send('读取机器工作流…');
  const { wf, label: wfLabel } = await fetchH3Workflow(job.machineWorkflow);
  send('机器工作流：' + wfLabel + '…');
  const classes = [...(wf.nodes || []).map(n => n.type), 'LoadImage', 'LoadAudio'];
  const objectInfo = await fetchObjectInfo(classes);
  const { prompt, warnings } = convertWorkflow(wf, objectInfo);
  const { frames } = injectH3(prompt, { promptText: job.prompt, seconds: job.seconds, ratio: job.ratio, imageNames, audioNames, objectInfo });
  fillRequiredDefaults(prompt, objectInfo, warnings);
  if (process.env.CANVAS_DEBUG_PROMPT) fs.writeFileSync(process.env.CANVAS_DEBUG_PROMPT, JSON.stringify({ prompt, warnings, frames }, null, 2));
  send('提交到机器队列…');
  const sub = await comfyJson('/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt, client_id: 'canvas-desktop' }) }, 60000);
  const promptId = sub.prompt_id;
  if (!promptId) throw new Error('提交后没拿到任务号：' + JSON.stringify(sub).slice(0, 400));
  send(`已提交机器，任务号 ${promptId}，生成中…`);
  const file = await comfyWaitResult(promptId, send, startedAt);
  send('从机器下载成片…');
  const rel = await comfyDownloadOutput(file, job.projectId, job.nodeId);
  const genSec = (Date.now() - startedAt) / 1000;
  const out = { taskId: promptId, rel, workflow: wfLabel, usage: { amount: +(genSec / 3600 * AUTODL_RATE).toFixed(3), currency: '元（机器时长约，整机开机费另计）' } };
  // 生成后超清：失败不丢原版，错误原文带回前端提示
  if (['1080p', '1440p'].includes(job.upscale)) {
    try { out.upscale = await runMachineUpscale({ rel, target: job.upscale, ratio: job.ratio, projectId: job.projectId, nodeId: job.nodeId, send }); }
    catch (e) { out.upscaleError = e.message || String(e); }
  }
  return out;
});
// 成片手动超分：任意来源成片（真真文戏/通用版/机器）满意后再放大。
// 走机器 SeedVR2（M10 优先，同生成后超清注入）；机器没开机只提示，绝不自动开机。
ipcMain.handle('autodl:upscale', async (e, job) => {
  const send = (msg) => { try { e.sender.send('gen:progress', { nodeId: job.nodeId, msg }); } catch {} };
  if (!['1080p', '1440p'].includes(job.target)) throw new Error('超分目标只能选 1080p 或 1440p。');
  const abs = path.resolve(assetsDir(), job.rel || '');
  if (!abs.startsWith(path.resolve(assetsDir()) + path.sep) || !fs.existsSync(abs))
    throw new Error('要超分的成片文件不存在（可能已被删除），原版历史记录保留。');
  await requireMachineReady(); // 没开机/未就绪在这里报错提示点顶栏开机，不自动开机计费
  const q0 = await comfyQueueInfo().catch(() => ({ running: 0, pending: 0 }));
  if (q0.running || q0.pending) send(`队列里已有 ${q0.running} 发在跑、${q0.pending} 发排队，本发超分排在后面（不清队列）…`);
  return runMachineUpscale({ rel: job.rel, target: job.target, ratio: job.ratio || '16:9', projectId: job.projectId, nodeId: job.nodeId, send });
});
ipcMain.handle('autodl:requery', async (_e, job) => {
  const view = await refreshMachine();
  if (view.status !== 'running' || !view.comfyReady) throw new Error(`机器当前状态 ${view.status}${view.status === 'running' ? '（ComfyUI 未就绪）' : ''}，查不了任务。开机后先等 ComfyUI 就绪。`);
  const h = await comfyJson('/history/' + encodeURIComponent(job.taskId), {}, 30000);
  const entry = h && h[job.taskId];
  if (!entry) {
    const q = await comfyQueueInfo().catch(() => null);
    return { done: false, status: q ? `队列中（在跑 ${q.running}、排队 ${q.pending}）` : '未查到（可能还在队列）' };
  }
  const status = entry.status || {};
  if (status.status_str === 'error') throw new Error('机器生成失败：' + JSON.stringify(status.messages || status).slice(0, 600));
  if (status.completed || status.status_str === 'success') {
    for (const out of Object.values(entry.outputs || {})) {
      for (const key of ['videos', 'gifs', 'images']) {
        const f = (out[key] || []).find(x => /\.(mp4|webm|mov|mkv)$/i.test(x.filename || ''));
        if (f) return { done: true, taskId: job.taskId, rel: await comfyDownloadOutput(f, job.projectId, job.nodeId), usage: null };
      }
    }
    throw new Error('任务完成但输出里没找到视频文件');
  }
  return { done: false, status: status.status_str || '生成中' };
});
