// 引导加载器（稳定层，热更新不替换它）：
// 启动时看用户数据目录的版本指针 app-version.json，
// 有已下载校验过的新版代码目录就加载那份 main.js，否则加载安装包内代码。
// 新版代码加载抛错时自动回滚指针并加载上一版/安装包版，不让应用打不开。
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

if (process.env.CANVAS_USERDATA) {
  try { app.setPath('userData', process.env.CANVAS_USERDATA); } catch {}
}
const userData = app.getPath('userData');
const pointerFile = path.join(userData, 'app-version.json');

function readPointer() {
  try { return JSON.parse(fs.readFileSync(pointerFile, 'utf8')); } catch { return {}; }
}
function writePointer(p) {
  try {
    fs.mkdirSync(userData, { recursive: true });
    const tmp = pointerFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(p, null, 2));
    fs.renameSync(tmp, pointerFile);
  } catch {}
}
function versionDir(v) { return path.join(userData, 'versions', String(v)); }
function validVersion(v) {
  if (!v || !/^\d+\.\d+\.\d+$/.test(String(v))) return false;
  const dir = versionDir(v);
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (pkg.version !== v) return false;
    return ['main.js', 'preload.js', path.join('renderer', 'index.html')]
      .every(f => fs.existsSync(path.join(dir, f)));
  } catch { return false; }
}
function bundledVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version; }
  catch { return app.getVersion(); }
}

const pointer = readPointer();
let loaded = null; // 实际加载的热更新版本号，null=安装包内代码
if (validVersion(pointer.current)) {
  try {
    require(path.join(versionDir(pointer.current), 'main.js'));
    loaded = pointer.current;
  } catch (e) {
    // 新版启动失败：回滚指针到上一版（上一版也无效则回安装包版）
    const prev = validVersion(pointer.previous) ? pointer.previous : null;
    writePointer({ current: prev, previous: null, bootError: String(e && e.message || e), bootErrorVersion: pointer.current, at: new Date().toISOString() });
    if (prev) {
      try { require(path.join(versionDir(prev), 'main.js')); loaded = prev; }
      catch { loaded = null; }
    }
    if (!loaded) require(path.join(__dirname, 'main.js'));
  }
} else {
  require(path.join(__dirname, 'main.js'));
}
global.__canvasBoot = { loadedVersion: loaded, bundledVersion: bundledVersion() };
