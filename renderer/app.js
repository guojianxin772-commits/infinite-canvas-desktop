const $ = (s) => document.querySelector(s);
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
let data = null, proj = null, selId = null, settings = { zzaiKeySet: false };
let selIds = new Set(); // 多选集合，selId 为主选中（生成器跟它）
let clipboard = null, pasteSeq = 0; // 画布内部剪贴板 {nodes, edges}
let view = { x: 60, y: 40, k: 1 };
let zTop = 1;
const assetCache = {};
const KIND_LABEL = { text: '文本', image: '图片', video: '视频', audio: '音频' };
// 模型与预估单价（人民币/秒）。文戏 768p ¥0.024/秒、1088p ¥0.056/秒
// 为真真日志实测约数，其余档位按标价比例推算；通用版实测约
// ¥0.041/秒（12 秒约 ¥0.49，一口价不分分辨率）。预估仅供参考，
// 实扣以任务 usage 为准。
const MODELS = {
  wenxi: { label: '真真 H3 文戏', minSec: 5, res: ['480p', '704p', '768p', '928p', '1088p', '1440p', '2160p'],
    rates: { '480p': 0.0153, '704p': 0.0228, '768p': 0.024, '928p': 0.0400, '1088p': 0.056, '1440p': 0.0681, '2160p': 0.0866 } },
  max: { label: '真真 H3 通用版', minSec: 3, res: ['480p', '608p', '768p', '896p', '1088p', '1280p', '1440p'],
    rates: { '480p': 0.041, '608p': 0.041, '768p': 0.041, '896p': 0.041, '1088p': 0.041, '1280p': 0.041, '1440p': 0.041 } },
  // 机器 H3：AutoDL 纯算力 ¥1.88/小时开机费，768p 双采（1344x768）
  autodl: { label: '机器 H3（AutoDL）', minSec: 5, res: ['768p'], rates: { '768p': 0 } },
};
const modelOf = (n) => MODELS[n.model] || MODELS.wenxi;
// v1.19.0 五项新功能独立开关（prefs，默认全开；封面/环境音旧默认不动）：
// preflightGate 预检总闸 / review 成片审片 / tailFrame 尾帧串镜 /
// budgetGate 预算闸 / skillWork 技能包真干活。设置里逐项可关。
function featOn(key) { try { return prefs()['feat_' + key] !== false; } catch { return true; } }

// ---- 正在生成任务登记表（v1.20.0）：顶栏常驻指示+任务面板 ----
// 状态只来自真实生成流程与 gen:progress 回报；百分比只在回报里带真实进度时显示，不编。
const genTasks = new Map(); // nodeId -> {nodeId,title,projectId,channel,status,stage,percent,startedAt,endedAt}
const fmtTaskElapsed = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return Math.floor(s / 60) + '分' + String(s % 60).padStart(2, '0') + '秒'; };
function taskUpsert(n, channel, status, stage) {
  if (!n) return;
  const old = genTasks.get(n.id);
  genTasks.set(n.id, { nodeId: n.id, title: n.title || '未命名', projectId: proj ? proj.id : '',
    channel: channel || (old && old.channel) || '', status, stage: stage || (old && old.stage) || '',
    percent: old && status === 'running' ? old.percent : null,
    startedAt: status === 'running' && old && old.status === 'queued' ? Date.now() : (old && old.status !== 'done' && old.status !== 'failed' ? old.startedAt : Date.now()),
    endedAt: 0 });
  renderTasks();
}
const taskQueue = (n, channel) => taskUpsert(n, channel, 'queued', '排队等待');
const taskStart = (n, channel) => taskUpsert(n, channel, 'running', '提交中…');
function taskFinish(n, ok, msg) {
  if (!n || !genTasks.has(n.id)) return;
  const t = genTasks.get(n.id);
  t.status = ok ? 'done' : 'failed'; t.stage = msg || (ok ? '完成' : '失败'); t.endedAt = Date.now(); t.percent = ok ? 100 : t.percent;
  // 只留最近 20 条已结束
  const ended = [...genTasks.values()].filter(x => x.status === 'done' || x.status === 'failed').sort((x, y) => y.endedAt - x.endedAt);
  ended.slice(20).forEach(x => genTasks.delete(x.nodeId));
  renderTasks();
}
function renderTasks() {
  const btn = document.getElementById('taskBtn'); if (!btn) return;
  const on = featOn('taskPanel');
  btn.style.display = on ? '' : 'none';
  const panel = document.getElementById('taskPanel');
  if (!on) { if (panel) panel.classList.add('hidden'); return; }
  const all = [...genTasks.values()];
  const running = all.filter(t => t.status === 'running'), queued = all.filter(t => t.status === 'queued');
  btn.classList.toggle('busy', running.length + queued.length > 0);
  btn.textContent = running.length || queued.length
    ? `⏳ 生成中 ${running.length} 段${queued.length ? ' · 排队 ' + queued.length : ''}${running[0] ? ' · ' + running[0].title + ' ' + fmtTaskElapsed(Date.now() - running[0].startedAt) : ''}`
    : '任务';
  if (!panel || panel.classList.contains('hidden')) return;
  const done = all.filter(t => t.status === 'done').length, failed = all.filter(t => t.status === 'failed').length;
  document.getElementById('taskSummary').textContent = `进行中 ${running.length} · 排队 ${queued.length} · 刚完成 ${done} · 失败 ${failed}`;
  const order = { running: 0, queued: 1, failed: 2, done: 3 };
  const rows = all.sort((x, y) => order[x.status] - order[y.status] || (y.endedAt || y.startedAt) - (x.endedAt || x.startedAt));
  const box = document.getElementById('taskRows');
  box.innerHTML = rows.length ? '' : '<div class="histEmpty">还没有生成任务。点任意一段「生成」或批量生成，这里实时显示。</div>';
  const badge = { running: '生成中', queued: '排队', done: '完成', failed: '失败' };
  for (const t of rows) {
    const row = document.createElement('div');
    row.className = 'taskRow ' + t.status; row.title = '点此定位到节点';
    const elapsed = fmtTaskElapsed((t.endedAt || Date.now()) - t.startedAt);
    row.innerHTML = `<span class="taskBadge">${badge[t.status]}</span><b>${esc(t.title)}</b> <span style="color:#aaa">${esc(t.channel)}</span>` +
      `<div class="tMeta">${t.status === 'queued' ? '排队等待 · 已等 ' + elapsed : '已耗时 ' + elapsed}${t.percent != null && t.status === 'running' ? ' · 进度 ' + t.percent + '%' : ''}${t.stage ? ' · ' + esc(t.stage) : ''}</div>` +
      (t.percent != null && t.status === 'running' ? `<div class="taskBar"><i style="width:${t.percent}%"></i></div>` : '');
    row.addEventListener('click', () => {
      panel.classList.add('hidden');
      if (t.projectId && proj && t.projectId !== proj.id) {
        const p = data.projects.find(x => x.id === t.projectId);
        if (p) { proj = p; data.activeId = p.id; selId = null; selIds = new Set(); save(); render(); }
      }
      const n = nodeById(t.nodeId); if (n) focusNode(n); else toast('节点已不在当前画布');
    });
    box.appendChild(row);
  }
}
setInterval(renderTasks, 1000);

function toast(msg, ms = 4200) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.add('hidden'), ms);
}
// Electron 不支持 window.prompt()（调用直接抛错），输入/确认一律走自绘弹窗
function askText(title, initial = '') {
  return new Promise((resolve) => {
    const box = $('#askBox'), input = $('#askInput');
    $('#askTitle').textContent = title;
    input.value = initial; input.classList.remove('hidden');
    box.classList.remove('hidden');
    setTimeout(() => { input.focus(); input.select(); }, 0);
    const done = (v) => { box.classList.add('hidden'); cleanup(); resolve(v); };
    const ok = () => done(input.value.trim() || null);
    const cancel = () => done(null);
    const key = (e) => { if (e.key === 'Enter') ok(); else if (e.key === 'Escape') cancel(); };
    function cleanup() {
      $('#askOk').removeEventListener('click', ok);
      $('#askCancel').removeEventListener('click', cancel);
      input.removeEventListener('keydown', key);
    }
    $('#askOk').addEventListener('click', ok);
    $('#askCancel').addEventListener('click', cancel);
    input.addEventListener('keydown', key);
  });
}
function askConfirm(text) {
  return new Promise((resolve) => {
    const box = $('#askBox');
    $('#askTitle').textContent = text;
    $('#askInput').classList.add('hidden');
    box.classList.remove('hidden');
    const done = (v) => { box.classList.add('hidden'); cleanup(); resolve(v); };
    const ok = () => done(true), cancel = () => done(false);
    function cleanup() {
      $('#askOk').removeEventListener('click', ok);
      $('#askCancel').removeEventListener('click', cancel);
    }
    $('#askOk').addEventListener('click', ok);
    $('#askCancel').addEventListener('click', cancel);
  });
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => window.api.saveData(data), 250);
  scheduleHistoryCommit();
}

// ---- 撤销/重做（Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y）----
// 快照式：所有变更最终都走 save()，在 save 时对比快照统一捕获，
// 节点增删改、连线、移动、粘贴、导入、占位填入、生成器参数全覆盖，
// 不用逐个操作埋点。连续输入（打字/拖动）400ms 内合并为一步。
// 快照排除：视图缩放平移、生成中状态、账本、偏好（撤销不该动这些）。
const HIST_MAX = 50;
let undoStack = [], redoStack = [], histLast = null, histTimer = null, histRestoring = false;
function histSnapshot() {
  if (!data) return null;
  const clone = JSON.parse(JSON.stringify({ projects: data.projects, activeId: data.activeId, subjects: data.subjects || [] }));
  for (const pr of clone.projects) {
    delete pr.view;
    for (const n of pr.nodes) { delete n.generating; delete n.status; }
  }
  return JSON.stringify(clone);
}
function scheduleHistoryCommit() {
  if (histRestoring || !data || histLast === null) return;
  clearTimeout(histTimer);
  histTimer = setTimeout(commitHistory, 400);
}
function commitHistory() {
  clearTimeout(histTimer); histTimer = null;
  if (histRestoring || !data || histLast === null) return;
  const cur = histSnapshot();
  if (cur === histLast) return;
  undoStack.push(histLast);
  if (undoStack.length > HIST_MAX) undoStack.shift();
  redoStack = [];
  histLast = cur;
  renderUndoButtons();
}
function renderUndoButtons() {
  const u = $('#undoBtn'), r = $('#redoBtn');
  if (!u || !r) return;
  u.disabled = !undoStack.length;
  r.disabled = !redoStack.length;
  u.title = undoStack.length ? `撤销上一步（Ctrl+Z，还可撤 ${undoStack.length} 步）` : '没有可撤销的操作（Ctrl+Z）';
  r.title = redoStack.length ? `重做（Ctrl+Shift+Z / Ctrl+Y，还可重做 ${redoStack.length} 步）` : '没有可重做的操作（Ctrl+Shift+Z）';
}
function applySnapshot(snap) {
  const obj = JSON.parse(snap);
  const views = {};
  for (const pr of data.projects) views[pr.id] = pr.view;
  data.projects = obj.projects;
  data.activeId = obj.activeId;
  data.subjects = obj.subjects;
  for (const pr of data.projects) {
    pr.view = views[pr.id] || pr.view || { x: 60, y: 40, k: 1 };
    pr.nodes.forEach(n => { n.generating = false; if (!('status' in n)) n.status = ''; ensureHistory(n); });
  }
  proj = data.projects.find(p => p.id === data.activeId) || data.projects[0];
  data.activeId = proj.id;
  selIds = new Set([...selIds].filter(id => proj.nodes.some(n => n.id === id)));
  if (!proj.nodes.some(n => n.id === selId)) selId = [...selIds][0] || null;
  histLast = histSnapshot();
}
async function doUndo() {
  commitHistory(); // 先把未合并的当前变更入栈，保证能撤回它
  if (!undoStack.length) { toast('没有可撤销的操作了'); return; }
  redoStack.push(histSnapshot());
  const snap = undoStack.pop();
  histRestoring = true;
  applySnapshot(snap);
  histRestoring = false;
  save(); renderUndoButtons();
  await render(); renderGenerator();
  toast(`已撤销（还可撤 ${undoStack.length} 步，Ctrl+Shift+Z 重做）`, 2200);
}
async function doRedo() {
  commitHistory();
  if (!redoStack.length) { toast('没有可重做的操作了'); return; }
  undoStack.push(histSnapshot());
  if (undoStack.length > HIST_MAX) undoStack.shift();
  const snap = redoStack.pop();
  histRestoring = true;
  applySnapshot(snap);
  histRestoring = false;
  save(); renderUndoButtons();
  await render(); renderGenerator();
  toast(`已重做（还可重做 ${redoStack.length} 步）`, 2200);
}
function newProject(name) {
  const p = { id: uid(), name: name || '我的第一条故事', nodes: [], edges: [], view: { x: 60, y: 40, k: 1 } };
  const t = addNode(p, 'text', 80, 80, '故事一句话');
  t.body = '在这里写故事和分镜。\n\n流程：首帧图 → 定版板 → 参考声，连到视频节点，提示词写好点生成。';
  addNode(p, 'video', 520, 80, 'G01 生成段');
  return p;
}
function addNode(p, kind, x, y, title) {
  const n = { id: uid(), kind, x, y, title: title || KIND_LABEL[kind], body: '', prompt: '', rel: '', fileName: '', duration: 0, refOrder: [], seconds: 14, ratio: '16:9', resolution: '768p', model: 'wenxi', upscale: 'off', status: '', taskId: '', history: [], currentId: '' };
  p.nodes.push(n); return n;
}
async function assetUrl(rel) {
  if (!rel) return '';
  if (!assetCache[rel]) assetCache[rel] = 'file:///' + (await window.api.assetAbs(rel)).replace(/\\/g, '/');
  return assetCache[rel];
}
const nodeById = (id) => proj.nodes.find(n => n.id === id);

// ---- 生成历史（抽卡对比）----
// n.history: [{id, rel, at, seconds, taskId}] 旧→新；n.currentId 指向当前版，
// n.rel 始终镜像当前版文件（下载/播放走 rel）。旧数据无 history 时，
// 现有 rel 自动成为第 1 版。
function ensureHistory(n) {
  if (!n || !['video','image','audio'].includes(n.kind)) return n;
  if (!Array.isArray(n.history)) n.history = [];
  if (n.rel && !n.history.some(h => h.rel === n.rel))
    n.history.push({ id: uid(), rel: n.rel, at: 0, seconds: n.seconds || 0, taskId: n.taskId || '' });
  n.history.forEach((h, i) => { if (!h.ver) h.ver = i + 1; }); // 版本号稳定，删版不重排
  if (!n.history.some(h => h.id === n.currentId)) {
    const cur = n.history.find(h => h.rel === n.rel) || n.history[n.history.length - 1];
    n.currentId = cur ? cur.id : '';
  }
  const cur = n.history.find(h => h.id === n.currentId);
  n.rel = cur ? cur.rel : '';
  return n;
}
function addHistory(n, rel, meta = {}) {
  ensureHistory(n);
  const entry = { id: uid(), ver: Math.max(0, ...n.history.map(h => h.ver || 0)) + 1, rel, at: Date.now(), seconds: meta.seconds || n.seconds || 0, taskId: meta.taskId || '', label: meta.label || '' };
  n.history.push(entry);
  n.currentId = entry.id; n.rel = rel; n.duration = 0;
  return entry;
}
function setCurrentVersion(n, entryId) {
  const e = (n.history || []).find(h => h.id === entryId);
  if (!e) return false;
  n.currentId = e.id; n.rel = e.rel; n.duration = 0;
  delete assetCache[e.rel];
  return true;
}
// 某素材文件被多少处引用（副本节点与原节点共用文件，删版前先数引用）
function relRefCount(rel) {
  let c = 0;
  for (const pr of data.projects) for (const n of pr.nodes) {
    if (n.rel === rel) c++;
    for (const h of (n.history || [])) if (h.rel === rel) c++;
  }
  return c;
}

let renderSeq = 0;
// 节点内容签名：这些字段不变就复用已有 DOM（含 video/audio/img 元素本身），
// 只原地更新位置/选中/状态。旧版每次 render 全量销毁重建，生成进度刷新时
// 已生成的片子节点 video 被重建、重新加载元数据，跟着转黑圈（2026-12-19 SEV 报）。
// status/x/y/选中不进签名——它们原地更新，不值得重建媒体元素。
function nodeSig(n) {
  return JSON.stringify([n.kind, n.rel || '', n.title || '', (n.history || []).length,
    n.pipe || '', n.kind === 'text' ? (n.body || '') : '', !!n.generating, n.pendingTaskId || '',
    n.pipeData?.handoffDone || null]);
}
function updateNodeInPlace(el, n) {
  el.className = 'node' + (selIds.has(n.id) ? ' sel' : '') + (n.pipe ? ' pipe pipe-' + n.pipe : '');
  el.style.left = n.x + 'px'; el.style.top = n.y + 'px';
  const card = el.querySelector('.card');
  let st = card?.querySelector(':scope > .status');
  if (n.status) {
    if (!st && card) { st = document.createElement('div'); st.className = 'status'; card.appendChild(st); }
    if (st && st.textContent !== n.status) st.textContent = n.status;
  } else if (st) st.remove();
}
async function render() {
  // 键控复用渲染：内容签名未变的节点复用原 DOM（video 不重置 src、不重载、
  // 播放进度/已加载首帧都保留），只有新节点/内容变的节点才新建；
  // 顺序没变时不移动任何元素（移动 video 也可能触发重载）。序号守卫防并发交错。
  const seq = ++renderSeq;
  const sel = $('#projectSel');
  sel.innerHTML = data.projects.map(p => `<option value="${p.id}" ${p.id === proj.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  view = proj.view || view;
  applyView();
  const wrap = $('#nodes');
  const existing = new Map([...wrap.children].map(el => [el.dataset.id, el]));
  const desired = [];
  for (const n of proj.nodes) {
    const old = existing.get(n.id);
    let el;
    if (old && old._nodeRef === n && old._sig === nodeSig(n)) {
      el = old; updateNodeInPlace(el, n);
    } else {
      el = await nodeEl(n);
      if (seq !== renderSeq) return; // 已有更新的渲染，丢弃本次
      el._nodeRef = n; el._sig = nodeSig(n);
    }
    desired.push(el);
  }
  if (seq !== renderSeq) return;
  const keep = new Set(desired);
  for (const el of [...wrap.children]) if (!keep.has(el)) el.remove();
  desired.forEach((el, i) => {
    if (wrap.children[i] !== el) wrap.insertBefore(el, wrap.children[i] || null);
  });
  renderEdges();
  renderGenerator();
}
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function applyView() {
  $('#world').style.transform = `translate(${view.x}px,${view.y}px) scale(${view.k})`;
  $('#canvasWrap').style.backgroundPosition = `${view.x}px ${view.y}px`;
  $('#canvasWrap').style.backgroundSize = `${28 * view.k}px ${28 * view.k}px`;
  $('#zoomLabel').textContent = Math.round(view.k * 100) + '%';
  if (proj) proj.view = view;
  positionGenerator();
}
// 生成器面板贴在选中视频节点正下方（像即梦），随平移/缩放/拖节点同步；
// 节点靠近窗口底部时翻到节点上方，再不够就钳制在窗口内（顶栏下方）不溢出
function positionGenerator() {
  const gen = $('#generator');
  if (!gen || gen.classList.contains('hidden') || !selId) return;
  const el = document.querySelector(`.node[data-id="${CSS.escape(selId)}"]`);
  if (!el) return;
  const sideW = innerWidth <= 1280 ? 200 : 232;
  const bounds = { left: sideW + 8, right: innerWidth - 8, top: 56 + 8, bottom: innerHeight - 62 - 8 };
  const availW = Math.max(320, bounds.right - bounds.left);
  gen.style.width = Math.min(760, availW) + 'px';
  const r = el.getBoundingClientRect();
  const gw = gen.offsetWidth, gh = gen.offsetHeight;
  let left = Math.min(Math.max(r.left, bounds.left), Math.max(bounds.left, bounds.right - gw));
  const below = r.bottom + 10, above = r.top - 10 - gh;
  let top = (below + gh <= bounds.bottom || bounds.bottom - below >= r.top - bounds.top) ? below : above;
  top = Math.min(Math.max(top, bounds.top), Math.max(bounds.top, bounds.bottom - gh));
  gen.style.left = left + 'px';
  gen.style.top = top + 'px';
}
async function nodeEl(n) {
  const el = document.createElement('div');
  el.className = 'node' + (selIds.has(n.id) ? ' sel' : '') + (n.pipe ? ' pipe pipe-' + n.pipe : '');
  el.style.left = n.x + 'px'; el.style.top = n.y + 'px'; el.dataset.id = n.id;
  let inner = '';
  if (n.kind === 'text') inner = `<textarea placeholder="输入文本…">${esc(n.body)}</textarea>` + (n.pipe ? gateBarHtml(n) : '') +
    (n.pipe === 'storyboard' ? '<div class="pipeOps"><button class="pipeToVideo">转生成节点</button></div>' : '') +
    (n.pipe === 'character' ? '<div class="pipeOps"><button class="pipeBind">绑主体库/建定版板占位</button></div>' : '') +
    (n.pipe === 'scene' ? '<div class="pipeOps"><button class="pipeMaster">建母版占位</button></div>' : '');
  else if (n.rel && n.kind === 'image') inner = `<img src="${await assetUrl(n.rel)}" draggable="false">`;
  else if (n.rel && n.kind === 'video') inner = `<video src="${await assetUrl(n.rel)}#t=0.1" controls preload="metadata" playsinline draggable="false"></video>`;
  // 音频用自定义播放条：原生 controls 占满整卡且拖动会触发浏览器原生拖放（拖出副本），
  // 自定义后只有播放钮/进度条是控件区，卡身其余位置都能拖节点。
  else if (n.rel && n.kind === 'audio') inner = `<div class="audioPlayer"><button class="aPlay" title="播放/暂停">▶</button><input class="aSeek" type="range" min="0" max="1000" value="0" title="进度"><span class="aTime">0:00 / 0:00</span><audio src="${await assetUrl(n.rel)}" preload="metadata" draggable="false"></audio></div>`;
  else inner = `<div class="empty">把${KIND_LABEL[n.kind]}文件拖到这里<br>或拖进画布${n.kind === 'video' && !n.generating ? `<br><button class="recoverBtn" title="生成成功但没回填时，粘真真任务号把成片找回，不重新生成、不扣费">${n.pendingTaskId ? '重新查询找回成片' : '找回已生成（粘任务号）'}</button>` : ''}</div>`;
  el.innerHTML = `
    <div class="ntitle"><span>${{ text: 'T', image: '▦', video: '▶', audio: '∿' }[n.kind]}</span>
      <span class="t" title="双击改名">${esc(n.title)}</span>
      ${['video','image','audio'].includes(n.kind) && (n.history || []).length ? `<button class="hist" title="生成历史：抽卡对比">历史 ${n.history.length}版</button>` : ''}
      ${n.rel ? '<button class="dl">下载</button>' : ''}
      <button class="moreBtn" title="更多：本地去字幕 / 截尾帧→下一段 / 删除">更多 ⋯</button></div>
    <div class="card">${inner}${n.status ? `<div class="status">${esc(n.status)}</div>` : ''}</div>
    <div class="port in">+</div><div class="port out">+</div>`;
  // 拖动：整个节点都能拖（标题+卡片主体），只有输入框/按钮/端口/播放控件区不拖
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.shiftKey) { toggleSelect(n.id); return; } // Shift 加选/减选，不拖动
    if (!selIds.has(n.id)) select(n.id); else { selId = n.id; renderGenerator(); }
    el.style.zIndex = ++zTop;
    if (e.target.closest('button, textarea, input, select, .port')) return;
    const media = e.target.closest('video');
    if (media && e.clientY > media.getBoundingClientRect().bottom - 44) return; // 视频底部播放控件区留给控件
    const sx = e.clientX, sy = e.clientY;
    const group = proj.nodes.filter(x => selIds.has(x.id)).map(x => ({ x, ox: x.x, oy: x.y }));
    let dragging = false;
    const move = (ev) => {
      if (!dragging && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return;
      if (!dragging) { dragging = true; el.classList.add('dragging'); getSelection()?.removeAllRanges(); }
      ev.preventDefault();
      const dx = (ev.clientX - sx) / view.k, dy = (ev.clientY - sy) / view.k;
      for (const g of group) {
        g.x.x = g.ox + dx; g.x.y = g.oy + dy;
        const gel = document.querySelector(`.node[data-id="${g.x.id}"]`);
        if (gel) { gel.style.left = g.x.x + 'px'; gel.style.top = g.x.y + 'px'; }
      }
      renderEdges(); positionGenerator();
    };
    const up = () => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
      el.classList.remove('dragging');
      if (dragging) save();
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  });
  el.querySelector('.t').addEventListener('dblclick', async () => {
    const name = await askText('节点名称', n.title);
    if (name) { n.title = name; save(); render(); }
  });
  const histBtn = el.querySelector('.hist');
  if (histBtn) histBtn.addEventListener('click', () => openHistory(n.id));
  // 次要操作收进「更多」菜单，标题条只留历史/下载，按钮横排不折行
  el.querySelector('.moreBtn').addEventListener('click', (e) => {
    showMenu(e.clientX, e.clientY, [
      ...(n.kind === 'video' && n.rel && featOn('localSubtitle')
        ? [{ label: '本地去字幕（不连 AutoDL）', fn: () => openSubtitlePanel(n) }] : []),
      ...(n.kind === 'video' && n.rel && featOn('tailFrame')
        ? [{ label: '截尾帧→下一段（串镜）', fn: () => tailFrameToNext(n) }] : []),
      { label: '删除节点', fn: () => deleteNode(n.id) },
    ]);
  });
  const recoverBtn = el.querySelector('.recoverBtn');
  if (recoverBtn) recoverBtn.addEventListener('click', () => { select(n.id); doRequery(); });
  const dl = el.querySelector('.dl');
  if (dl) dl.addEventListener('click', async () => {
    const r = await window.api.saveAs({ rel: n.rel, title: n.title, projectId: proj.id, projectName: proj.name });
    if (!r.canceled) toast('已保存到 ' + r.path);
  });
  const ta = el.querySelector('textarea');
  if (ta) ta.addEventListener('input', () => { n.body = ta.value; save(); });
  const pBtn = el.querySelector('.pipeToVideo,.pipeBind,.pipeMaster');
  if (pBtn) pBtn.addEventListener('click', () => {
    if (n.pipe === 'storyboard') storyboardToVideo(n);
    else if (n.pipe === 'character') bindCharacterSubject(n);
    else if (n.pipe === 'scene') sceneMasterPlaceholder(n);
  });
  el.querySelectorAll('.gateItem').forEach(b => b.addEventListener('click', () => {
    n.pipeData = n.pipeData || {}; n.pipeData.handoffDone = n.pipeData.handoffDone || {};
    const k = b.dataset.gateKey;
    if (n.pipeData.handoffDone[k]) delete n.pipeData.handoffDone[k]; else n.pipeData.handoffDone[k] = true;
    save(); render(); renderSkillCards();
  }));
  const img = el.querySelector('.card img');
  if (img) img.addEventListener('load', positionGenerator); // 图片加载完节点高度变，面板重新贴位
  const media = el.querySelector('audio,video');
  if (media) media.addEventListener('loadedmetadata', () => {
    if (media.duration && isFinite(media.duration) && Math.abs((n.duration || 0) - media.duration) > 0.1) {
      n.duration = media.duration; save(); renderGenerator();
    }
  });
  // 禁用节点内原生 HTML5 拖拽：拖图片/视频/音频不许拖出副本，节点移动只走 pointer 拖动
  el.addEventListener('dragstart', (e) => e.preventDefault());
  // 自定义音频播放条接线
  const aPlay = el.querySelector('.aPlay'), aSeek = el.querySelector('.aSeek'), aTime = el.querySelector('.aTime');
  if (aPlay && media && media.tagName === 'AUDIO') {
    const fmt = (s) => isFinite(s) ? Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0') : '0:00';
    const sync = () => {
      aPlay.textContent = media.paused ? '▶' : '⏸';
      if (media.duration) aSeek.value = Math.round(media.currentTime / media.duration * 1000);
      aTime.textContent = fmt(media.currentTime) + ' / ' + fmt(media.duration || 0);
    };
    aPlay.addEventListener('click', () => { media.paused ? media.play() : media.pause(); });
    aSeek.addEventListener('input', () => { if (media.duration) media.currentTime = aSeek.value / 1000 * media.duration; });
    for (const ev of ['play', 'pause', 'timeupdate', 'loadedmetadata', 'ended']) media.addEventListener(ev, sync);
    sync();
  }
  // 端口拖连线
  el.querySelector('.port.out').addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    const start = portPos(n, 'out');
    const move = (ev) => drawTemp(start, screenToWorld(ev.clientX, ev.clientY));
    const up = (ev) => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
      $('#edges').querySelector('.temp')?.remove();
      const target = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.node');
      if (target && target.dataset.id !== n.id) {
        const to = nodeById(target.dataset.id);
        if (!proj.edges.some(ed => ed.from === n.id && ed.to === to.id)) {
          proj.edges.push({ id: uid(), from: n.id, to: to.id });
          if (to.kind === 'video' && !to.refOrder.includes(n.id)) to.refOrder.push(n.id);
          save(); render();
        }
      }
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  });
  // 拖文件到节点：素材节点直接覆盖、段节点按类型/文件名匹配挂载素材覆盖（2026-12-20 SEV）
  el.addEventListener('dragover', (e) => {
    if (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes('text/plain')) {
      e.preventDefault(); el.classList.add('dropReplace');
    }
  });
  el.addEventListener('dragleave', () => el.classList.remove('dropReplace'));
  el.addEventListener('drop', async (e) => {
    e.preventDefault(); e.stopPropagation(); el.classList.remove('dropReplace');
    if (!e.dataTransfer.files.length && !(e.dataTransfer.getData('text/plain') || '').startsWith('subject:')) return; // 内部拖拽一律忽略
    const subjId = (e.dataTransfer.getData('text/plain') || '').replace(/^subject:/, '');
    if (subjId && subjects().some(x => x.id === subjId)) {
      if (n.kind === 'video') placeSubject(subjId, null, n);
      else placeSubject(subjId, { x: n.x + 360, y: n.y });
      return;
    }
    await handleNodeDrop(n, [...e.dataTransfer.files]);
  });
  return el;
}
function portPos(n, side) {
  const el = document.querySelector(`.node[data-id="${n.id}"]`);
  const h = el ? el.offsetHeight : 240;
  return { x: n.x + (side === 'out' ? 400 : 0), y: n.y + h / 2 };
}
function edgePath(a, b) {
  const d = Math.max(40, Math.abs(b.x - a.x) / 2);
  return `M ${a.x + 5000} ${a.y + 5000} C ${a.x + d + 5000} ${a.y + 5000}, ${b.x - d + 5000} ${b.y + 5000}, ${b.x + 5000} ${b.y + 5000}`;
}
function renderEdges() {
  // 每条连线 = 发光底层 + 流动虚线层（CSS 动画，方向上游→下游）。
  // 复用已有 DOM 只更新 d/class，拖动/进度刷新时不销毁重建，动画不重启、多连线不卡。
  const svg = $('#edges');
  const seen = new Set();
  for (const ed of proj.edges) {
    const a = nodeById(ed.from), b = nodeById(ed.to);
    if (!a || !b) continue;
    seen.add(ed.id);
    let g = svg.querySelector(`g[data-edge="${ed.id}"]`);
    if (!g) {
      g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      g.dataset.edge = ed.id;
      g.innerHTML = '<path class="edge-glow"/><path class="edge-flow"/>';
      svg.appendChild(g);
    }
    // 选中节点关联连线高亮；正在生成的视频节点入边加速+更亮（数据流入）
    g.setAttribute('class',
      'src-' + a.kind + (selIds.has(ed.from) || selIds.has(ed.to) ? ' sel' : '') + (b.generating ? ' gen' : ''));
    const d = edgePath(portPos(a, 'out'), portPos(b, 'in'));
    g.querySelector('.edge-glow').setAttribute('d', d);
    g.querySelector('.edge-flow').setAttribute('d', d);
  }
  svg.querySelectorAll('g[data-edge]').forEach(g => { if (!seen.has(g.dataset.edge)) g.remove(); });
}
function drawTemp(a, b) {
  let p = $('#edges').querySelector('.temp');
  if (!p) { p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('class', 'temp sel'); $('#edges').appendChild(p); }
  p.setAttribute('d', edgePath(a, b));
}
function screenToWorld(cx, cy) {
  const r = $('#canvasWrap').getBoundingClientRect();
  return { x: (cx - r.left - view.x) / view.k, y: (cy - r.top - view.y) / view.k };
}
function refreshSelClasses() {
  document.querySelectorAll('.node').forEach(el => el.classList.toggle('sel', selIds.has(el.dataset.id)));
  renderEdges(); renderGenerator();
}
function select(id) {
  selId = id; selIds = new Set(id ? [id] : []);
  refreshSelClasses();
}
function toggleSelect(id) {
  if (selIds.has(id)) { selIds.delete(id); if (selId === id) selId = [...selIds].pop() || null; }
  else { selIds.add(id); selId = id; }
  refreshSelClasses();
}
function deleteNode(id) { deleteNodes(new Set([id])); }
function deleteNodes(ids) {
  proj.nodes = proj.nodes.filter(n => !ids.has(n.id));
  proj.edges = proj.edges.filter(e => !ids.has(e.from) && !ids.has(e.to));
  proj.nodes.forEach(n => n.refOrder = (n.refOrder || []).filter(x => !ids.has(x)));
  ids.forEach(id => selIds.delete(id));
  if (!selIds.has(selId)) selId = [...selIds].pop() || null;
  save(); render();
}
// ---- 复制粘贴（画布内部剪贴板）----
// 媒体节点复制引用同一本地素材文件（rel 不变），不重复占盘；生成状态不带过去
function copySelection() {
  const nodes = proj.nodes.filter(n => selIds.has(n.id));
  if (!nodes.length) return false;
  const ids = new Set(nodes.map(n => n.id));
  clipboard = {
    nodes: nodes.map(n => JSON.parse(JSON.stringify(n))),
    edges: proj.edges.filter(e => ids.has(e.from) && ids.has(e.to)).map(e => ({ ...e })),
  };
  pasteSeq = 0;
  toast(`已复制 ${nodes.length} 个节点`);
  return true;
}
function pasteClipboard(at) {
  if (!clipboard || !clipboard.nodes.length) { toast('剪贴板是空的，先选中节点 Ctrl+C 复制'); return; }
  pasteSeq++;
  const minX = Math.min(...clipboard.nodes.map(n => n.x));
  const minY = Math.min(...clipboard.nodes.map(n => n.y));
  const dx = at ? at.x - minX : 40 * pasteSeq;
  const dy = at ? at.y - minY : 40 * pasteSeq;
  const idMap = new Map();
  const newNodes = clipboard.nodes.map(n => {
    const c = JSON.parse(JSON.stringify(n));
    c.id = uid(); idMap.set(n.id, c.id);
    c.x = n.x + dx; c.y = n.y + dy;
    c.title = /副本$/.test(c.title) ? c.title : c.title + ' 副本';
    c.generating = false; c.status = ''; c.taskId = '';
    return c;
  });
  // refOrder 只保留组内引用并换新 id，组外连线不带
  newNodes.forEach(c => c.refOrder = (c.refOrder || []).filter(id => idMap.has(id)).map(id => idMap.get(id)));
  proj.nodes.push(...newNodes);
  for (const e of clipboard.edges)
    proj.edges.push({ id: uid(), from: idMap.get(e.from), to: idMap.get(e.to) });
  selIds = new Set(newNodes.map(n => n.id));
  selId = newNodes[newNodes.length - 1].id;
  save(); render();
  toast(`已粘贴 ${newNodes.length} 个节点`);
}
function duplicateSelection() { if (copySelection()) pasteClipboard(); }
async function importToNode(n, file, opts = {}) {
  const srcPath = window.api.getPathForFile(file);
  if (!srcPath) { toast('拿不到文件路径，请从资源管理器拖文件进来。'); return false; }
  const r = await window.api.importAsset({ srcPath, projectId: proj.id, nodeId: n.id });
  // 覆盖替换走历史版：旧素材留在「历史」里可切回，节点 id/连线/挂载顺序/位置全不动，
  // 生成时 refsOf 读的是节点当前 rel，所以下一次生成自动用新素材。
  if (['video','image','audio'].includes(n.kind)) addHistory(n, r.rel, opts.label ? { label: opts.label } : {});
  else { n.rel = r.rel; n.duration = 0; }
  n.fileName = r.fileName;
  if (!opts.keepTitle && n.title === KIND_LABEL[n.kind]) n.title = r.fileName.replace(/\.[^.]+$/, '');
  delete assetCache[n.rel];
  save(); render();
  return true;
}
// ---- 拖入覆盖（2026-12-20 SEV：新图/参考音频/定版板拖进来直接覆盖原来的）----
// 不弹窗打断；旧版进历史可切回，整步走 save() 快照，Ctrl+Z 可撤销。
async function replaceAsset(n, file) {
  if (kindOfFile(file.name) !== n.kind) return false;
  const had = !!n.rel;
  const ok = await importToNode(n, file, { keepTitle: true, label: had ? '拖入覆盖' : '' });
  return ok ? (had ? 'replaced' : 'filled') : false;
}
// 段节点落点匹配：先按文件名对挂载素材打分（占位/已挂都算），高分唯一或≥90全覆盖；
// 对不上名就填该类型第一个空占位；再没有就覆盖该类型第一个挂载素材（图=图1首帧、声=Audio1）。
function segmentDropTargets(v, file) {
  const kind = kindOfFile(file.name);
  const refs = refsOf(v).filter(r => r.kind === kind);
  if (!refs.length) return [];
  const scored = refs.map(r => ({ r, sc: Math.max(matchScore(nodeKeys(r), file.name), matchScore([r.fileName || ''], file.name)) }))
    .sort((a, b) => b.sc - a.sc);
  if (scored[0].sc >= 60 && (scored.length === 1 || scored[0].sc > scored[1].sc || scored[0].sc >= 90))
    return scored.filter(x => x.sc === scored[0].sc).map(x => x.r);
  const empty = refs.find(r => !r.rel);
  return [empty || refs[0]];
}
async function handleNodeDrop(n, files) {
  const mds = files.filter(f => /\.md$|\.markdown$/i.test(f.name));
  const media = files.filter(f => !mds.includes(f));
  if (mds.length) await handleCanvasDrop(mds, { x: n.x, y: n.y });
  const done = [], rest = [];
  if (n.kind === 'image' || n.kind === 'audio') {
    // 拖到素材节点：第一个同类型文件直接覆盖本节点，其余走画布逻辑（同名覆盖/填占位）
    let usedSelf = false;
    for (const f of media) {
      if (!usedSelf && kindOfFile(f.name) === n.kind) {
        const r = await replaceAsset(n, f);
        if (r) { done.push(`${r === 'replaced' ? '已覆盖' : '已填入'}「${n.title}」← ${f.name}`); usedSelf = true; continue; }
      }
      rest.push(f);
    }
  } else if (n.kind === 'video') {
    // 拖到段节点：视频文件覆盖本段成片；图/音频按类型匹配占位或已挂素材覆盖，不动成片
    for (const f of media) {
      const kind = kindOfFile(f.name);
      if (kind === 'video') {
        const r = await replaceAsset(n, f);
        if (r) done.push(`${r === 'replaced' ? '已覆盖' : '已填入'}「${n.title}」← ${f.name}`); else rest.push(f);
        continue;
      }
      if (kind !== 'image' && kind !== 'audio') { rest.push(f); continue; }
      const targets = segmentDropTargets(n, f);
      if (!targets.length) {
        // 本段还没有该类型挂载：建素材节点挂到本段（连线+refOrder 末尾）
        const a = addNode(proj, kind, n.x - 380, n.y + proj.nodes.filter(x => x.kind === kind).length % 3 * 160);
        if (await importToNode(a, f)) {
          proj.edges.push({ id: uid(), from: a.id, to: n.id });
          if (!n.refOrder.includes(a.id)) n.refOrder.push(a.id);
          save(); render();
          done.push(`已挂到「${n.title}」← ${f.name}`);
        } else { proj.nodes = proj.nodes.filter(x => x.id !== a.id); rest.push(f); }
        continue;
      }
      let any = false;
      for (const t of targets) {
        const r = await replaceAsset(t, f);
        if (r) { done.push(`${r === 'replaced' ? '已覆盖' : '已填入'}「${t.title}」← ${f.name}`); any = true; }
      }
      if (!any) rest.push(f);
    }
  } else rest.push(...media);
  if (rest.length) await handleCanvasDrop(rest, { x: n.x, y: n.y + 520 });
  if (done.length) toast(done.join('；') + '（旧版在节点「历史」里可切回，Ctrl+Z可撤销，下次生成用新素材）', 9000);
}
function kindOfFile(name) {
  const e = name.split('.').pop().toLowerCase();
  if (['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(e)) return 'image';
  if (['mp4', 'mov', 'mkv', 'avi', 'webm'].includes(e)) return 'video';
  if (['mp3', 'wav', 'flac', 'm4a'].includes(e)) return 'audio';
  return 'text';
}

// ---- 生成历史面板 ----
let histNodeId = null;
let compareIds = []; // 勾选对比的版本 id，最多 2 个
function fmtHistTime(at) {
  if (!at) return '旧版（时间未知）';
  const d = new Date(at), pad = (x) => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
async function openHistory(nodeId) {
  const n = nodeById(nodeId);
  if (!n || !['video','image','audio'].includes(n.kind)) return;
  ensureHistory(n);
  histNodeId = nodeId; compareIds = [];
  $('#historyPanel').classList.remove('hidden');
  await renderHistory();
}
function closeHistory() {
  histNodeId = null; compareIds = [];
  $('#historyPanel').classList.add('hidden');
  $('#histCompare').innerHTML = '';
  $('#histCompare').classList.add('hidden');
}
async function renderHistory() {
  const n = nodeById(histNodeId);
  if (!n) { closeHistory(); return; }
  ensureHistory(n);
  $('#histTitle').textContent = `生成历史 · ${n.title}（共 ${n.history.length} 版）`;
  const strip = $('#histStrip');
  strip.innerHTML = '';
  if (!n.history.length) {
    strip.innerHTML = '<div class="histEmpty">还没有生成记录，生成一次后每一版都会留在这里对比。</div>';
    return;
  }
  // 新版在前，方便抽卡看最新
  const entries = n.history.map((h, i) => ({ h, ver: h.ver || i + 1 })).reverse();
  for (const { h, ver } of entries) {
    const isCur = h.id === n.currentId;
    const card = document.createElement('div');
    card.className = 'histCard' + (isCur ? ' cur' : '');
    card.dataset.hid = h.id;
    const url = await assetUrl(h.rel);
    const mediaHtml = n.kind === 'image' ? `<img src="${url}" title="点选切换为当前版" style="width:100%;aspect-ratio:16/9;object-fit:cover;cursor:pointer">`
      : n.kind === 'audio' ? `<audio src="${url}" controls preload="metadata" style="width:100%"></audio><button class="hPick">设为当前版</button>`
      : `<video src="${url}#t=0.1" preload="metadata" muted playsinline title="点选切换为当前版"></video>`;
    card.innerHTML = `
      ${mediaHtml}
      <div class="histMeta"><b>第${ver}版${h.label ? ' · ' + esc(h.label) : ''}</b>${isCur ? '<span class="curBadge">当前版</span>' : ''}
        <span>${fmtHistTime(h.at)}</span><span class="histDur">${h.seconds ? h.seconds + '秒' : ''}</span></div>
      <div class="histOps">
        <label><input type="checkbox" class="cmp" ${compareIds.includes(h.id) ? 'checked' : ''}> 对比</label>
        <button class="hDl">下载</button>
        ${n.kind === 'video' ? `<select class="hUpTarget" title="超分目标"><option value="1440p">1440p</option><option value="1080p">1080p</option></select><button class="hUp" ${n.generating ? 'disabled' : ''}>${n.generating ? '超分中…' : '超分'}</button>` : ''}
        <button class="hDel">删除</button>
      </div>`;
    const vid = card.querySelector('video, audio');
    if (vid) vid.addEventListener('loadedmetadata', () => {
      if (vid.duration && isFinite(vid.duration))
        card.querySelector('.histDur').textContent = vid.duration.toFixed(1) + '秒';
    });
    const pickEl = card.querySelector('video, img, .hPick');
    pickEl.addEventListener('click', async () => {
      if (setCurrentVersion(n, h.id)) {
        save(); await render(); await renderHistory();
        toast(`已切换到第${ver}版，节点上播放的就是这一版`);
      }
    });
    card.querySelector('.cmp').addEventListener('change', async (e) => {
      if (e.target.checked) {
        compareIds.push(h.id);
        if (compareIds.length > 2) compareIds.shift(); // 最多两版，顶掉最早勾的
      } else compareIds = compareIds.filter(x => x !== h.id);
      await renderHistory();
    });
    card.querySelector('.hDl').addEventListener('click', async () => {
      const r = await window.api.saveAs({ rel: h.rel, title: `${n.title}-第${ver}版${h.label ? '-' + h.label : ''}`, projectId: proj.id, projectName: proj.name });
      if (!r.canceled) toast('已保存到 ' + r.path);
    });
    const upBtn = card.querySelector('.hUp');
    if (upBtn) upBtn.addEventListener('click', () => manualUpscale(n, h, ver, card.querySelector('.hUpTarget').value));
    card.querySelector('.hDel').addEventListener('click', async () => {
      if (!(await askConfirm(`删除第${ver}版？文件一并删除，不能恢复。`))) return;
      const wasCurrent = h.id === n.currentId;
      n.history = n.history.filter(x => x.id !== h.id);
      compareIds = compareIds.filter(x => x !== h.id);
      if (wasCurrent) { // 删当前版自动切到最近一版
        const last = n.history[n.history.length - 1];
        n.currentId = last ? last.id : '';
        n.rel = last ? last.rel : '';
        n.duration = 0;
      }
      save();
      // 文件没人引用了才真删（副本节点可能共用同一文件）
      if (relRefCount(h.rel) === 0) {
        try { await window.api.deleteAsset(h.rel); delete assetCache[h.rel]; }
        catch (err) { toast('版本已移除，但文件删除失败：' + (err.message || err), 8000); }
      }
      await render(); await renderHistory();
      toast(`第${ver}版已删除${wasCurrent && n.history.length ? '，已切到最近一版' : ''}`);
    });
    strip.appendChild(card);
  }
  await renderCompare(n);
}
async function renderCompare(n) {
  const box = $('#histCompare');
  const picked = compareIds.map(id => {
    const i = n.history.findIndex(h => h.id === id);
    return i >= 0 ? { h: n.history[i], ver: n.history[i].ver || i + 1 } : null;
  }).filter(Boolean);
  if (picked.length !== 2) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  const tag = n.kind === 'image' ? 'img' : n.kind === 'audio' ? 'audio' : 'video';
  box.innerHTML = `
    <div class="cmpHead"><b>并排对比</b>
      ${n.kind === 'image' ? '' : '<button id="cmpPlay">▶ 同步播放</button><button id="cmpPause">⏸ 同步暂停</button><button id="cmpRestart">↺ 从头同步播</button>'}</div>
    <div class="cmpGrid">${picked.map(({ ver, h }) =>
      `<figure><${tag} ${n.kind === 'image' ? 'style="width:100%"' : 'controls preload="metadata" playsinline'}></${tag}><figcaption>第${ver}版${h.label ? ' · ' + esc(h.label) : ''}</figcaption></figure>`).join('')}
    </div>`;
  const vids = [...box.querySelectorAll('video, audio')];
  const medias = [...box.querySelectorAll(tag)];
  for (let i = 0; i < 2; i++) medias[i].src = await assetUrl(picked[i].h.rel);
  const syncPlay = (restart) => vids.forEach(v => {
    if (restart || v.ended) v.currentTime = 0;
    v.play().catch(() => {});
  });
  if (box.querySelector('#cmpPlay')) {
    box.querySelector('#cmpPlay').onclick = () => syncPlay(false);
    box.querySelector('#cmpRestart').onclick = () => syncPlay(true);
    box.querySelector('#cmpPause').onclick = () => vids.forEach(v => v.pause());
  }
}

// 成片手动超分：生成完满意了再放大（真真文戏/通用版/机器成片都行）。
// 走机器 SeedVR2，超清版回填新历史版本并标注来源版，原版保留；
// 机器没开机只提示点顶栏开机，绝不自动开机；失败透传不丢原版；账本记机器时长。
async function manualUpscale(n, h, ver, target) {
  if (n.generating) { toast('这一段正在生成/超分中，等它跑完再超分'); return; }
  await refreshMachine();
  if (!(machineState.status === 'running' && machineState.comfyReady)) {
    toast(`机器${machineState.status === 'running' ? '运行中但 ComfyUI 还没就绪，等一两分钟' : '没开机'}。超分走机器 SeedVR2，先点顶栏「开机」等变绿再超分——画布不会自动开机计费。`, 10000);
    return;
  }
  if (!(await askConfirm(`把第${ver}版超分到 ${target}？走机器 SeedVR2 放大（¥1.88/小时开机费，约几分钟），超清版存为新一版，原版保留可对比。`))) return;
  n.generating = true; n.status = `超分放大到 ${target}：提交中…`; taskStart(n, '机器超清' + target); save(); render(); renderHistory();
  try {
    const r = await window.api.autodlUpscale({ nodeId: n.id, projectId: proj.id, rel: h.rel, target, ratio: n.ratio || '16:9' });
    const label = `超清${target}·源第${ver}版`;
    addHistory(n, r.rel, { seconds: h.seconds || n.seconds, taskId: r.taskId, label });
    recordLedger(n, 'success', r.usage, r.taskId, '', { model: 'autodl', estimate: 0, resolution: target, nodeTitle: n.title + '（手动' + label + '）' });
    if (r.usage) n.lastUsage = r.usage;
    delete assetCache[n.rel];
    taskFinish(n, true, '完成');
    toast(`超分完成，${label} 已存为第 ${n.history[n.history.length - 1].ver} 版并切为当前版，原版在历史里可对比${r.usage?.amount != null ? `，机器时长约 ¥${r.usage.amount}` : ''}`, 9000);
  } catch (e) { taskFinish(n, false, '失败：' + (e.message || e));
    recordLedger(n, 'failed', null, '', e.message, { model: 'autodl', estimate: 0, resolution: target, nodeTitle: n.title + `（手动超清${target}·源第${ver}版）` });
    toast(`超分失败（原版已保留）：${e.message || e}`, 12000);
  } finally {
    n.generating = false; n.status = ''; save(); render(); renderHistory();
  }
}

// ---- 生成器 ----
function refsOf(videoNode) {
  const incoming = proj.edges.filter(e => e.to === videoNode.id).map(e => e.from);
  const order = (videoNode.refOrder || []).filter(id => incoming.includes(id));
  incoming.forEach(id => { if (!order.includes(id)) order.push(id); });
  videoNode.refOrder = order;
  return order.map(nodeById).filter(Boolean);
}
// 预检：旧项（提示词/数量/音频合计/定义行(Sx)/(Sx)连续/Picture·Audio引用/Key）
// 一直拦；v1.19.0 新增项（挂图挂声占位空缺、绑定S号核对）只在「预检总闸」
// 开关开时拦，关掉恢复旧行为（新增项只在总闸表里标出、不拦生成）。
// items 供预检总闸面板逐项过/毙展示。
function preflight(n, refs) {
  const gateOn = featOn('preflightGate');
  const entries = []; // {msg, isNew}
  const items = [];   // {name, ok, detail, isNew}
  const warns = [];
  const err = (msg, isNew) => entries.push({ msg, isNew: !!isNew });
  const item = (name, ok, detail, isNew) => items.push({ name, ok: !!ok, detail: detail || '', isNew: !!isNew });
  const images = refs.filter(r => r.kind === 'image' && r.rel);
  const audios = refs.filter(r => r.kind === 'audio' && r.rel);
  const prompt = n.prompt || '';
  // 新增：占位空缺位（refs 顺序即图N/AudioN 槽位，空占位也占槽）
  let imgSlot = 0, audSlot = 0;
  const emptyImgs = [], emptyAuds = [];
  for (const r of refs) {
    if (r.kind === 'image') { imgSlot++; if (!r.rel) emptyImgs.push(`图${imgSlot}「${r.title}」`); }
    if (r.kind === 'audio') { audSlot++; if (!r.rel) emptyAuds.push(`Audio${audSlot}「${r.title}」`); }
  }
  emptyImgs.forEach(t => err(`挂图占位未填文件：${t}，把文件拖进画布填入或删掉该占位`, true));
  emptyAuds.forEach(t => err(`挂声占位未填文件：${t}，把参考声拖进画布填入或删掉该占位`, true));
  item('挂图占位', !emptyImgs.length, emptyImgs.length ? emptyImgs.join('、') + ' 未填' : `图 ${images.length} 张已填`, true);
  item('挂声占位', !emptyAuds.length, emptyAuds.length ? emptyAuds.join('、') + ' 未填' : `Audio ${audios.length} 条已填`, true);
  if (!prompt.trim()) err('提示词为空');
  item('提示词', !!prompt.trim(), prompt.trim() ? prompt.trim().length + ' 字' : '为空');
  if (images.length > 9) err(`参考图 ${images.length} 张，最多 9 张`);
  if (audios.length > 3) err(`参考音频 ${audios.length} 条，最多 3 条`);
  item('挂载数量', images.length <= 9 && audios.length <= 3, `图 ${images.length}/9 · Audio ${audios.length}/3`);
  const totalAudio = audios.reduce((s, a) => s + (a.duration || 0), 0);
  if (totalAudio > 15) err(`参考音频合计 ${totalAudio.toFixed(1)} 秒，超过 15 秒上限，先裁短（每条约 7 秒）`);
  else if (audios.length && audios.some(a => !a.duration)) warns.push('有参考音频时长还没读出来，合计秒数待确认');
  item('参考音合计≤15秒', totalAudio <= 15, audios.length ? `合计 ${totalAudio.toFixed(1)} 秒` : '无参考音');
  // 定义行不许有 (Sx)：detailed_description 之前的部分
  const head = prompt.split(/detailed_description/i)[0];
  const defBad = /\(S\d+\)/.test(head);
  if (defBad) err('定义行里出现了 (Sx)，会被解析成多余说话人，删掉，定义里用文字写 first/second speaker');
  item('定义行无(Sx)', !defBad, defBad ? '定义行有 (Sx)' : '干净');
  const sxs = [...prompt.matchAll(/\(S(\d+)\)/g)].map(m => +m[1]);
  let sxOk = true; const sxDetail = sxs.length ? '首次出现 ' + [...new Set(sxs)].map(x => 'S' + x).join('、') : '无台词(Sx)';
  if (sxs.length) {
    const firstSeen = [...new Set(sxs)];
    const expect = firstSeen.map((_, i) => i + 1);
    if (JSON.stringify(firstSeen) !== JSON.stringify(expect)) {
      sxOk = false;
      err(`提示词 (Sx) 须从 S1 按说话顺序连续编号，现在首次出现顺序是 ${firstSeen.map(x => 'S' + x).join('、')}`);
    }
    if (audios.length && firstSeen.length !== audios.length)
      warns.push(`说话人 ${firstSeen.length} 个、参考音频 ${audios.length} 条，对不上请核对挂声`);
  }
  item('(Sx)从S1连续', sxOk, sxDetail);
  const picNums = [...prompt.matchAll(/<Picture (\d+)>/g)].map(m => +m[1]);
  const picBad = picNums.length && Math.max(...picNums) > images.length;
  if (picBad) err(`提示词引用到 Picture ${Math.max(...picNums)}，但只挂了 ${images.length} 张图`);
  item('Picture引用≤挂图', !picBad, picNums.length ? `引用到 Picture ${Math.max(...picNums)}，挂图 ${images.length} 张` : '无引用');
  const audNums = [...prompt.matchAll(/<Audio (\d+)>/g)].map(m => +m[1]);
  const audBad = audNums.length && Math.max(...audNums) > audios.length;
  if (audBad) err(`提示词引用到 Audio ${Math.max(...audNums)}，但只挂了 ${audios.length} 条音频`);
  item('Audio引用≤挂声', !audBad, audNums.length ? `引用到 Audio ${Math.max(...audNums)}，挂声 ${audios.length} 条` : '无引用');
  // 新增：绑定S号核对。n.bindings=[{audio:1,subject:3}]（导入全套包/分镜转生成带入）。
  // 提示词 <Subject N> (Sx)：Audio 按说话顺序挂，AudioK 应绑 (SK) 的 Subject。
  // 无 bindings 数据（旧画布/手动建段）只跳过本项，不假报。
  const bindings = Array.isArray(n.bindings) ? n.bindings.filter(b => b && +b.audio > 0 && +b.subject > 0) : [];
  if (bindings.length) {
    const bindErrs = [];
    const seenAudio = new Map(), seenSubject = new Map();
    for (const b of bindings) {
      if (seenAudio.has(+b.audio)) bindErrs.push(`Audio${b.audio} 重复绑定（绑S${seenAudio.get(+b.audio)} 又绑S${b.subject}）`);
      if (seenSubject.has(+b.subject)) bindErrs.push(`S${b.subject} 被重复绑定（Audio${seenSubject.get(+b.subject)} 与 Audio${b.audio} 都绑它）`);
      seenAudio.set(+b.audio, +b.subject); seenSubject.set(+b.subject, +b.audio);
      if (+b.audio > audSlot) bindErrs.push(`Audio${b.audio} 绑S${b.subject}，但本段只挂了 ${audSlot} 条音频`);
    }
    const subjOfSpeaker = new Map(), speakerOfSubject = new Map();
    for (const m of prompt.matchAll(/<Subject (\d+)>\s*\(S(\d+)\)/g)) {
      if (!subjOfSpeaker.has(+m[2])) subjOfSpeaker.set(+m[2], +m[1]);
      if (!speakerOfSubject.has(+m[1])) speakerOfSubject.set(+m[1], +m[2]);
    }
    for (const b of bindings) {
      const wantSubj = subjOfSpeaker.get(+b.audio);
      const wantSpeaker = speakerOfSubject.get(+b.subject);
      if (wantSubj != null && wantSubj !== +b.subject)
        bindErrs.push(`绑定不一致：Audio${b.audio}绑S${b.subject}，但提示词 (S${b.audio}) 是 <Subject ${wantSubj}>`);
      else if (wantSpeaker != null && wantSpeaker !== +b.audio)
        bindErrs.push(`绑定不一致：Audio${b.audio}绑S${b.subject}，但提示词 <Subject ${b.subject}> 是 (S${wantSpeaker})`);
      else if (wantSubj == null && subjOfSpeaker.size)
        warns.push(`Audio${b.audio}绑S${b.subject}，但提示词里没找到 (S${b.audio}) 台词行，绑定待人工核对`);
    }
    bindErrs.forEach(m => err(m, true));
    item('绑定S号核对', !bindErrs.length,
      bindErrs.length ? bindErrs.join('；') : bindings.map(b => `Audio${b.audio}绑S${b.subject}`).join('、') + ' 与提示词一致', true);
  } else {
    item('绑定S号核对', true, '无绑定数据（旧段/手动段），跳过不假报', true);
  }
  // 烧字幕风险黄标（#177 G02 实证）：双人/长台词段模型易把台词烧成字幕，
  // 防字幕句只有末尾一句压不住。只警告不拦生成。
  const dlgLines = extractDialogueLines(prompt);
  const dlgChars = dlgLines.join('').length;
  const speakers = new Set(sxs).size;
  const hasAntiSub = /no subtitles|no text (appear|overlay|on screen)/i.test(prompt);
  const burnRisk = dlgLines.length && (speakers >= 2 || dlgChars >= 40);
  if (burnRisk) warns.push(`烧字幕风险：${speakers}个说话人·台词${dlgChars}字，双人长台词段模型易烧字幕（#177 G02实证）${hasAntiSub ? '，已有防字幕句仍可能烧，成片查抽帧' : '，且提示词缺防字幕句，点「加防字幕句」补一遍'}`);
  else if (dlgLines.length && !hasAntiSub) warns.push('提示词缺防字幕句，点「加防字幕句」补一遍（只一遍，重复反而易被烧成乱码）');
  // 五大痛点1：引号审计+旁白大脸警告（独立开关，只警告不拦）
  if (featOn('quoteAudit')) {
    const dInners = [...prompt.matchAll(/<d>([\s\S]*?)<\/d>/gi)].map(m => m[1]);
    const dQuote = dInners.filter(s => /["“”「」]/.test(s));
    if (dQuote.length) warns.push(`引号审计：<d>台词内有引号 ${dQuote.length} 处（双引号=画面文字，易烧字幕），句中引用改写掉`);
    const outside = prompt.replace(/<d>[\s\S]*?<\/d>/gi, ' ');
    const quoted = [...outside.matchAll(/"([^"\n]{1,60})"|“([^”\n]{1,60})”/g)].map(m => m[1] || m[2])
      .filter(s => !/^(no |subtitle|text)/i.test(s));
    if (quoted.length) warns.push(`引号审计：提示词引号文字 ${quoted.length} 处「${quoted.slice(0,3).join('」「')}」——有意画面文字(招牌/价签)保留，无意引号(内心话/转述/强调)清零`);
    item('引号审计', !dQuote.length && !quoted.length, dQuote.length ? `<d>内引号${dQuote.length}处` : quoted.length ? `引号文字${quoted.length}处待判` : '干净', true);
    const isVO = /off-screen voiceover|voiceover|旁白/i.test(prompt);
    const bigFace = /close-?up|face fills|fills the frame|frontal|facing the camera|looking (straight )?into the (camera|lens)|正面大脸|大特写/i.test(prompt)
      && !/back to (the )?camera|side profile|侧脸|背影|hands? close|mouth (firmly )?closed/i.test(prompt);
    if (isVO && bigFace) warns.push('旁白大脸警告：旁白段+正面大脸，画内人易开口抢旁白——首帧改手部特写/背影/侧脸/小脸，全员闭嘴派活');
    item('旁白大脸', !(isVO && bigFace), isVO ? (bigFace ? '旁白+正面大脸' : '旁白段嘴不出画') : '非旁白段', true);
  }
  item('烧字幕风险', !burnRisk, burnRisk ? `${speakers}说话人·台词${dlgChars}字${hasAntiSub ? '·有防字幕句' : '·缺防字幕句'}` : (dlgLines.length ? `台词${dlgChars}字` : '无台词'), true);
  if (n.model === 'autodl') { if (!settings.autodlTokenSet) err('还没填 AutoDL Token，点右上角设置'); }
  else if (!settings.zzaiKeySet) err('还没填真真 API Key，点右上角设置');
  item('通道凭证', n.model === 'autodl' ? !!settings.autodlTokenSet : !!settings.zzaiKeySet,
    n.model === 'autodl' ? 'AutoDL Token' : '真真 API Key');
  const errs = entries.filter(e => gateOn || !e.isNew).map(e => e.msg);
  const newErrs = entries.filter(e => e.isNew).map(e => e.msg);
  return { errs, warns, images, audios, totalAudio, items, newErrs, allErrs: entries.map(e => e.msg), gateOn };
}
async function renderGenerator() {
  const n = nodeById(selId);
  renderChromePanels(n);
  const gen = $('#generator');
  if (!n || !['video', 'image', 'audio'].includes(n.kind)) { gen.classList.add('hidden'); return; }
  if (n.kind === 'image') return renderImageGenerator(n);
  if (n.kind === 'audio') return renderAudioGenerator(n);
  gen.classList.remove('hidden');
  $('#genImgRow').classList.add('hidden');
  $('#genAudioRow').classList.add('hidden');
  $('#genRow').classList.remove('hidden');
  $('#genPrompt').placeholder = '提示词：图1首帧、图2起定版板按说话顺序；(S1)第一说话人、(S2)第二说话人，定义行不要写 (Sx)';
  const refs = refsOf(n);
  let imgIdx = 0, audIdx = 0;
  const chips = [];
  for (const r of refs) {
    let badge = KIND_LABEL[r.kind];
    if (r.kind === 'image') badge = '图' + (++imgIdx);
    if (r.kind === 'audio') badge = 'Audio' + (++audIdx);
    const thumb = r.kind === 'image' && r.rel ? `<img src="${await assetUrl(r.rel)}">` : '';
    const dur = r.kind === 'audio' && r.duration ? ` ${r.duration.toFixed(1)}s` : '';
    chips.push(`<span class="ref"><span class="badge">${badge}</span>${thumb}${esc(r.title)}${dur}${r.rel ? '' : '（未传文件）'}
      <button data-move="-1" data-id="${r.id}">←</button><button data-move="1" data-id="${r.id}">→</button></span>`);
  }
  $('#genRefs').innerHTML = chips.length ? chips.join('') : '<span style="color:#8a8a8a;font-size:12px">还没有参考素材：把首帧图、定版板、参考声连到这个视频节点（图1首帧、图2起定版板按说话顺序、Audio 按说话顺序）</span>';
  $('#genRefs').querySelectorAll('button[data-move]').forEach(b => b.addEventListener('click', () => {
    const i = n.refOrder.indexOf(b.dataset.id), j = i + (+b.dataset.move);
    if (j < 0 || j >= n.refOrder.length) return;
    [n.refOrder[i], n.refOrder[j]] = [n.refOrder[j], n.refOrder[i]];
    save(); renderGenerator();
  }));
  const ta = $('#genPrompt');
  if (document.activeElement !== ta) ta.value = n.prompt || '';
  const mdl = modelOf(n);
  if (!mdl.res.includes(n.resolution)) n.resolution = '768p';
  if ((n.seconds || 14) < mdl.minSec) n.seconds = mdl.minSec;
  $('#genModel').value = MODELS[n.model] ? n.model : 'wenxi';
  $('#genRatio').value = n.ratio || '16:9';
  const resSel = $('#genRes');
  const resHtml = mdl.res.map(r => `<option>${r}</option>`).join('');
  if (resSel.innerHTML !== resHtml) resSel.innerHTML = resHtml;
  resSel.value = n.resolution;
  const secSel = $('#genSeconds');
  const secHtml = Array.from({ length: 15 - mdl.minSec + 1 }, (_, i) => mdl.minSec + i)
    .map(v => `<option value="${v}">${v} 秒</option>`).join('');
  if (secSel.innerHTML !== secHtml) secSel.innerHTML = secHtml;
  secSel.value = String(n.seconds || 14);
  const pf = preflight(n, refs);
  $('#preflight').innerHTML =
    pf.errs.map(e => `<div class="err">✕ ${esc(e)}</div>`).join('') +
    pf.warns.map(w => `<div class="warn">! ${esc(w)}</div>`).join('') +
    (!pf.errs.length ? `<div class="ok">✓ 绑定预检通过（图 ${pf.images.length} 张 · Audio ${pf.audios.length} 条${pf.totalAudio ? '合计 ' + pf.totalAudio.toFixed(1) + ' 秒' : ''}）</div>` : '');
  const isMachine = n.model === 'autodl';
  const cost = (mdl.rates[n.resolution] ?? 0.041) * (n.seconds || 14);
  $('#genCost').textContent = (isMachine
    ? '机器 ¥1.88/小时开机费，粗估约 ¥' + estCost(n).toFixed(2) + '（段秒数×3折算' + (['1080p','1440p'].includes(n.upscale) ? '，超清 ' + n.upscale + ' 再加几分钟' : '') + '）'
    : `预估约 ¥${cost.toFixed(2)}`) +
    (n.lastUsage?.amount != null ? ` · 上次实扣 ${n.lastUsage.amount} ${n.lastUsage.currency || ''}` : '');
  // 机器行：状态 + 开关入口（顶栏也有常驻开关）
  const gm = $('#genMachine');
  if (isMachine) {
    gm.classList.remove('hidden');
    $('#genMachineText').textContent = '机器：' + machineLabel();
    const running = machineState.status === 'running';
    $('#genMachinePower').textContent = running ? '关机' : '开机';
    $('#genMachinePower').disabled = machineBusy || ['starting', 'stopping'].includes(machineState.status);
    $('#genUpscale').value = ['1080p', '1440p'].includes(n.upscale) ? n.upscale : 'off';
    $('#genMachineWf').value = n.machineWorkflow === 'u24' ? 'u24' : 'qiye';
  } else gm.classList.add('hidden');
  ensureHistory(n);
  $('#genHistory').textContent = `历史 ${n.history.length}版`;
  $('#genHistory').disabled = !n.history.length;
  const machineBlocked = isMachine && !(machineState.status === 'running' && machineState.comfyReady);
  $('#genBtn').disabled = n.generating || machineBlocked;
  $('#genBtn').textContent = n.generating ? '生成中…'
    : machineBlocked ? (machineState.status === 'running' ? '等 ComfyUI 就绪' : '先开机')
    : pf.errs.length ? '生成（预检有毙·点确认强制）' : '生成';
  $('#genStatus').textContent = n.generating ? (n.status || '生成中…') : '';
  const rq = $('#genRequery'); if (rq) { rq.style.display = !n.generating ? '' : 'none'; rq.textContent = n.pendingTaskId ? '重新查询' : '找回已生成'; }
  positionGenerator();
}

// ---- 图片节点生成器（机器 Qwen 文生图/参考编辑/扩图）----
async function renderImageGenerator(n) {
  const gen = $('#generator');
  gen.classList.remove('hidden');
  const refs = refsOf(n).filter(r => r.kind === 'image');
  const refImgs = refs.filter(r => r.rel);
  $('#genRefs').innerHTML = refs.length
    ? refs.map((r, i) => `<span class="ref"><span class="badge">参考${i + 1}</span>${r.rel ? '' : '（未传文件）'}${esc(r.title)}</span>`).join('')
    : '<span style="color:#8a8a8a;font-size:12px">文生图不用参考图；参考编辑/扩图把图片连到这个节点（或用本节点现有图扩图）</span>';
  const ta = $('#genPrompt');
  if (document.activeElement !== ta) ta.value = n.prompt || '';
  ta.placeholder = '生图提示词：画面内容、构图、光线、质感…';
  $('#genImgRow').classList.remove('hidden');
  $('#genAudioRow').classList.add('hidden');
  $('#genRow').classList.add('hidden');
  $('#genMachine').classList.add('hidden');
  const mode = n.imgMode || (refImgs.length ? 'edit' : 't2i');
  $('#genImgMode').value = mode;
  $('#genImgRatio').value = n.ratio || '16:9';
  $('#genImgSize').value = n.imgSize || '1536';
  const errs = [];
  if (!(n.prompt || '').trim()) errs.push('提示词为空');
  if (!settings.autodlTokenSet) errs.push('还没填 AutoDL Token，点右上角设置');
  if (mode === 'edit' && !refImgs.length) errs.push('参考编辑要先把参考图连到这个节点');
  if (mode === 'outpaint' && !refImgs.length && !n.rel) errs.push('扩图要有原图：连一张图进来，或本节点先有图');
  $('#preflight').innerHTML = errs.map(e => `<div class="err">✕ ${esc(e)}</div>`).join('') +
    (!errs.length ? `<div class="ok">✓ 机器 Qwen ${mode === 't2i' ? '文生图' : mode === 'edit' ? '参考图编辑（' + refImgs.length + ' 张参考）' : '扩图（垫边+编辑补边）'} · 机器 ${machineLabel()}</div>` : '');
  ensureHistory(n);
  $('#genImgHistory').textContent = `历史 ${n.history.length}版`;
  $('#genImgHistory').disabled = !n.history.length;
  const blocked = !(machineState.status === 'running' && machineState.comfyReady);
  $('#genImgBtn').disabled = errs.length > 0 || n.generating || blocked;
  $('#genImgBtn').textContent = n.generating ? '生成中…' : blocked ? (machineState.status === 'running' ? '等 ComfyUI 就绪' : '先开机') : '生成图片';
  $('#genImgStatus').textContent = n.generating ? (n.status || '生成中…') : '';
  positionGenerator();
}
// 扩图垫边：原图居中贴到目标比例画布，空边灰色，交给 Qwen 编辑补内容
async function padImageForOutpaint(rel, ratio) {
  const url = await assetUrl(rel);
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
  const [a, b] = String(ratio || '16:9').split(':').map(Number);
  const target = a / b, cur = img.naturalWidth / img.naturalHeight;
  let W = img.naturalWidth, H = img.naturalHeight;
  if (cur < target) W = Math.round(H * target); else H = Math.round(W / target);
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#808080'; ctx.fillRect(0, 0, W, H);
  ctx.drawImage(img, Math.round((W - img.naturalWidth) / 2), Math.round((H - img.naturalHeight) / 2));
  return c.toDataURL('image/png');
}
async function doImageGenerate() {
  const n = nodeById(selId);
  if (!n || n.kind !== 'image' || n.generating) return;
  const mode = n.imgMode || 't2i';
  n.generating = true; n.status = '提交中…'; taskStart(n, '机器 Qwen 生图'); save(); render();
  try {
    let images = refsOf(n).filter(r => r.kind === 'image' && r.rel).map(r => r.rel);
    let prompt = n.prompt;
    if (mode === 't2i') images = [];
    if (mode === 'outpaint') {
      const srcRel = images[0] || n.rel;
      const dataUrl = await padImageForOutpaint(srcRel, n.ratio || '16:9');
      const saved = await window.api.saveDataUrl({ dataUrl, projectId: proj.id, nodeId: n.id, suffix: '-pad' });
      images = [saved.rel];
      prompt = 'Extend this image to fill the whole frame: seamlessly continue the scene into the grey border areas, same style, lighting and perspective, no grey bars left. ' + (n.prompt || '');
    }
    const r = await window.api.autodlImageGenerate({ nodeId: n.id, projectId: proj.id, prompt, ratio: n.ratio || '16:9', size: n.imgSize || '1536', mode, images });
    n.taskId = r.taskId; n.status = ''; if (r.usage) n.lastUsage = r.usage;
    addHistory(n, r.rel, { taskId: r.taskId, label: mode === 'outpaint' ? '扩图' : mode === 'edit' ? '参考编辑' : '文生图' });
    recordLedger(n, 'success', r.usage, r.taskId, '', { model: 'autodl-qwen', estimate: 0, resolution: (n.imgSize || '1536') + 'px' });
    delete assetCache[n.rel];
    taskFinish(n, true, '完成');
    toast(`图片已生成，存为第 ${n.history[n.history.length - 1].ver} 版（历史里可对比）`);
  } catch (e) { taskFinish(n, false, '失败：' + (e.message || e));
    n.status = '';
    recordLedger(n, 'failed', null, '', e.message, { model: 'autodl-qwen', estimate: 0 });
    toast(e.message || String(e), 9000);
  } finally { n.generating = false; save(); render(); }
}


// ---- 音频节点生成器（机器 Fish 克隆配音：片外词/旁白用）----
// 参考音色原则不变：挂视频节点的参考声优先直接挂样本；这里是生成新台词音频。
async function renderAudioGenerator(n) {
  const gen = $('#generator');
  gen.classList.remove('hidden');
  const refs = refsOf(n).filter(r => r.kind === 'audio' && r.rel);
  $('#genRefs').innerHTML = refs.length
    ? refs.map((r, i) => `<span class="ref"><span class="badge">参考声${i + 1}</span>${esc(r.title)}${r.duration ? ' ' + r.duration.toFixed(1) + 's' : ''}</span>`).join('')
    : '<span style="color:#8a8a8a;font-size:12px">把参考声音频连到这个节点克隆音色；没连就用工作流默认音色</span>';
  const ta = $('#genPrompt');
  if (document.activeElement !== ta) ta.value = n.prompt || '';
  ta.placeholder = '配音台词：要念的话写这里（片外词/旁白）';
  $('#genAudioRow').classList.remove('hidden');
  $('#genImgRow').classList.add('hidden');
  $('#genRow').classList.add('hidden');
  $('#genMachine').classList.add('hidden');
  const errs = [];
  if (!(n.prompt || '').trim()) errs.push('台词为空');
  if (!settings.autodlTokenSet) errs.push('还没填 AutoDL Token，点右上角设置');
  $('#preflight').innerHTML = errs.map(e => `<div class="err">✕ ${esc(e)}</div>`).join('') +
    (!errs.length ? `<div class="ok">✓ 机器 Fish 克隆配音${refs.length ? '（参考声：' + esc(refs[0].title) + '）' : '（无参考声，默认音色）'} · 机器 ${machineLabel()}</div>` : '');
  ensureHistory(n);
  $('#genAudioHistory').textContent = `历史 ${n.history.length}版`;
  $('#genAudioHistory').disabled = !n.history.length;
  $('#genAudioAsRef').disabled = !n.rel;
  const blocked = !(machineState.status === 'running' && machineState.comfyReady);
  $('#genAudioBtn').disabled = errs.length > 0 || n.generating || blocked;
  $('#genAudioBtn').textContent = n.generating ? '生成中…' : blocked ? (machineState.status === 'running' ? '等 ComfyUI 就绪' : '先开机') : '生成配音';
  $('#genAudioStatus').textContent = n.generating ? (n.status || '生成中…') : '';
  positionGenerator();
}
async function doFishGenerate() {
  const n = nodeById(selId);
  if (!n || n.kind !== 'audio' || n.generating) return;
  const ref = refsOf(n).find(r => r.kind === 'audio' && r.rel);
  n.generating = true; n.status = '提交中…'; taskStart(n, '机器 Fish 配音'); save(); render();
  try {
    const r = await window.api.autodlFishGenerate({ nodeId: n.id, projectId: proj.id, text: n.prompt, refAudio: ref ? ref.rel : '' });
    n.taskId = r.taskId; n.status = ''; if (r.usage) n.lastUsage = r.usage;
    addHistory(n, r.rel, { taskId: r.taskId, label: 'Fish配音' });
    recordLedger(n, 'success', r.usage, r.taskId, '', { model: 'autodl-fish', estimate: 0, resolution: '' });
    delete assetCache[n.rel];
    taskFinish(n, true, '完成');
    toast(`配音已生成，存为第 ${n.history[n.history.length - 1].ver} 版，可试听下载，或点「设为参考声」挂到视频节点`);
  } catch (e) { taskFinish(n, false, '失败：' + (e.message || e));
    n.status = '';
    recordLedger(n, 'failed', null, '', e.message, { model: 'autodl-fish', estimate: 0 });
    toast(e.message || String(e), 9000);
  } finally { n.generating = false; save(); render(); }
}
// 一键设为参考声：选一个视频节点，连线+进 refOrder（Audio 顺序按挂声顺序）
function audioAsRef(n) {
  const vids = proj.nodes.filter(x => x.kind === 'video').sort(segSort);
  if (!vids.length) { toast('画布上还没有视频节点，先建段节点'); return; }
  const attach = (v) => {
    if (!proj.edges.some(e => e.from === n.id && e.to === v.id)) proj.edges.push({ id: uid(), from: n.id, to: v.id });
    if (!v.refOrder.includes(n.id)) v.refOrder.push(n.id);
    const audios = refsOf(v).filter(r => r.kind === 'audio' && r.rel);
    save(); render();
    toast(`已挂到「${v.title}」作 Audio${audios.indexOf(n) + 1}（参考声合计须 ≤15 秒，预检会核）`);
  };
  if (vids.length === 1) return attach(vids[0]);
  const r = $('#genAudioAsRef').getBoundingClientRect();
  showMenu(r.left, r.bottom + 6, vids.map(v => ({ label: '挂到 ' + v.title, fn: () => attach(v) })));
}

let genSeq = 0;
function estCost(n) {
  const mdl = modelOf(n);
  // 机器粗估：生成时长约段秒数×3，¥1.88/小时折算（注明粗估，实扣看账本时长）
  if (n.model === 'autodl') return (n.seconds || 14) * 3 * 1.88 / 3600;
  return (mdl.rates[n.resolution] ?? 0.041) * (n.seconds || 14);
}
// 成本账本记账（面板在账本功能里看）：每次生成成功/失败都记一笔，
// 真真记实扣 usage，机器记时长折算，失败记 0。旧数据无 ledger 自动建。
function recordLedger(n, status, usage, taskId, errMsg, opts = {}) {
  if (!Array.isArray(data.ledger)) data.ledger = [];
  data.ledger.push({
    id: uid(), at: Date.now(), projectId: proj.id, projectName: proj.name,
    nodeId: n.id, nodeTitle: opts.nodeTitle || n.title, model: opts.model || (MODELS[n.model] ? n.model : 'wenxi'),
    seconds: n.seconds || 0, resolution: opts.resolution || n.resolution || '', status,
    amount: usage?.amount != null ? +usage.amount : (status === 'success' ? null : 0),
    currency: usage?.currency || '元', estimate: opts.estimate != null ? opts.estimate : +estCost(n).toFixed(3),
    taskId: taskId || '', error: errMsg ? String(errMsg).slice(0, 200) : '',
  });
}
// 单段生成核心（单点生成与批量队列共用）：预检不过直接抛，成功回填历史版
async function generateNode(n, opts = {}) {
  if (n.generating) throw new Error('这一段正在生成中');
  const refs = refsOf(n);
  const pf = preflight(n, refs);
  if (pf.errs.length && !opts.force) { taskFinish(n, false, '预检毙：' + pf.errs[0]); throw new Error(pf.errs[0]); }
  n.generating = true; n.status = '提交中…'; taskStart(n, modelOf(n).label + (n.model === 'autodl' && n.upscale && n.upscale !== 'off' ? ' + 超清' + n.upscale : '')); save(); render();
  try {
    const job = {
      nodeId: n.id, projectId: proj.id, prompt: n.prompt, seconds: n.seconds,
      ratio: n.ratio, resolution: n.resolution, model: MODELS[n.model] ? n.model : 'wenxi',
      images: pf.images.map(x => x.rel), audios: pf.audios.map(x => x.rel), upscale: n.model === 'autodl' ? (n.upscale || 'off') : 'off', machineWorkflow: n.machineWorkflow === 'u24' ? 'u24' : 'qiye',
      idempotencyKey: 'canvas-' + n.id + '-' + (++genSeq) + '-' + Date.now(),
    };
    const r = n.model === 'autodl' ? await window.api.autodlGenerate(job) : await window.api.generate(job);
    n.taskId = r.taskId; n.pendingTaskId = ''; n.status = ''; if (r.usage) n.lastUsage = r.usage;
    addHistory(n, r.rel, { seconds: n.seconds, taskId: r.taskId });
    recordLedger(n, 'success', r.usage, r.taskId);
    if (r.upscale?.rel) { // 超清版作为新历史版本回填，原版保留对比
      addHistory(n, r.upscale.rel, { seconds: n.seconds, taskId: r.upscale.taskId, label: r.upscale.label || '超清' });
      recordLedger(n, 'success', r.upscale.usage, r.upscale.taskId, '', { nodeTitle: n.title + '（' + (r.upscale.label || '超清') + '）', resolution: n.upscale });
      if (r.upscale.usage) n.lastUsage = r.upscale.usage;
    } else if (r.upscaleError) {
      recordLedger(n, 'failed', null, '', r.upscaleError, { nodeTitle: n.title + '（超清' + (n.upscale || '') + '）', resolution: n.upscale });
    }
    delete assetCache[n.rel];
    taskFinish(n, true, r.upscaleError ? '完成（超清失败，原版保留）' : '完成');
    return r;
  } catch (e) {
    n.status = '';
    taskFinish(n, false, '失败：' + (e.message || e));
    const mTask = /任务号\s*([A-Za-z0-9_-]+)/.exec(e.message || '');
    // 任务号只要出现就存节点：直链漏读/下载断/轮询断都靠它重新查询回填，
    // 不许只在超时才存（2026-12-19 G02成功未回填且无重查入口）。真失败才清。
    if (mTask && !/生成失败/.test(e.message || '')) { n.pendingTaskId = mTask[1]; n.pendingModel = n.model; }
    if (mTask && /生成失败/.test(e.message || '')) { n.pendingTaskId = ''; }
    recordLedger(n, 'failed', null, mTask ? mTask[1] : '', e.message);
    throw e;
  } finally {
    n.generating = false; save(); render();
  }
}
async function doGenerate() {
  const n = nodeById(selId);
  if (!n || n.generating) return;
  const pf = preflight(n, refsOf(n));
  let force = false;
  if (pf.errs.length) {
    const ok = await askConfirm(`「${n.title}」预检有 ${pf.errs.length} 项毙：\n` +
      pf.errs.map(e => '✕ ' + e).join('\n') + '\n\n仍要强制生成这一段？（空占位不会挂上，绑定/编号问题可能串声或报错）');
    if (!ok) return;
    force = true;
  }
  try {
    const r = await generateNode(n, { force });
    const amt = r.usage?.amount;
    toast(`生成完成，已存为第 ${n.history[n.history.length - 1].ver} 版${r.upscale ? '（超清版，原版在历史里可对比）' : ''}（点节点「历史」可对比旧版）` + (amt != null ? `，实际扣费 ${amt} ${r.usage.currency || ''}` : '') + (r.upscaleError ? `；超清失败（原版已保留）：${r.upscaleError}` : ''), r.upscaleError ? 12000 : 6000);
  } catch (e) { toast(e.message || String(e), 9000); }
}

async function doRequery() {
  const n = nodeById(selId);
  if (!n || n.generating) return;
  if (!n.pendingTaskId) {
    // 旧版成功未回填的节点没存任务号：手动粘真真任务日志里的任务号找回，不重新生成不扣费
    const tid = await askText('粘贴真真任务号找回已生成的成片（不重新生成、不扣费）', '');
    if (!tid) return;
    n.pendingTaskId = tid.trim(); n.pendingModel = 'wenxi'; save();
  }
  n.generating = true; n.status = '重新查询中…'; save(); render();
  try {
    const rqJob = { nodeId: n.id, projectId: proj.id, taskId: n.pendingTaskId };
    const r = (n.pendingModel === 'autodl' || n.model === 'autodl') ? await window.api.autodlRequery(rqJob) : await window.api.requery(rqJob);
    if (r.done) {
      n.taskId = r.taskId; n.pendingTaskId = ''; n.status = ''; if (r.usage) n.lastUsage = r.usage;
      addHistory(n, r.rel, { seconds: n.seconds, taskId: r.taskId });
      recordLedger(n, 'success', r.usage, r.taskId);
      toast('查询成功，成片已回填为新一版' + (r.usage?.amount != null ? `，实际扣费 ${r.usage.amount} ${r.usage.currency || ''}` : ''));
    } else {
      n.status = '';
      toast('任务还在生成中（' + r.status + '），稍后再点重新查询', 7000);
    }
  } catch (e) { n.status = ''; toast(e.message || String(e), 9000); }
  finally { n.generating = false; n.status = ''; save(); render(); }
}

window.api.onProgress(({ nodeId, msg }) => {
  const t = genTasks.get(nodeId);
  if (t && t.status === 'running') {
    t.stage = msg;
    const pm = /(\d{1,3})\s*%/.exec(msg || '');
    if (pm) t.percent = Math.min(100, +pm[1]);
    renderTasks();
  }
  const n = nodeById(nodeId);
  const mTaskP = /任务号\s*([A-Za-z0-9_-]+)/.exec(msg || '');
  if (n && mTaskP && n.pendingTaskId !== mTaskP[1]) { n.pendingTaskId = mTaskP[1]; n.pendingModel = n.model; save(); }
  if (n && n.generating) { n.status = msg; if (nodeById(selId) === n) { $('#genStatus').textContent = msg; const s = $('#genImgStatus'); if (s) s.textContent = msg; const s2 = $('#genAudioStatus'); if (s2) s2.textContent = msg; } if (histNodeId === nodeId) $('#histTitle').textContent = `生成历史 · ${n.title}（共 ${n.history.length} 版）· ${msg}`; render(); }
});

// ---- 全套包导入 + 批量队列 ----
// 全套包 md 逐段提示词单格式：
//   ### G01（12秒）图1=F01，图2=B1吴春苗；吴春苗说话人1，Audio1绑S2
//   ``` 提示词代码块 ```
// 解析出每段：秒数、挂图（图N=素材名）、挂声（AudioN/说话人）、提示词。
// 素材文件同批拖入时按文件名匹配（F01.png、B1-定版板.png、吴春苗-参考音.mp3…），
// 匹配不上建占位节点，之后把文件拖进画布会自动填进占位。
function parsePack(text) {
  const segs = [];
  const headRe = /^#{2,3}\s*(G\d+)\s*[（(]([^）)]*)[）)]\s*(.*)$/gm;
  let m;
  const heads = [];
  while ((m = headRe.exec(text))) heads.push({ code: m[1], paren: m[2], rest: m[3], idx: m.index, end: headRe.lastIndex });
  for (let i = 0; i < heads.length; i++) {
    const h = heads[i];
    const slice = text.slice(h.end, i + 1 < heads.length ? heads[i + 1].idx : text.length);
    const block = /```[^\n]*\n([\s\S]*?)```/.exec(slice);
    if (!block) continue; // 没提示词代码块的不是生成段（如字数表里的 G01）
    // 秒数：动镜生成6秒优先，其次括号里第一个 X秒
    let seconds = 12;
    const dyn = /动镜生成\s*(\d+)\s*秒/.exec(h.paren) || /生成\s*(\d+)\s*秒/.exec(h.paren);
    const first = /(\d+)\s*秒/.exec(h.paren);
    if (dyn) seconds = +dyn[1]; else if (first) seconds = +first[1];
    // 挂图：图N=素材名（到逗号/分号/句号止）
    const images = [], notes = [];
    for (const im of h.rest.matchAll(/图\s*(\d+)\s*=\s*([^，,；;。]+)/g)) {
      const raw = im[2].trim();
      if (/无板/.test(raw)) { notes.push(`图${im[1]}「${raw}」无板未挂，提示词 Picture 编号需核对`); continue; }
      // 素材名取开头编号 token（F01/B1/B1y/H1…），没有编号就用整段名
      const clean = raw.replace(/[（(].*$/, '').trim();
      const base = clean.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
      const tok = /^([A-Za-z]+\d+[a-z]?)/.exec(base);
      images.push({ slot: +im[1], token: base || clean, code: tok ? tok[1] : '', label: clean });
    }
    images.sort((a, b) => a.slot - b.slot);
    // 说话人：X说话人N
    const speakers = {};
    for (const sp of h.rest.matchAll(/([^，,；;。\s]+?)说话人\s*(\d+)/g)) speakers[+sp[2]] = sp[1].replace(/^.*[；;]/, '');
    // 挂声：AudioN=名字绑Sx / AudioN绑Sx（名字按说话顺序推）
    const audios = [];
    for (const au of h.rest.matchAll(/Audio\s*(\d+)\s*(?:=\s*([^，,；;。]+?))?\s*(?:绑\s*S\d+|(?=[，,；;。]|$))/g)) {
      let name = (au[2] || '').replace(/绑\s*S\d+.*$/, '').trim();
      if (!name) name = speakers[+au[1]] || '';
      if (!name) continue;
      // 「voice/xxx-ref.mp3（原版）」：括号标注不是文件名的一部分，清洗掉再作占位键，
      // 但记住变体——原版占位只收原版文件、7秒占位只收7秒版，不互抢。
      const variant = /7s/i.test(name) ? '7s' : (/原版/.test(name) ? 'orig' : '');
      name = name.replace(/[（(][^）)]*[）)]/g, '').replace(/\s*参考声\s*$/, '').trim();
      audios.push({ slot: +au[1], name, variant });
    }
    audios.sort((a, b) => a.slot - b.slot);
    // 绑定：AudioN 后最近的「绑Sx」（写法 Audio1=voice/x.mp3，绑S2 或 Audio1绑S2）
    const bindings = [];
    { let lastAudio = 0;
      for (const bm of h.rest.matchAll(/Audio\s*(\d+)|绑\s*S(\d+)/g)) {
        if (bm[1]) lastAudio = +bm[1];
        else if (bm[2] && lastAudio) bindings.push({ audio: lastAudio, subject: +bm[2] });
      } }
    const subtitles=extractDialogueLines(block[1]);
    segs.push({ code: h.code, seconds, images, audios, bindings, notes, prompt: block[1].trim(), subtitles });
  }
  // 黑屏结尾：主卡「…」小字「…」
  let endCard = null;
  const endM = /黑屏\s*(\d+)\s*秒[：:]\s*主卡「([^」]*)」\s*小字「([^」]*)」/.exec(text);
  if (endM) endCard = { seconds: +endM[1], line1: endM[2], line2: endM[3] };
  const ratio = /竖屏|9:16/.test(text.slice(0, 600)) ? '9:16' : '16:9';
  // 黄字卡清单表 |G01|「原文」| 或脚本节 - 黄字卡（顶部）：「…」
  const yellowCards = {};
  for (const ym of text.matchAll(/\|\s*(G\d+)\s*\|\s*「([^」]+)」/g)) yellowCards[ym[1]] = ym[2].trim();
  if (!Object.keys(yellowCards).length) {
    const scriptHeads = [...text.matchAll(/^#{2,3}\s*(G\d+)\b/gm)];
    scriptHeads.forEach((hh, i) => {
      const slice = text.slice(hh.index, i + 1 < scriptHeads.length ? scriptHeads[i + 1].index : text.length);
      const ym = /黄字卡[^：:\n]*[：:]\s*「([^」]+)」/.exec(slice);
      if (ym && segs.some(sg => sg.code === hh[1])) yellowCards[hh[1]] = ym[1].trim();
    });
  }
  // 发布文案：标题主推/封面字/正文/话题
  const pub = {};
  const grab = (re) => { const mm = re.exec(text); return mm ? mm[1].trim() : ''; };
  pub.title = grab(/主推[：:]\s*「([^」]+)」/) || grab(/标题[：:]\s*「([^」]+)」/);
  pub.coverText = grab(/封面字[：:]\s*「([^」]+)」/);
  pub.topics = grab(/话题词[^：:\n]*[：:]\s*([^\n]+)/);
  const bodyM = /##\s*发布文案[^\n]*\n\s*「([\s\S]*?)」\s*\n/.exec(text);
  if (bodyM) pub.body = bodyM[1].trim();
  return { segs, endCard, ratio, yellowCards, publish: pub };
}
const fileStem = (name) => String(name || '').replace(/\.[^.]+$/, '');
// 归一化：去目录前缀（raw/ boards/ voice/）、去（原版）等括号标注与「参考声」后缀、
// 去扩展名、转小写。旧占位键「voice/xxx-ref.mp3（原版） 参考声」与拖入文件
// 「xxx-ref.mp3」必须归一到同一 stem，不能靠扩展名清洗偶然吞掉后缀。
const normStem = (name) => fileStem(
  String(name || '').split(/[\\/]/).pop()
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s*参考声\s*$/, '')
    .trim()
).trim().toLowerCase();
// 占位变体：键里写死7s→只收7秒版；写死（原版）→只收原版（文件名不带7s）。
// 中文名/别名类泛占位无变体标记，原版与7秒都可收（7秒优先在别处处理）。
function variantOfKeys(keys) {
  const raw = (keys || []).join(' ');
  if (/(^|[-_\s])7s(?=$|[-_\s.])/i.test(raw) || /7秒/.test(raw)) return '7s';
  if (/原版/.test(raw)) return 'orig';
  return '';
}
const codeOf = (stem) => { const m = /^([a-z]+\d+[a-z]?)(?=$|[-_\s])/.exec(stem); return m ? m[1] : ''; };
// 占位键的全部可匹配形态：importKey/标题/别名 的 basename + 编号后的人名后缀（B1-xiaoqi→xiaoqi）
function keyStemsOf(keys) {
  const out = new Set();
  for (const k of keys || []) {
    if (!k) continue;
    const st = normStem(k);
    if (st) out.add(st);
    const suf = /^[a-z]+\d+[a-z]?[-_](.+)$/.exec(st);
    if (suf) out.add(suf[1]);
    const cn = /^[\u4e00-\u9fa5]+/.exec(String(k));
    if (cn) out.add(cn[0]);
  }
  return [...out];
}
// 占位 vs 文件名打分：精确100 / 同编号90 / 别名或中文名85 / 前缀80 / 包含60
function matchScore(keys, fileName) {
  const fs = normStem(fileName);
  if (!fs) return 0;
  // 变体隔离：原版占位不收7秒版文件，7秒占位不收原版文件（各归其位不互抢）
  const variant = variantOfKeys(keys);
  const fileIs7s = /(^|[-_\s])7s(?=$|[-_\s])/.test(fs);
  if (variant === 'orig' && fileIs7s) return 0;
  if (variant === '7s' && !fileIs7s) return 0;
  let best = 0;
  for (const ks of keyStemsOf(keys)) {
    if (fs === ks) best = Math.max(best, 100);
    else if (codeOf(ks) && codeOf(fs) === codeOf(ks)) best = Math.max(best, 90);
    else if (/^[\u4e00-\u9fa5]+$/.test(ks) && fs.includes(ks)) best = Math.max(best, 85);
    else if (ks.length >= 3 && new RegExp('^' + ks.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[-_\\s])').test(fs)) best = Math.max(best, 85);
    else if (ks.length >= 3 && (fs.startsWith(ks) || ks.startsWith(fs))) best = Math.max(best, 80);
    else if (ks.length >= 3 && (fs.includes(ks) || ks.includes(fs))) best = Math.max(best, 60);
  }
  return best;
}
// 常见人名/称呼→拼音别名（音频占位是中文名、文件是拼音名时兜底；占位名含人名即匹配）
const NAME_ALIAS = {
  '小柒': 'xiaoqi', '桂香': 'guixiang', '春苗': 'chunmiao', '吴春苗': 'chunmiao', '春夏': 'chunxia',
  '老陈': 'laochen', '阿魏': 'awei', '布鲁': 'bulu', '铁蛋': 'tiedan', '二饼': 'erbing',
  '奶奶': 'nainai', '爷爷': 'yeye', '外婆': 'waipo', '外公': 'waigong', '姥姥': 'laolao', '姥爷': 'laoye',
  '妈妈': 'mama', '爸爸': 'baba', '母亲': 'muqin', '父亲': 'fuqin', '女儿': 'nver', '儿子': 'erzi',
  '哥哥': 'gege', '姐姐': 'jiejie', '弟弟': 'didi', '妹妹': 'meimei', '孙子': 'sunzi', '孙女': 'sunnv',
  '邻居': 'linju', '伯伯': 'bobo', '叔叔': 'shushu', '阿姨': 'ayi', '婶婶': 'shenshen', '姑姑': 'gugu',
  '老师': 'laoshi', '医生': 'yisheng', '护士': 'hushi', '警察': 'jingcha', '消防员': 'xiaofangyuan',
  '训导员': 'xundaoyuan', '孩子': 'haizi', '宝宝': 'baobao', '妻子': 'qizi', '丈夫': 'zhangfu',
};
// 占位名任意位置含中文人名/称呼 → 补拼音别名（旧占位没存 importAliases 也能现算归位）
function aliasesInText(text) {
  const s = String(text || '');
  const out = [];
  for (const [k, v] of Object.entries(NAME_ALIAS)) if (s.includes(k)) out.push(v);
  return out;
}
const nodeKeys = (n) => {
  const keys = [n.importKey, n.title, ...(n.importAliases || [])];
  return [...keys, ...keys.flatMap(aliasesInText)];
};
function matchFileFor(token, files, kind, aliases) {
  const variant = variantOfKeys([token, ...(aliases || [])]);
  const cand = files.filter(f => kindOfFile(f.name) === kind)
    .map(f => ({ f, sc: matchScore([token, ...(aliases || []), ...aliasesInText(token)], f.name) + (kind === 'audio' && variant !== 'orig' && /7s/i.test(f.name) ? 5 : 0) }))
    .filter(x => x.sc >= 60)
    .sort((a, b) => b.sc - a.sc);
  return cand.length ? cand[0].f : null;
}
function aliasesForName(name, learned) {
  const out = aliasesInText(name);
  const cn = /^[\u4e00-\u9fa5]+/.exec(String(name || ''));
  if (cn && learned && learned[cn[0]]) out.push(learned[cn[0]]);
  return [...new Set(out)];
}
// ---- 分段排版：竖排每列最多12段，超过横向换列（SEV 2026-12-19：30镜竖排太长）----
const SEG_PER_COL = 12, SEG_ROW_H = 480, SEG_REF_W = 360;
function segColWidth(maxRefs) { return (Math.max(2, maxRefs) + 1) * SEG_REF_W + 420; } // 末尾420留连线空间
function segPos(i, baseX, baseY, colW) {
  const col = Math.floor(i / SEG_PER_COL), row = i % SEG_PER_COL;
  return { x: baseX + col * colW, y: baseY + row * SEG_ROW_H, col, row };
}
// 已有画布重新排版：段节点按G码排序，每列12段横向分列，素材跟随对应段
// （共享素材靠首次出现的段），只动坐标，不删节点不动连线，Ctrl+Z可撤销。
function relayoutSegments() {
  let segs = proj.nodes.filter(n => n.kind === 'video' && /^G\d+/i.test(n.title || ''));
  if (!segs.length) segs = proj.nodes.filter(n => n.pipe === 'storyboard');
  if (!segs.length) { toast('画布上还没有段节点，先导入全套包再排版', 8000); return; }
  segs.sort((a, b) => (+((/\d+/.exec(a.title) || [0])[0])) - (+((/\d+/.exec(b.title) || [0])[0])));
  const refsOfSeg = (v) => {
    const ids = [...(v.refOrder || [])];
    for (const e of proj.edges) if (e.to === v.id && !ids.includes(e.from)) ids.push(e.from);
    return ids.map(id => nodeById(id)).filter(n => n && (n.kind === 'image' || n.kind === 'audio'));
  };
  const maxRefs = Math.max(2, ...segs.map(v => refsOfSeg(v).length));
  const colW = segColWidth(maxRefs);
  const baseX = Math.min(...segs.map(n => n.x)) - maxRefs * SEG_REF_W;
  const baseY = Math.min(...segs.map(n => n.y));
  const placed = new Set();
  segs.forEach((v, i) => {
    const pos = segPos(i, baseX, baseY, colW);
    refsOfSeg(v).forEach((r, ri) => {
      if (placed.has(r.id)) return; // 共享素材只靠首段放一次
      placed.add(r.id);
      r.x = pos.x + ri * SEG_REF_W; r.y = pos.y;
    });
    v.x = pos.x + Math.max(maxRefs, 2) * SEG_REF_W; v.y = pos.y;
  });
  save(); render();
  const cols = Math.ceil(segs.length / SEG_PER_COL);
  toast(`重新排版完成：${segs.length} 段，每列${SEG_PER_COL}段，共${cols}列横向排开，节点连线未动（Ctrl+Z可撤销）`, 9000);
}
async function importPack(file, mediaFiles, pos) {
  const text = await file.text();
  const { segs, endCard, ratio, yellowCards, publish } = parsePack(text);
  if (!segs.length) { toast(`「${file.name}」里没解析到生成段（要 ### G01（12秒）图1=… 标题 + 提示词代码块）`, 9000); return { used: new Set() }; }
  const used = new Set();
  const baseX = pos ? pos.x : 80;
  let baseY = pos ? pos.y : 80;
  if (proj.nodes.length && !pos) baseY = Math.max(...proj.nodes.map(n => n.y)) + 520;
  // 共享素材（定版板/参考声）跨段复用同一节点；画布上已有的同名素材也复用
  const shared = new Map();
  // 学别名：段内第一块定版板后缀（B1-xiaoqi→xiaoqi）对应说话人1的中文名
  const learned = {};
  for (const sg of segs) {
    const board = sg.images.map(im => normStem(im.label)).find(st => /^[a-z]+\d+[a-z]?[-_]/.test(st) && !/^f\d/.test(st));
    const sp1 = sg.audios[0] && /^[\u4e00-\u9fa5]+/.exec(sg.audios[0].name);
    if (board && sp1) learned[sp1[0]] = board.replace(/^[a-z]+\d+[a-z]?[-_]/, '');
  }
  // 已拖入画布的同名素材直接复用：按清洗后 stem 比对（占位键带 voice/ 前缀、
  // （原版）后缀时，精确键比对会对不上已在画布上的原版文件、另建空占位）
  const findExisting = (key, kind, title) => proj.nodes.find(n => n.kind === kind &&
    ((n.rel && (n.importKey === key || n.title === key ||
      (normStem(key) && (normStem(n.fileName || '') === normStem(key) || normStem(n.importKey || '') === normStem(key))) &&
      matchScore([key, title], n.fileName || n.title) >= 100)) ||
     // 旧版留下的空占位（键带（原版）后缀）也复用，不另建一个空的
     (!n.rel && n.importKey && normStem(n.importKey) === normStem(key) &&
      variantOfKeys([n.importKey, n.title]) === variantOfKeys([key, title]))));
  async function refNode(kind, key, title, matchToken, x, y, aliases) {
    if (shared.has(kind + ':' + key)) return shared.get(kind + ':' + key);
    let n = findExisting(key, kind, title);
    if (!n) {
      n = addNode(proj, kind, x, y, title);
      n.importKey = key;
      if (aliases && aliases.length) n.importAliases = aliases;
    }
    if (!n.rel) { // 新建或复用的空占位：同批文件里找匹配填入
      const f = matchFileFor(matchToken, mediaFiles, kind, aliases);
      if (f) { used.add(f); await importToNode(n, f); n.title = title; }
    }
    shared.set(kind + ':' + key, n);
    return n;
  }
  let matched = 0, placeholders = [];
  const colW = segColWidth(Math.max(2, ...segs.map(sg => sg.images.length + sg.audios.length)));
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const pos = segPos(i, baseX, baseY, colW); // 每列12段，超过横向换列
    const rowY = pos.y;
    const refs = [];
    let rx = pos.x;
    for (const im of s.images) {
      const title = im.token;
      const n = await refNode('image', im.token, title || im.token, im.token, rx, rowY);
      if (!refs.includes(n)) refs.push(n);
      rx += 360;
    }
    for (const au of s.audios) {
      const mark = au.variant === 'orig' ? '（原版）' : '';
      const n = await refNode('audio', au.name, au.name + mark + ' 参考声', au.name + mark, rx, rowY, aliasesForName(au.name, learned));
      if (!refs.includes(n)) refs.push(n);
      rx += 360;
    }
    refs.forEach(n => { if (n.rel) matched++; else if (!placeholders.includes(n.title)) placeholders.push(n.title); });
    const v = addNode(proj, 'video', Math.max(rx, pos.x + 720), rowY, s.code);
    v.prompt = s.prompt;
    v.seconds = Math.min(15, Math.max(5, s.seconds));
    v.ratio = ratio; v.model = 'wenxi'; v.resolution = '768p';
    if (s.notes.length) v.importNote = s.notes.join('；');
    v.subtitles = s.subtitles || [];
    v.bindings = s.bindings || [];
    v.yellowCard = (yellowCards || {})[s.code] || '';
    for (const r of refs) {
      if (!proj.edges.some(e => e.from === r.id && e.to === v.id))
        proj.edges.push({ id: uid(), from: r.id, to: v.id });
      if (!v.refOrder.includes(r.id)) v.refOrder.push(r.id);
    }
  }
  proj.timeline = proj.timeline || {};
  if (publish && (publish.title || publish.body)) proj.timeline.publish = publish;
  if (endCard) {
    proj.timeline.endLine1 = endCard.line1;
    proj.timeline.endLine2 = endCard.line2;
    proj.timeline.endSeconds = endCard.seconds;
  }
  save(); await render();
  const notes = segs.flatMap(s => s.notes);
  toast(`全套包导入完成：${segs.length} 段已建节点连线（每列${SEG_PER_COL}段，共${Math.ceil(segs.length / SEG_PER_COL)}列）` +
    (placeholders.length ? `；${placeholders.length} 个素材没匹配到文件（占位：${placeholders.join('、')}），把图包/音频拖进画布会自动填` : '；素材全部匹配') +
    (notes.length ? `；注意：${notes.join('；')}` : ''), 12000);
  return { used };
}
// 拖文件进画布：md 走全套包导入；素材先填占位节点，剩下的建新节点
async function handleCanvasDrop(files, pos) {
  const mds = files.filter(f => /\.md$|\.markdown$/i.test(f.name));
  const media = files.filter(f => !mds.includes(f));
  const used = new Set();
  for (const md of mds) {
    const r = await importPack(md, media, pos);
    r.used.forEach(f => used.add(f));
  }
  let i = 0, filled = 0, overwritten = 0;
  const failed = [];
  // 音频 7 秒版优先：同名原版+7秒版一起拖入时先填 7 秒版（原版占位有变体隔离，不会被抢）
  const ordered = [...media].sort((a, b) => (/7s/i.test(b.name) ? 1 : 0) - (/7s/i.test(a.name) ? 1 : 0));
  for (const f of ordered) {
    if (used.has(f)) continue;
    try {
      const kind = kindOfFile(f.name);
      // 占位填充：同分最高的一批占位全填（同人物多段参考声共用一个文件）
      const scored = proj.nodes.filter(n => !n.rel && n.kind === kind && (n.importKey || n.importAliases))
        .map(n => ({ n, sc: matchScore(nodeKeys(n), f.name) })).filter(x => x.sc >= 60);
      if (scored.length) {
        const top = Math.max(...scored.map(x => x.sc));
        for (const { n } of scored.filter(x => x.sc === top)) {
          const t = n.title;
          if (await importToNode(n, f)) { n.title = t; filled++; } else failed.push(f.name);
        }
        continue;
      }
      // 同名文件拖入画布自动覆盖同名素材节点（2026-12-20 SEV）：只认精确同名
      // （文件名/importKey/标题归一化 stem 相等且变体不冲突），不靠模糊分乱盖；
      // 同名副本一并覆盖保持一致，旧版进历史、Ctrl+Z可撤销，不弹窗。
      if (kind === 'image' || kind === 'audio' || kind === 'video') {
        const sameName = proj.nodes.filter(n => n.kind === kind && n.rel &&
          Math.max(matchScore(nodeKeys(n), f.name), matchScore([n.fileName || ''], f.name)) >= 100);
        if (sameName.length) {
          let any = false;
          for (const n of sameName) if (await replaceAsset(n, f)) { overwritten++; any = true; }
          if (any) continue;
        }
      }
      const n = addNode(proj, kind, pos.x + i * 340, pos.y + (mds.length ? 520 : 0));
      if (await importToNode(n, f)) i++; else { proj.nodes = proj.nodes.filter(x => x.id !== n.id); failed.push(f.name); }
    } catch (e) { failed.push(`${f.name}（${e.message || e}）`); } // 单文件失败不中断整批
  }
  save(); await render();
  const missing = proj.nodes.filter(n => !n.rel && n.importKey && (n.kind === 'image' || n.kind === 'audio'));
  if (filled || overwritten || missing.length || failed.length)
    toast((filled ? `素材填入占位 ${filled} 个` : '') +
      (overwritten ? `${filled ? '；' : ''}同名覆盖 ${overwritten} 个素材（旧版在历史里，Ctrl+Z可撤销）` : '') +
      (missing.length ? `；还缺 ${missing.length} 个（${[...new Set(missing.map(n => n.title))].join('、')}）` : (filled ? '；占位全填满' : '')) +
      (failed.length ? `；导入失败 ${failed.length} 个：${failed.join('、')}` : ''), 12000);
  await fillPlaceholdersFromOrphans(false);
}
// 游离素材节点（有文件、无连线）归位到同名占位：内容移入占位，删游离节点
async function fillPlaceholdersFromOrphans(manual) {
  const connected = new Set(proj.edges.flatMap(e => [e.from, e.to]));
  const orphans = proj.nodes.filter(n => n.rel && (n.kind === 'image' || n.kind === 'audio') && !connected.has(n.id));
  const pairs = [];
  for (const o of orphans) {
    const scored = proj.nodes.filter(n => !n.rel && n.kind === o.kind && (n.importKey || n.importAliases))
      .map(n => ({ n, sc: Math.max(matchScore(nodeKeys(n), o.fileName || o.title), matchScore(nodeKeys(n), o.title)) }))
      .filter(x => x.sc >= 60);
    if (scored.length) {
      const top = Math.max(...scored.map(x => x.sc));
      pairs.push({ o, targets: scored.filter(x => x.sc === top).map(x => x.n) });
    }
  }
  if (!pairs.length) { if (manual) toast('没有可归位的游离素材（先拖素材文件进画布，或占位已填满）'); return 0; }
  const desc = pairs.map(({ o, targets }) => `「${o.title}」→ ${targets.map(t => '「' + t.title + '」').join('、')}`).join('；');
  if (!(await askConfirm(`发现 ${pairs.length} 个游离素材可填入占位：${desc}。填入后删除游离节点，确定？`))) return 0;
  let filled = 0;
  for (const { o, targets } of pairs) {
    for (const t of targets) {
      if (t.rel) continue;
      t.rel = o.rel; t.fileName = o.fileName; t.duration = o.duration || 0; filled++;
      delete assetCache[t.rel];
    }
    proj.nodes = proj.nodes.filter(n => n.id !== o.id);
  }
  save(); await render();
  const missing = proj.nodes.filter(n => !n.rel && n.importKey && (n.kind === 'image' || n.kind === 'audio'));
  toast(`游离素材归位完成：填入占位 ${filled} 个` + (missing.length ? `；还缺 ${missing.length} 个（${[...new Set(missing.map(n => n.title))].join('、')}）` : '；占位全填满'), 9000);
  return filled;
}

// ---- 批量队列 ----
let batch = { running: false, stop: false, rows: new Map() }; // rows: nodeId -> {status,msg}
const segSort = (a, b) => {
  const na = /G(\d+)/i.exec(a.title), nb = /G(\d+)/i.exec(b.title);
  if (na && nb) return +na[1] - +nb[1];
  if (na) return -1; if (nb) return 1;
  return a.title.localeCompare(b.title);
};
const batchNodes = () => proj.nodes.filter(n => n.kind === 'video').sort(segSort);
function openBatch() {
  $('#batchPanel').classList.remove('hidden');
  const first = batchNodes()[0];
  if (first && MODELS[first.model]) $('#batchModel').value = first.model;
  const bl = $('#batchBudget'); if (bl) bl.value = +prefs().budgetLimit || 0;
  const bw = $('#batchBudgetWrap'); if (bw) bw.classList.toggle('hidden', !featOn('budgetGate'));
  syncBatchRes();
  renderBatch();
}
const batchForceOn = () => { const el = $('#batchForce'); return !!(el && el.checked); };
const budgetLimit = () => Math.max(0, +prefs().budgetLimit || 0);
function syncBatchRes() {
  const isM = $('#batchModel').value === 'autodl';
  $('#batchUpscaleWrap').classList.toggle('hidden', !isM);
  $('#batchWfWrap').classList.toggle('hidden', !isM);
  if (isM) { const f0 = batchNodes()[0]; if (f0) $('#batchMachineWf').value = f0.machineWorkflow === 'u24' ? 'u24' : 'qiye'; }
  if (isM) { const f = batchNodes()[0]; if (f && ['off','1080p','1440p'].includes(f.upscale)) $('#batchUpscale').value = f.upscale; }
  const mdl = MODELS[$('#batchModel').value] || MODELS.wenxi;
  const sel = $('#batchRes');
  const cur = sel.value;
  sel.innerHTML = mdl.res.map(r => `<option>${r}</option>`).join('');
  sel.value = mdl.res.includes(cur) ? cur : '768p';
}
function renderBatch() {
  const box = $('#batchRows');
  const nodes = batchNodes();
  if (!nodes.length) { box.innerHTML = '<div class="histEmpty">画布上还没有视频节点，先导入全套包或建段节点。</div>'; $('#batchTotal').textContent = ''; return; }
  let total = 0, ready = 0, blocked = 0;
  const force = batchForceOn();
  const bModel = $('#batchModel').value, bRes = $('#batchRes').value;
  box.innerHTML = '';
  for (const n of nodes) {
    const refs = refsOf(n);
    const pf = preflight(n, refs);
    const st = batch.rows.get(n.id) || {};
    const included = st.included !== false;
    const cost = estCost({ ...n, model: bModel, resolution: bModel === 'autodl' ? '768p' : bRes });
    if (included && (!pf.errs.length || force)) { total += cost; ready++; }
    if (included && pf.errs.length) blocked++;
    const row = document.createElement('div');
    row.className = 'batchRow' + (st.status ? ' ' + st.status : '');
    row.innerHTML = `
      <input type="checkbox" class="bInc" ${included ? 'checked' : ''} ${batch.running ? 'disabled' : ''}>
      <span class="bTitle">${esc(n.title)}</span>
      <span class="bMeta">${n.seconds}秒 · 图${pf.images.length} · Audio${pf.audios.length}${n.history?.length ? ' · 已有' + n.history.length + '版' : ''}</span>
      <span class="bPf">${pf.errs.map(e => `<span class="err">✕ ${esc(e)}</span>`).join(' ')}
        ${pf.warns.map(w => `<span class="warn">! ${esc(w)}</span>`).join(' ')}
        ${!pf.errs.length ? '<span class="ok">✓ 预检过</span>' : ''}
        ${n.importNote ? `<span class="warn">! ${esc(n.importNote)}</span>` : ''}</span>
      <span class="bCost">${bModel === 'autodl' ? '机器粗估 ¥' + cost.toFixed(2) : '约 ¥' + cost.toFixed(2)}</span>
      <span class="bStatus">${esc(st.msg || '')}</span>
      ${st.status === 'failed' && !batch.running ? '<button class="bRetry">重试</button>' : ''}`;
    row.querySelector('.bInc').addEventListener('change', (e) => {
      batch.rows.set(n.id, { ...st, included: e.target.checked });
      renderBatch();
    });
    const retry = row.querySelector('.bRetry');
    if (retry) retry.addEventListener('click', () => runBatch([n], true));
    box.appendChild(row);
  }
  const isMachine = $('#batchModel').value === 'autodl';
  const limit = featOn('budgetGate') ? budgetLimit() : 0;
  $('#batchTotal').textContent = `可跑 ${ready} 段${blocked ? (force ? ` · 含预检毙项强制跑 ${blocked} 段` : ` · 预检不过跳过 ${blocked} 段`) : ''} · ` +
    (isMachine ? `机器粗估约 ¥${total.toFixed(2)}（¥1.88/小时，段秒数×3折算，跑完记得关机）` : `总预估约 ¥${total.toFixed(2)}`) +
    (limit > 0 ? ` · 预算上限 ¥${limit.toFixed(2)}${total > limit ? ' ⚠ 已超限，开跑前会再确认' : ''}` : '');
  $('#batchStart').disabled = batch.running || !ready;
  $('#batchStart').textContent = batch.running ? '批量生成中…' : '全部生成';
  $('#batchStop').classList.toggle('hidden', !batch.running);
}
async function runBatch(list, isRetry = false, opts = {}) {
  if (batch.running) return;
  const model = $('#batchModel').value;
  // 通道统一套到本批段上
  list.forEach(n => { n.model = model; if (model !== 'autodl') n.resolution = $('#batchRes').value; else { n.upscale = $('#batchUpscale').value; n.machineWorkflow = $('#batchMachineWf').value; } });
  save();
  if (model === 'autodl' && !(machineState.status === 'running' && machineState.comfyReady)) {
    toast(`机器没开机或 ComfyUI 没就绪（当前：${machineLabel()}）。点顶栏「开机」等变绿再跑——批量不会自动开机计费。`, 10000);
    renderBatch(); return;
  }
  const total = list.reduce((s, n) => s + estCost(n), 0);
  const forceSegs = list.filter(n => preflight(n, refsOf(n)).errs.length);
  const force = !!opts.force || forceSegs.length > 0 && isRetry;
  // 预算闸：超上限先弹窗确认，取消不跑
  if (featOn('budgetGate') && budgetLimit() > 0 && total > budgetLimit()) {
    const okB = await askConfirm(`⚠ 超预算：本批 ${list.length} 段预估约 ¥${total.toFixed(2)}，超过预算上限 ¥${budgetLimit().toFixed(2)}（超 ¥${(total - budgetLimit()).toFixed(2)}）。\n通道 ${MODELS[model].label}${model === 'autodl' ? '，机器为段秒数×3粗估' : ''}。\n仍要跑？点取消不跑。`);
    if (!okB) { renderBatch(); toast('已取消：超预算未跑'); return; }
  }
  const ok = await askConfirm(isRetry
    ? `重试 ${list[0].title}？通道 ${MODELS[model].label}，预估约 ¥${total.toFixed(2)}。${forceSegs.length ? '\n⚠ 本段预检有毙：' + preflight(list[0], refsOf(list[0])).errs.join('；') + '\n确认后强制跑。' : ''}`
    : `批量生成 ${list.length} 段？通道 ${MODELS[model].label}${model === 'autodl' ? '（¥1.88/小时开机费，粗估约 ¥' + total.toFixed(2) + '，段秒数×3折算' + ($('#batchUpscale').value !== 'off' ? '，每段生成后超清 ' + $('#batchUpscale').value : '') + '）' : `，总预估约 ¥${total.toFixed(2)}`}。逐段排队跑，失败段可单独重试。${forceSegs.length ? '\n⚠ 含预检毙项强制跑 ' + forceSegs.length + ' 段：' + forceSegs.map(n => n.title).join('、') : ''}`);
  if (!ok) { renderBatch(); return; }
  batch.running = true; batch.stop = false;
  list.forEach(n => taskQueue(n, MODELS[model].label));
  renderBatch();
  let done = 0, failed = 0;
  for (const n of list) {
    if (batch.stop) { batch.rows.set(n.id, { ...batch.rows.get(n.id), status: '', msg: '已停止，未跑' }); taskFinish(n, false, '已停止，未跑'); continue; }
    batch.rows.set(n.id, { ...batch.rows.get(n.id), status: 'running', msg: '生成中…' });
    renderBatch();
    try {
      const r = await generateNode(n, { force });
      done++;
      batch.rows.set(n.id, { ...batch.rows.get(n.id), status: 'done',
        msg: `完成 第${n.history[n.history.length - 1].ver}版${r.upscale ? '（超清版）' : ''}${r.usage?.amount != null ? ' · 实扣 ' + r.usage.amount : ''}${r.upscaleError ? ' · 超清失败原版保留：' + r.upscaleError : ''}` });
    } catch (e) {
      failed++;
      batch.rows.set(n.id, { ...batch.rows.get(n.id), status: 'failed', msg: '失败：' + (e.message || e) });
    }
    renderBatch();
  }
  batch.running = false;
  save(); renderBatch(); render();
  toast(`批量结束：成功 ${done} 段${failed ? `，失败 ${failed} 段（行内可重试）` : ''}${batch.stop ? '，已按停止跳过剩余' : ''}`, 10000);
}
function initBatch() {
  $('#batchBtn').onclick = openBatch;
  const tb = $('#taskBtn');
  if (tb) tb.onclick = () => { const p = $('#taskPanel'); p.classList.toggle('hidden'); renderTasks(); };
  const tc = $('#taskClose'); if (tc) tc.onclick = () => $('#taskPanel').classList.add('hidden');
  const tcl = $('#taskClear'); if (tcl) tcl.onclick = () => { [...genTasks.values()].filter(t => t.status === 'done' || t.status === 'failed').forEach(t => genTasks.delete(t.nodeId)); renderTasks(); };
  $('#batchClose').onclick = () => $('#batchPanel').classList.add('hidden');
  $('#batchPanel').addEventListener('pointerdown', (e) => { if (e.target.id === 'batchPanel') $('#batchPanel').classList.add('hidden'); });
  $('#batchModel').addEventListener('change', () => {
    syncBatchRes();
    const model = $('#batchModel').value;
    batchNodes().forEach(n => { n.model = model; if (model !== 'autodl') n.resolution = $('#batchRes').value; else { n.upscale = $('#batchUpscale').value; n.machineWorkflow = $('#batchMachineWf').value; } });
    save(); renderBatch();
  });
  $('#batchUpscale').addEventListener('change', () => {
    batchNodes().forEach(n => n.upscale = $('#batchUpscale').value);
    save(); renderBatch();
  });
  $('#batchRes').addEventListener('change', () => {
    if ($('#batchModel').value !== 'autodl')
      batchNodes().forEach(n => n.resolution = $('#batchRes').value);
    save(); renderBatch();
  });
  const blEl = $('#batchBudget');
  if (blEl) blEl.addEventListener('change', () => {
    prefs().budgetLimit = Math.max(0, +blEl.value || 0); save(); renderBatch();
    toast(prefs().budgetLimit > 0 ? `预算上限已设 ¥${prefs().budgetLimit.toFixed(2)}（超限开跑前弹窗确认）` : '预算上限已取消（0=不限）');
  });
  const bfEl = $('#batchForce');
  if (bfEl) bfEl.addEventListener('change', renderBatch);
  $('#batchStart').onclick = () => {
    const force = batchForceOn();
    const list = batchNodes().filter(n => {
      const st = batch.rows.get(n.id) || {};
      return st.included !== false && (force || !preflight(n, refsOf(n)).errs.length) && !n.generating;
    });
    if (list.length) runBatch(list, false, { force });
    else toast('没有可跑的段：预检不过的段默认跳过，勾「含毙项强制跑」才带上');
  };
  $('#batchStop').onclick = () => { batch.stop = true; toast('当前段跑完后停止，后面的不跑'); };
  $('#importPackBtn').onclick = () => $('#importPackFiles').click();
  const fillBtn = $('#fillPlaceholdersBtn');
  if (fillBtn) fillBtn.onclick = () => fillPlaceholdersFromOrphans(true);
  const rlBtn = $('#relayoutBtn');
  if (rlBtn) rlBtn.onclick = () => relayoutSegments();
  $('#importPackFiles').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    if (files.length) await handleCanvasDrop(files, screenToWorld(innerWidth / 2 - 400, 140));
  });
}

// ---- 主体资产库 ----
// data.subjects: [{id,name,imageRel,audioRel,at}] 全局存，跨画布复用。
// 素材文件在 assets/_subjects/ 下。拖到画布建图+音频节点；
// 拖到视频节点自动挂图挂声（板排下一个图号、声排下一个 Audio 号）。
const subjects = () => (Array.isArray(data.subjects) ? data.subjects : (data.subjects = []));
async function createSubject(name, imagePath, audioPath) {
  name = String(name || '').trim();
  if (!name) throw new Error('主体名称不能为空');
  if (!imagePath && !audioPath) throw new Error('定版板和参考声至少选一个');
  const subj = { id: uid(), name, imageRel: '', audioRel: '', at: Date.now() };
  if (imagePath) subj.imageRel = (await window.api.importAsset({ srcPath: imagePath, projectId: '_subjects', nodeId: subj.id + '-board' })).rel;
  if (audioPath) subj.audioRel = (await window.api.importAsset({ srcPath: audioPath, projectId: '_subjects', nodeId: subj.id + '-voice' })).rel;
  subjects().push(subj); save();
  return subj;
}
async function subjectFromSelection() {
  const picked = proj.nodes.filter(n => selIds.has(n.id) && n.rel);
  const img = picked.find(n => n.kind === 'image');
  const aud = picked.find(n => n.kind === 'audio');
  if (!img && !aud) { toast('先选中一个图片节点（定版板）和/或一个音频节点（参考声），再点存选中为主体', 8000); return; }
  const name = await askText('主体名称', (img || aud).title.replace(/\s*(定版板|参考声)$/, ''));
  if (!name) return;
  const subj = { id: uid(), name, imageRel: img ? img.rel : '', audioRel: aud ? aud.rel : '', at: Date.now() };
  subjects().push(subj); save(); renderSubjects();
  toast(`主体「${name}」已存${img ? '（定版板）' : ''}${aud ? '（参考声）' : ''}，跨画布可用`);
}
function placeSubject(subjId, pos, videoNode) {
  const subj = subjects().find(s => s.id === subjId);
  if (!subj) return null;
  const made = [];
  let x = videoNode ? videoNode.x - 380 : pos.x;
  let y = videoNode ? videoNode.y : pos.y;
  if (subj.imageRel) {
    const n = addNode(proj, 'image', x, y, subj.name + ' 定版板');
    n.rel = subj.imageRel; n.importKey = subj.name; made.push(n); y += 340;
  }
  if (subj.audioRel) {
    const n = addNode(proj, 'audio', x, y, subj.name + ' 参考声');
    n.rel = subj.audioRel; n.importKey = subj.name; made.push(n);
  }
  if (videoNode) {
    for (const n of made) {
      if (!proj.edges.some(e => e.from === n.id && e.to === videoNode.id))
        proj.edges.push({ id: uid(), from: n.id, to: videoNode.id });
      if (!videoNode.refOrder.includes(n.id)) videoNode.refOrder.push(n.id);
    }
    const refs = refsOf(videoNode);
    const imgNo = refs.filter(r => r.kind === 'image' && r.rel).length;
    const audNo = refs.filter(r => r.kind === 'audio' && r.rel).length;
    toast(`主体「${subj.name}」已挂到 ${videoNode.title}：板是图${imgNo}、声是 Audio${audNo}，顺序不对在生成器里左右调`);
  } else toast(`主体「${subj.name}」已放到画布，连线到视频节点即可挂图挂声`);
  save(); render();
  return made;
}
async function deleteSubject(subjId) {
  const subj = subjects().find(s => s.id === subjId);
  if (!subj) return;
  if (!(await askConfirm(`删除主体「${subj.name}」？画布上已放的节点不受影响。`))) return;
  data.subjects = subjects().filter(s => s.id !== subjId);
  save(); renderSubjects();
  // 文件没被任何画布/主体引用才删
  for (const rel of [subj.imageRel, subj.audioRel]) {
    if (rel && relRefCount(rel) === 0 && !subjects().some(s => s.imageRel === rel || s.audioRel === rel)) {
      try { await window.api.deleteAsset(rel); } catch {}
    }
  }
  toast(`主体「${subj.name}」已删除`);
}
async function renderSubjects() {
  const box = $('#subjList');
  const list = subjects();
  if (!list.length) { box.innerHTML = '<div class="histEmpty">还没有主体。上面填名称、选定版板和参考声新建，或选中画布上的图+音频节点存为主体。</div>'; return; }
  box.innerHTML = '';
  for (const s of list) {
    const card = document.createElement('div');
    card.className = 'subjCard'; card.draggable = true; card.dataset.subj = s.id;
    card.title = '拖到画布建节点，拖到视频节点自动挂图挂声';
    card.innerHTML = `${s.imageRel ? `<img src="${await assetUrl(s.imageRel)}" draggable="false">` : '<div class="noImg">无定版板</div>'}
      <div class="sMeta"><b>${esc(s.name)}</b> <span>${s.imageRel ? '有板' : '无板'} · ${s.audioRel ? '有声' : '无声'}</span></div>
      <div class="sOps"><button class="sPlace">放到画布</button><button class="sAttach">挂到选中视频</button>
      <button class="sRename">改名</button><button class="sDel">删除</button></div>`;
    card.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', 'subject:' + s.id);
      e.dataTransfer.effectAllowed = 'copy';
    });
    card.querySelector('.sPlace').onclick = () => { $('#subjectsPanel').classList.add('hidden'); placeSubject(s.id, screenToWorld(innerWidth / 2 - 160, innerHeight / 2 - 160)); };
    card.querySelector('.sAttach').onclick = () => {
      const v = nodeById(selId);
      if (!v || v.kind !== 'video') { toast('先在画布上选中一个视频节点，再点挂到选中视频'); return; }
      $('#subjectsPanel').classList.add('hidden'); placeSubject(s.id, null, v);
    };
    card.querySelector('.sRename').onclick = async () => {
      const name = await askText('主体名称', s.name);
      if (name) { s.name = name; save(); renderSubjects(); }
    };
    card.querySelector('.sDel').onclick = () => deleteSubject(s.id);
    box.appendChild(card);
  }
}
function initSubjects() {
  $('#subjectsBtn').onclick = () => { $('#subjectsPanel').classList.remove('hidden'); renderSubjects(); };
  $('#subjectsClose').onclick = () => $('#subjectsPanel').classList.add('hidden');
  $('#subjectsPanel').addEventListener('pointerdown', (e) => { if (e.target.id === 'subjectsPanel') $('#subjectsPanel').classList.add('hidden'); });
  $('#subjCreate').onclick = async () => {
    const name = $('#subjName').value.trim();
    const imgF = $('#subjImage').files[0], audF = $('#subjAudio').files[0];
    try {
      const subj = await createSubject(name,
        imgF ? window.api.getPathForFile(imgF) : '', audF ? window.api.getPathForFile(audF) : '');
      $('#subjName').value = ''; $('#subjImage').value = ''; $('#subjAudio').value = '';
      renderSubjects();
      toast(`主体「${subj.name}」已建，拖到画布或视频节点上用`);
    } catch (e) { toast(e.message || String(e), 8000); }
  };
  $('#subjFromSel').onclick = subjectFromSelection;
}

// ---- 机器闲置自动关机 ----
// 队列跑完且无生成任务闲置 N 分钟（默认开、10 分钟）自动关机防忘关烧钱；
// 关机前 1 分钟横幅倒计时可取消（取消后顺延一个周期）；
// 关机走 autodlPowerOff 队列核查，队列里有任务（可能是用户自己的）就不关。
const prefs = () => (data.prefs && typeof data.prefs === 'object' ? data.prefs : (data.prefs = {}));
const idleCfg = () => ({ enabled: prefs().idleShutdownEnabled !== false, minutes: Math.max(0.05, +prefs().idleMinutes || 10) });
let idleSince = 0, idleSnoozeUntil = 0, idleFiring = false;
function machineBusyNow() {
  return batch.running || proj.nodes.some(n => n.generating);
}
async function idleTick() {
  const cfg = idleCfg();
  const banner = $('#idleBanner');
  if (!cfg.enabled || machineState.status !== 'running' || machineBusyNow() || idleFiring) {
    idleSince = 0; banner.classList.add('hidden'); return;
  }
  const now = Date.now();
  if (!idleSince) idleSince = now;
  const deadline = Math.max(idleSince + cfg.minutes * 60000, idleSnoozeUntil);
  const remainMs = deadline - now;
  if (remainMs > 60000) { banner.classList.add('hidden'); return; }
  if (remainMs > 0) {
    banner.classList.remove('hidden');
    $('#idleText').textContent = `机器闲置已久，${Math.ceil(remainMs / 1000)} 秒后自动关机停止计费（¥1.88/小时）`;
    return;
  }
  // 到点关机：先核队列，有任务不关并顺延
  idleFiring = true; banner.classList.add('hidden');
  try {
    const r = await window.api.autodlPowerOff({});
    if (r.needsConfirm) {
      idleSnoozeUntil = Date.now() + cfg.minutes * 60000;
      toast(`闲置自动关机已取消：队列里还有 ${r.running} 发在跑、${r.pending} 发排队，不冲任务`, 10000);
    } else {
      machineState = r; renderMachine();
      toast('机器闲置超时，已自动关机停止计费', 10000);
    }
  } catch (e) {
    idleSnoozeUntil = Date.now() + cfg.minutes * 60000;
    toast('闲置自动关机失败：' + (e.message || e), 10000);
  } finally { idleFiring = false; idleSince = 0; refreshMachine(); }
}
function initIdle() {
  $('#idleCancel').onclick = () => {
    idleSnoozeUntil = Date.now() + idleCfg().minutes * 60000;
    $('#idleBanner').classList.add('hidden');
    toast('已取消本次自动关机，机器继续运行计费中');
  };
  setInterval(idleTick, 1000);
}

// ---- 成本账本 ----
// data.ledger 由 recordLedger 在每次生成成功/失败时记账（v1.3 起）。
const ledger = () => (Array.isArray(data.ledger) ? data.ledger : (data.ledger = []));
function ledgerSummary() {
  const byStory = new Map();
  for (const e of ledger()) {
    const key = e.projectId || e.projectName;
    if (!byStory.has(key)) byStory.set(key, { name: e.projectName || '未命名', total: 0, success: 0, failed: 0, zzai: 0, machine: 0, nodes: new Map() });
    const s = byStory.get(key);
    s.name = e.projectName || s.name;
    s.total++;
    if (e.status === 'success') s.success++; else s.failed++;
    const amt = e.amount != null ? +e.amount : 0;
    if (String(e.model || '').startsWith('autodl')) s.machine += amt; else s.zzai += amt;
    const nk = e.nodeTitle || e.nodeId;
    if (!s.nodes.has(nk)) s.nodes.set(nk, { title: nk, count: 0, amount: 0 });
    const nd = s.nodes.get(nk); nd.count++; nd.amount += amt;
  }
  return [...byStory.values()];
}
function ledgerCsv() {
  const head = '时间,故事,段,通道,秒数,分辨率,状态,金额,预估,任务号,错误';
  const cell = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const rows = ledger().map(e => [
    new Date(e.at).toLocaleString('zh-CN'), e.projectName, e.nodeTitle,
    MODELS[e.model]?.label || e.model, e.seconds, e.resolution,
    e.status === 'success' ? '成功' : '失败',
    e.amount != null ? e.amount : '', e.estimate ?? '', e.taskId, e.error,
  ].map(cell).join(','));
  return [head, ...rows].join('\r\n');
}
function renderLedger() {
  const sum = ledgerSummary();
  $('#ledgerSummary').innerHTML = sum.length ? sum.map(s => `
    <div class="ledgerCard"><div class="ledgerTotal">「${esc(s.name)}」本故事总成本 ¥${(s.zzai + s.machine).toFixed(2)}</div>
      生成 ${s.total} 发（成功 ${s.success} · 失败 ${s.failed}）<br>
      真真实扣 ¥${s.zzai.toFixed(2)} · 机器折算约 ¥${s.machine.toFixed(2)}<br>
      <span>${[...s.nodes.values()].sort((a, b) => b.amount - a.amount)
        .map(n => `${esc(n.title)} ${n.count}发 ¥${n.amount.toFixed(2)}`).join(' · ')}</span></div>`).join('')
    : '<div class="histEmpty">还没有账目。生成一次后，每一发（成功/失败）都会记在这里。</div>';
  const rows = [...ledger()].reverse().slice(0, 200);
  $('#ledgerRows').innerHTML = rows.map(e => `
    <div class="ledgerRow"><span>${fmtHistTime(e.at)}</span><span>${esc(e.projectName)}</span>
      <b>${esc(e.nodeTitle)}</b><span>${esc(MODELS[e.model]?.label || e.model)} ${e.seconds}秒 ${esc(e.resolution)}</span>
      <span class="${e.status === 'success' ? 'ok' : 'bad'}">${e.status === 'success' ? '成功' : '失败'}</span>
      ${e.error ? `<span class="bad">${esc(e.error)}</span>` : ''}
      <span class="amt">${e.amount != null ? '¥' + (+e.amount).toFixed(3) : '金额未知'}</span></div>`).join('');
}
function initLedger() {
  $('#ledgerBtn').onclick = () => { $('#ledgerPanel').classList.remove('hidden'); renderLedger(); };
  $('#ledgerClose').onclick = () => $('#ledgerPanel').classList.add('hidden');
  $('#ledgerPanel').addEventListener('pointerdown', (e) => { if (e.target.id === 'ledgerPanel') $('#ledgerPanel').classList.add('hidden'); });
  $('#ledgerExport').onclick = async () => {
    if (!ledger().length) { toast('账本是空的，先生成一发再导出'); return; }
    const r = await window.api.exportLedger({ csv: ledgerCsv(), name: `成本账本-${proj.name}.csv` });
    if (!r.canceled) toast('账本已导出到 ' + r.path);
  };
}

// ---- 声音设计 / 音效轨规划（v1.26.1）----
// 混合配音五层：对白100%基准 / 环境底噪8-12% / 动作音效贴动作帧35-60% /
// 情绪音效只在转折同秒≤2 / 音乐台词下12-18%、无台词25-35%、高潮40% /
// 金句前抽空留静默0.5-1秒。规划默认开、总音量默认50%压住不盖人声，可关。
// SFX-LOGIC-START 纯逻辑（沙箱单测抽取本块验证，勿依赖 DOM/proj）
const SFX_CATS = ['底噪', '动作', '情绪', '转场', '静默'];
const SFX_AMBIENT_RULES = [
  { keys: ['雨', '暴雨', '下雨'], name: '雨声底噪', vol: 0.10, match: ['雨声', '下雨', 'rain'] },
  { keys: ['风', '刮风'], name: '风声底噪', vol: 0.09, match: ['风声', 'wind'] },
  { keys: ['街道', '马路', '国道', '路边', '车流'], name: '街道车流底噪', vol: 0.09, match: ['街道', '车流', '马路', 'traffic'] },
  { keys: ['医院', '病房', '走廊'], name: '医院走廊底噪', vol: 0.08, match: ['医院', '走廊', 'hospital'] },
  { keys: ['厨房', '食堂', '做饭'], name: '厨房底噪', vol: 0.08, match: ['厨房', '食堂', 'kitchen'] },
  { keys: ['教室', '学校', '校园'], name: '校园底噪', vol: 0.08, match: ['校园', '教室', 'school'] },
  { keys: ['市场', '菜市场', '店铺', '店里', '小店'], name: '市集店铺底噪', vol: 0.09, match: ['市场', '市集', '店铺', 'market'] },
  { keys: ['院子', '村里', '村口', '田里', '山里', '河边', '户外', '地里'], name: '户外乡村底噪', vol: 0.09, match: ['乡村', '院子', '户外', '田野', 'countryside'] },
  { keys: ['夜里', '夜晚', '深夜', '晚上'], name: '夜晚虫鸣底噪', vol: 0.08, match: ['虫鸣', '夜晚', 'cricket', 'night'] },
  { keys: ['客厅', '屋里', '房间', '家里', '卧室', '室内'], name: '室内房间底噪', vol: 0.08, match: ['房间', '室内', 'room tone'] },
];
const SFX_ACTION_RULES = [
  { keys: ['敲门'], name: '敲门声', vol: 0.50, match: ['敲门', 'knock'] },
  { keys: ['开门', '推门', '关门', '门开了', '门关上'], name: '开关门声', vol: 0.45, match: ['开门', '关门', '门声', 'door'] },
  { keys: ['脚步', '走来', '跑来', '走进', '跑进', '奔跑', '跑向', '走出', '跑出'], name: '脚步声', vol: 0.40, match: ['脚步', 'footstep', '走路', '跑步'] },
  { keys: ['碗', '筷', '盘子', '吃饭', '盛饭'], name: '碗筷声', vol: 0.35, match: ['碗筷', '碗', '筷', '餐具'] },
  { keys: ['水龙头', '倒水', '流水', '洗手', '洗碗', '河水', '水声', '喝水', '水杯'], name: '水声', vol: 0.40, match: ['水声', '流水', '水龙头', 'water'] },
  { keys: ['狗叫', '狗吠', '汪汪', '叫了两声'], name: '狗叫声', vol: 0.55, match: ['狗叫', '汪', 'bark', 'dog'] },
  { keys: ['猫叫', '喵'], name: '猫叫声', vol: 0.45, match: ['猫叫', '喵', 'meow', 'cat'] },
  { keys: ['电话响', '手机响', '铃声', '来电'], name: '电话铃声', vol: 0.50, match: ['铃声', '电话', 'ring'] },
  { keys: ['刹车', '摩托', '汽车', '开车'], name: '车辆声', vol: 0.50, match: ['刹车', '车辆', '摩托', '汽车', 'car'] },
  { keys: ['刨土', '刨开', '刨'], name: '刨土声', vol: 0.45, match: ['刨土', '刨', 'dig'] },
  { keys: ['钥匙', '锁门', '开锁'], name: '钥匙锁声', vol: 0.40, match: ['钥匙', '锁', 'key'] },
  { keys: ['拍桌', '敲桌', '敲打'], name: '敲击声', vol: 0.45, match: ['敲击', '拍桌', 'tap'] },
  { keys: ['雨打', '雨点'], name: '雨打窗声', vol: 0.40, match: ['雨打', '雨点'] },
];
const SFX_EMOTION_RULES = [
  { keys: ['突然', '猛地', '撞上', '倒下', '摔倒', '晕倒', '出血', '救命'], name: '情绪重击 impact', vol: 0.55, match: ['impact', '重击', '撞击'] },
  { keys: ['愣住', '怔住', '僵住', '没想到', '原来', '竟然', '崩溃', '跪下', '去世', '死了', '哽咽', '哭出声'], name: '心跳声', vol: 0.35, match: ['心跳', 'heartbeat'] },
  { keys: ['转折', '反转', '揭示', '真相'], name: '情绪上升 riser', vol: 0.30, match: ['riser', '上升', '情绪上升'] },
];
const SFX_TRANSITION_KEYS = ['第二天', '多年后', '后来', '回忆', '闪回', '切到', '转场', '与此同时', '几天后', '那一年'];
const sfxRound1 = (x) => Math.round(x * 10) / 10;
// 从画布音频节点按标题/文件名关键词匹配音效文件；参考声/配乐节点不冒充音效
function matchSfxFile(matchKeys, audioNodes) {
  const keys = (matchKeys || []).map(k => String(k).toLowerCase()).filter(Boolean);
  if (!keys.length) return null;
  for (const a of audioNodes || []) {
    if (!a || !a.rel) continue;
    const title = String(a.title || '');
    if (/参考声|参考音|人声|配音|片外词|bgm|音乐|配乐/i.test(title)) continue;
    const hay = (title + ' ' + String(a.fileName || '')).toLowerCase();
    if (keys.some(k => hay.includes(k))) return a;
  }
  return null;
}
// seg: {title, text, dur, hasDialogue, index, total, musicMode?} → cues[]
// 每段必有底噪+静默（关键词没命中也不空段）；动作最多3个贴关键词位置估进点；
// 情绪最多1个（同秒≤2）；转场只在时间/场景跳跃词命中时给。
function planSfxForSegment(seg, audioNodes) {
  const text = String((seg && seg.text) || '');
  const dur = Math.max(2, +(seg && seg.dur) || 12);
  const clampAt = (x) => sfxRound1(Math.min(Math.max(0, x), Math.max(0, dur - 0.3)));
  const posAt = (pos) => clampAt(0.5 + (pos / Math.max(1, text.length)) * Math.max(1, dur - 1.5));
  const cues = [];
  const add = (cat, rule, at, why) => {
    const cue = { cat, name: rule.name, at: clampAt(at), vol: rule.vol, why };
    if (cat !== '静默') {
      const hit = matchSfxFile(rule.match, audioNodes);
      if (hit) { cue.rel = hit.rel; cue.nodeTitle = hit.title; }
    }
    cues.push(cue); return cue;
  };
  const amb = SFX_AMBIENT_RULES.find(r => r.keys.some(k => text.includes(k)));
  if (amb) add('底噪', amb, 0, `命中场景词「${amb.keys.find(k => text.includes(k))}」，全程垫底${Math.round(amb.vol * 100)}%不盖人声`);
  else add('底噪', { name: '通用环境底噪（按场景选文件）', vol: 0.08, match: ['通用底噪', '环境底噪', 'ambience', 'room tone'] }, 0, '没命中场景词也给底噪：全程垫底8%不盖人声，文件按场景选');
  const actions = [];
  for (const r of SFX_ACTION_RULES) {
    let best = -1, bestKey = '';
    for (const k of r.keys) { const p = text.indexOf(k); if (p >= 0 && (best < 0 || p < best)) { best = p; bestKey = k; } }
    if (best >= 0) actions.push({ rule: r, pos: best, key: bestKey });
  }
  actions.sort((a, b) => a.pos - b.pos).slice(0, 3)
    .forEach(a => add('动作', a.rule, posAt(a.pos), `命中「${a.key}」，贴动作帧进，${Math.round(a.rule.vol * 100)}%（35-60%档）`));
  const emo = SFX_EMOTION_RULES.find(r => r.keys.some(k => text.includes(k)));
  if (emo) {
    const key = emo.keys.find(k => text.includes(k));
    const at = emo.name.includes('impact') ? posAt(text.indexOf(key)) : Math.max(0.5, dur * 0.55);
    add('情绪', emo, at, `命中转折词「${key}」，只在转折点进（同秒情绪音效≤2，此处1个），${Math.round(emo.vol * 100)}%`);
  }
  const trKey = SFX_TRANSITION_KEYS.find(k => text.includes(k));
  if (trKey) add('转场', { name: '转场 whoosh', vol: 0.30, match: ['whoosh', '转场'] }, 0, `命中「${trKey}」时间/场景跳跃，段首转场30%`);
  if (seg && seg.hasDialogue)
    add('静默', { name: '金句前静默（抽空0.8秒）', vol: 0, match: [] }, Math.max(0.5, dur - 2.8), '金句前音乐/音效抽空留静默0.5-1秒，只作标记不播');
  else
    add('静默', { name: '段尾静默留白（0.5秒）', vol: 0, match: [] }, Math.max(0.5, dur - 1.2), '无台词段尾留白0.5秒，只作标记不播');
  const order = Object.fromEntries(SFX_CATS.map((c, i) => [c, i]));
  return cues.sort((a, b) => a.at - b.at || order[a.cat] - order[b.cat]);
}
function planSfxForSegments(segs, audioNodes) {
  const out = {};
  (segs || []).forEach((s, i) => {
    out[s.id] = planSfxForSegment({ ...s, index: i, total: (segs || []).length }, audioNodes);
  });
  return out;
}
// 音乐点建议（五层里的音乐层；时间线已有音乐点时按 mode 说清层级）
function sfxMusicPoint(seg) {
  const mode = seg && seg.musicMode;
  if (mode === 'mute') return '音乐抽空渐弱留底，金句前留静默0.5-1秒';
  if (mode === 'full') return '音乐砸满到高潮档40%，金句落点前收住';
  if (mode === 'raise') return '无台词空镜音乐抬到25-35%';
  if (mode === 'fadein') return '音乐进点淡入，台词下压到12-18%';
  if (mode === 'fadeout') return '音乐段尾淡出，黑屏2秒收干净';
  if (seg && seg.hasDialogue) return '音乐台词下压到12-18%，不盖人声';
  return '无台词段音乐25-35%，高潮段才到40%';
}
const sfxCueFileState = (cue) => cue.cat === '静默' ? '标记（不播）' : cue.rel ? `已挂文件「${cue.nodeTitle || cue.rel}」` : '待选文件';
const formatSfxCueLine = (segTitle, cue) =>
  `${segTitle}｜${cue.cat}｜${cue.name}｜进点+${(+cue.at || 0).toFixed(1)}秒｜音量${Math.round((+cue.vol || 0) * 100)}%｜${sfxCueFileState(cue)}${cue.why ? '｜' + cue.why : ''}`;
// 逐镜声音清单文本（声音设计卡交付物）：五层逐段写满，没命中的层也明说
function buildSoundDesignText(rows) {
  const lines = ['逐镜声音清单（声音设计）· ' + new Date().toLocaleString('zh-CN'),
    '五层层级：对白100%基准｜环境底噪8-12%｜动作音效贴动作帧35-60%｜情绪音效只在转折同秒≤2｜音乐台词下12-18%、无台词25-35%、高潮40%｜金句前抽空留静默0.5-1秒。',
    '音效轨总音量默认50%压住不盖人声；待选文件=画布音频节点没匹配到，不假装有声，选好文件再进预览/成片。', ''];
  for (const r of rows || []) {
    lines.push(`## ${r.title}（${(+r.dur || 0).toFixed(1)}秒）`);
    lines.push(`- 对白层：100%基准${r.hasDialogue ? '（本段有台词，其余层全部让位）' : '（本段无台词）'}`);
    for (const cat of SFX_CATS) {
      const cs = (r.cues || []).filter(c => c.cat === cat);
      if (!cs.length) { lines.push(`- ${cat}层：无（不硬加）`); continue; }
      for (const c of cs)
        lines.push(`- ${cat}层：${c.name}｜进点+${(+c.at || 0).toFixed(1)}秒｜音量${Math.round((+c.vol || 0) * 100)}%｜${sfxCueFileState(c)}${c.why ? '｜' + c.why : ''}`);
    }
    lines.push(`- 音乐层：${sfxMusicPoint(r)}`);
    lines.push('');
  }
  if (!(rows || []).length) lines.push('（画布上还没有视频/分镜段，先导入全套包或建段再生成）');
  return lines.join('\n');
}
// SFX-LOGIC-END

// 时间线音效轨状态：cfg.sfxOn 默认开规划（关掉预览/导出都不出音效），
// cfg.sfxVol 总音量默认50%，cfg.sfxCues={nodeId:[{cat,name,at,vol,rel?,nodeTitle?,why?}]}
const sfxFeatOn = () => featOn('soundDesign');
const sfxOn = () => sfxFeatOn() && timelineCfg().sfxOn !== false;
const sfxMaster = () => { const v = timelineCfg().sfxVol; return v != null ? Math.min(1, Math.max(0, +v)) : 0.5; };
const sfxSegText = (n) => [n.title, n.prompt, (n.subtitles || []).join(' '), n.yellowCard, n.importNote].filter(Boolean).join('\n');
function tlSfxCounts() {
  const cfg = timelineCfg();
  let total = 0, matched = 0, pending = 0;
  for (const n of timelineNodes().filter(tlIncluded))
    for (const c of (cfg.sfxCues || {})[n.id] || []) {
      total++;
      if (c.cat !== '静默') { if (c.rel) matched++; else pending++; }
    }
  return { total, matched, pending };
}
function tlAutoSfx() {
  if (!sfxFeatOn()) { toast('「声音设计/音效轨」开关已关，先在设置打开'); return; }
  const nodes = timelineNodes().filter(tlIncluded);
  if (!nodes.length) { toast('没有可配音效的段（先生成并勾选段）'); return; }
  const audioNodes = proj.nodes.filter(n => n.kind === 'audio' && n.rel);
  const cfg = timelineCfg();
  cfg.sfxCues = planSfxForSegments(nodes.map(n => ({
    id: n.id, title: n.title, text: sfxSegText(n), dur: tlDur(n) || n.seconds || 12,
    hasDialogue: !!dialogueOf(n).trim(),
  })), audioNodes);
  cfg.sfxOn = true;
  if (cfg.sfxVol == null) cfg.sfxVol = 0.5;
  save(); renderTimeline();
  const c = tlSfxCounts();
  toast(`自动配音效完成：${nodes.length} 段共 ${c.total} 条（已挂文件 ${c.matched} 条，待选文件 ${c.pending} 条不假装有声）；总音量${Math.round(sfxMaster() * 100)}%压住不盖人声，可逐条删`, 9000);
}
function tlSfxListText() {
  const cfg = timelineCfg();
  const nodes = timelineNodes().filter(tlIncluded);
  const c = tlSfxCounts();
  const lines = [`# ${proj.name} 音效轨逐段清单`, '',
    `音效轨：${sfxOn() ? '开' : '关'} · 总音量 ${Math.round(sfxMaster() * 100)}% · 共 ${c.total} 条（已挂文件 ${c.matched} · 待选文件 ${c.pending}，待选不进预览/成片）`,
    '层级：对白100%基准｜底噪8-12%｜动作35-60%贴动作帧｜情绪只在转折同秒≤2｜音乐台词下12-18%/无台词25-35%/高潮40%｜金句前静默0.5-1秒', ''];
  for (const n of nodes) {
    const cues = (cfg.sfxCues || {})[n.id] || [];
    lines.push(`## ${n.title}（${tlDur(n).toFixed(1)}秒）`);
    if (!cues.length) lines.push('- （还没配：点「自动配音效」生成）');
    for (const cue of cues) lines.push('- ' + formatSfxCueLine(n.title, cue));
    lines.push('');
  }
  return lines.join('\n');
}
function renderSfxPlan() {
  const bar = $('#tlSfxPlan');
  if (!bar) return;
  bar.style.display = sfxFeatOn() ? '' : 'none';
  if (!sfxFeatOn()) return;
  const cfg = timelineCfg();
  const pct = Math.round(sfxMaster() * 100);
  $('#tlSfxPlanVol').value = pct; $('#tlSfxPlanVolVal').textContent = pct + '%';
  const c = tlSfxCounts();
  $('#tlSfxPlanSummary').textContent = c.total
    ? `共 ${c.total} 条 · 已挂文件 ${c.matched} · 待选文件 ${c.pending}（待选不进预览/成片）`
    : '还没配：点「自动配音效」按段标题/提示词/台词关键词生成';
  const list = $('#tlSfxPlanList');
  const nodes = timelineNodes().filter(tlIncluded);
  const rows = [];
  for (const n of nodes)
    ((cfg.sfxCues || {})[n.id] || []).forEach((cue, i) => rows.push({ n, cue, i }));
  list.innerHTML = rows.length ? rows.map(({ n, cue, i }) =>
    `<div class="sfxPlanRow"><span class="sfxSeg">${esc(n.title)}</span><span class="sfxCat">${esc(cue.cat)}</span>` +
    `<span class="sfxName">${esc(cue.name)}</span><span>进点+${(+cue.at || 0).toFixed(1)}秒</span>` +
    `<span>音量${Math.round((+cue.vol || 0) * 100)}%</span>` +
    `<span class="${cue.rel ? 'sfxOk' : cue.cat === '静默' ? 'sfxMark' : 'sfxPending'}">${esc(sfxCueFileState(cue))}</span>` +
    `<span class="spacer"></span><button data-sfx-plan-del="${n.id}:${i}" title="删掉这一条">删</button></div>`).join('')
    : '<div class="histEmpty">音效清单是空的。点「自动配音效」生成逐段清单（底噪+静默每段都有，动作/情绪按关键词配）。</div>';
  list.querySelectorAll('[data-sfx-plan-del]').forEach(b => b.onclick = () => {
    const [nodeId, idx] = b.dataset.sfxDel.split(':');
    const arr = (timelineCfg().sfxCues || {})[nodeId];
    if (arr) { arr.splice(+idx, 1); save(); renderTimeline(); }
  });
}
// 拼播预览音效：有 rel 的在对应段进点播一次（音量=cue.vol×总音量），
// 静默只作标记不播；切段/停止统一清理定时器与已播音频。
let tlSfxPlanTimers = [], tlSfxPlanAudios = [];
function tlSfxPlanStop() {
  tlSfxPlanTimers.forEach(t => clearTimeout(t)); tlSfxPlanTimers = [];
  tlSfxPlanAudios.forEach(a => { try { a.pause(); a.removeAttribute('src'); } catch {} });
  tlSfxPlanAudios = [];
}
function tlSfxPlanSchedule(n, offsetSec) {
  tlSfxPlanStop();
  if (!n || !sfxOn() || !tl.playing) return;
  const cues = (timelineCfg().sfxCues || {})[n.id] || [];
  for (const cue of cues) {
    if (cue.cat === '静默' || !cue.rel) continue;
    const delay = Math.max(0, ((+cue.at || 0) - (+offsetSec || 0)) * 1000);
    if ((+cue.at || 0) < (+offsetSec || 0)) continue;
    tlSfxPlanTimers.push(setTimeout(async () => {
      if (!tl.playing || !sfxOn()) return;
      try {
        const a = new Audio(await assetUrl(cue.rel));
        a.volume = Math.min(1, Math.max(0, (+cue.vol || 0) * sfxMaster()));
        tlSfxPlanAudios.push(a);
        a.play().catch(() => {});
      } catch {}
    }, delay));
  }
}
// 声音设计卡真干活：按画布视频/分镜节点逐段生成报告节点（更新不叠加）
async function soundDesignReport() {
  if (!featOn('skillWork')) { toast('「技能包真干活」开关已关，先在设置打开'); return; }
  if (!sfxFeatOn()) { toast('「声音设计/音效轨」开关已关，先在设置打开'); return; }
  if (!skillEnabled('sounddesign')) { toast('「声音设计」技能已关，先打开卡上开关'); return; }
  const boards = proj.nodes.filter(n => n.pipe === 'storyboard');
  const linkedVideoIds = new Set(boards.map(b => (b.pipeData || {}).videoId).filter(Boolean));
  const vids = batchNodes().filter(v => !linkedVideoIds.has(v.id));
  if (!boards.length && !vids.length) { toast('先建剧本流水线分镜（或导入全套包建段），再生成逐镜声音清单', 8000); return; }
  const audioNodes = proj.nodes.filter(n => n.kind === 'audio' && n.rel);
  const rows = [];
  for (const b of boards) {
    const d = b.pipeData || {};
    const text = [b.title, d.head, d.scene, d.prompt, (d.lines || []).join(' '), stripSkillNotes(b.body)].filter(Boolean).join('\n');
    const dur = d.seconds || 12;
    const hasDialogue = !!((d.lines || []).length || (d.subtitles || []).length);
    rows.push({ title: d.code || b.title, dur, hasDialogue,
      cues: planSfxForSegment({ text, dur, hasDialogue }, audioNodes) });
  }
  for (const v of vids) {
    const dur = tlDur(v) || v.seconds || 12;
    const hasDialogue = !!dialogueOf(v).trim();
    rows.push({ title: v.title, dur, hasDialogue, musicMode: cueOf(v).mode,
      cues: planSfxForSegment({ text: sfxSegText(v), dur, hasDialogue }, audioNodes) });
  }
  rows.sort((a, b) => segSort({ title: a.title }, { title: b.title }));
  const node = upsertReportNode('sounddesign', '🔊 逐镜声音清单', buildSoundDesignText(rows));
  save(); await render(); focusNode(node); renderSkillCards();
  const pending = rows.reduce((s, r) => s + r.cues.filter(c => c.cat !== '静默' && !c.rel).length, 0);
  toast(`逐镜声音清单已生成：${rows.length} 段五层逐段写满（待选文件 ${pending} 条明说不假装有声；提示词/挂图挂声未动，重复点只更新不叠加）`, 10000);
}

// ---- 时间线预览 + 自动配乐 ----
// proj.timeline: {order, excluded, endLine1, endLine2, endSeconds,
//   musicRel, musicName, musicVol(0-1), cues:{nodeId:{mode,vol}}}
// 音乐点 mode: duck 台词压低 / raise 空镜抬高 / fadein 进点淡入 /
//   mute 抽空 / full 砸满 / fadeout 淡出。vol 为该段音量档位 0-1。
// 拼播预览时音乐与段落同步（从哪段播就对齐到该段起点，音乐不够长自动循环），
// 音量按音乐点平滑过渡；黑屏结尾音乐停。混音 MP4 导出走本机 ffmpeg，
// 没装会明说，不假装导出。
const timelineCfg = () => (proj.timeline && typeof proj.timeline === 'object' ? proj.timeline : (proj.timeline = {}));
const CUE_MODES = { duck: '台词压低', raise: '空镜抬高', fadein: '进点淡入', mute: '抽空', full: '砸满', fadeout: '淡出' };
const DEFAULT_MUSIC_VOL = 0.8; // 新项目/未调过的时间线音乐默认总音量；已保存值不覆盖
const DEFAULT_CUE_VOL = 0.8; // 新段/未调过的每段档位默认；已保存 cue 不覆盖
const DEFAULT_MUSIC_TRANSITION = 1.2; // 段间音量过渡秒数默认，滑杆 0.3–3
const MUTE_FLOOR = 0.08; // 抽空不归零，留基准的 8% 底，避免音乐突然断掉
const cueOf = (n) => ((timelineCfg().cues || {})[n.id]) || { mode: 'duck', vol: DEFAULT_CUE_VOL };
function timelineNodes() {
  const cfg = timelineCfg();
  const vids = proj.nodes.filter(n => n.kind === 'video' && n.rel);
  const order = Array.isArray(cfg.order) ? cfg.order : [];
  return vids.sort((a, b) => {
    const ia = order.indexOf(a.id), ib = order.indexOf(b.id);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return segSort(a, b);
  });
}
const tlIncluded = (n) => !(timelineCfg().excluded || []).includes(n.id);
const tlDur = (n) => (n.duration && isFinite(n.duration) ? n.duration : (n.seconds || 0));
let tl = { playing: false, idx: -1, list: [], timer: null, volTimer: null, blackAt: 0 };
// 某段在拼播中的起始秒（只算勾选段）
function tlOffsetOf(id) {
  let s = 0;
  for (const n of timelineNodes().filter(tlIncluded)) { if (n.id === id) return s; s += tlDur(n); }
  return s;
}
// ---- 音乐音量自动化曲线（预览与导出 MP4 同一口径，main.js mixVolExpr 镜像此逻辑）----
// 每段一个稳态电平，段界处用 smoothstep 平滑过渡、音乐不断流：
// 抽空 T 秒渐弱到基准 8% 留底（不归零）；抽空后恢复 1.25T（默认1.5秒）渐强；
// 砸满 0.5T（默认0.6秒）推起；压低/抬高/淡入 T 秒。T=过渡时长滑杆，默认1.2。
const tlTransition = () => Math.min(3, Math.max(0.3, +timelineCfg().musicTransition || DEFAULT_MUSIC_TRANSITION));
const smooth01 = (x) => { x = Math.min(1, Math.max(0, x)); return x * x * (3 - 2 * x); };
function tlCueLevel(cue, master) {
  const base = Math.min(1, master * (cue.vol != null ? cue.vol : DEFAULT_CUE_VOL) / 0.6);
  switch (cue.mode) {
    case 'mute': return base * MUTE_FLOOR;
    case 'duck': return base * 0.35;
    case 'full': return Math.min(1, base * 1.5);
    case 'raise': return Math.min(0.85, base * 0.85); // 抬高留一档给砸满推起
    default: return base; // fadein / fadeout 稳态
  }
}
function tlTransDur(prevMode, curMode, T) {
  if (curMode === 'mute') return T;
  if (prevMode === 'mute') return T * 1.25;
  if (curMode === 'full') return T * 0.5;
  return T;
}
// 拼播绝对时间 t 处的音乐音量：segs=[{start,dur,mode,vol}]，黑屏段在 totalSeg 之后 2 秒淡出到 0
function tlMusicVolAt(segs, t, master, T) {
  if (!segs.length) return 0;
  const totalSeg = segs[segs.length - 1].start + segs[segs.length - 1].dur;
  if (t >= totalSeg) { // 黑屏结尾 2 秒平滑淡出
    const last = segs[segs.length - 1];
    const endLevel = last.mode === 'fadeout' ? tlCueLevel({ ...last, mode: 'mute' }, master) : tlCueLevel(last, master);
    return endLevel * (1 - smooth01((t - totalSeg) / 2));
  }
  let i = segs.findIndex(sg => t >= sg.start && t < sg.start + sg.dur);
  if (i < 0) i = segs.length - 1;
  const cur = segs[i], curLevel = tlCueLevel(cur, master);
  const prevLevel = i === 0 ? (cur.mode === 'fadein' ? 0 : curLevel) : tlCueLevel(segs[i - 1], master);
  const prevMode = i === 0 ? null : segs[i - 1].mode;
  let v = prevLevel + (curLevel - prevLevel) * smooth01((t - cur.start) / tlTransDur(prevMode, cur.mode, T));
  if (cur.mode === 'fadeout') { // 段尾渐弱到留底，再接黑屏 2 秒淡出
    const fd = Math.min(2, cur.dur / 2);
    const floor = tlCueLevel({ ...cur, mode: 'mute' }, master);
    v = v + (floor - v) * smooth01((t - (cur.start + cur.dur - fd)) / fd);
  }
  return Math.min(1, Math.max(0, v));
}
function tlSegsForMusic() {
  let t = 0;
  return tl.list.map(id => nodeById(id)).filter(Boolean).map(n => {
    const cue = cueOf(n), d = tlDur(n);
    const sg = { start: t, dur: d, mode: cue.mode, vol: cue.vol != null ? cue.vol : DEFAULT_CUE_VOL };
    t += d; return sg;
  });
}
function tlMusicTick() {
  const music = $('#tlMusic'), video = $('#tlVideo');
  if (!music || !tl.playing) return;
  const cfg = timelineCfg();
  const master = cfg.musicVol != null ? cfg.musicVol : DEFAULT_MUSIC_VOL;
  const segs = tlSegsForMusic();
  const totalSeg = segs.length ? segs[segs.length - 1].start + segs[segs.length - 1].dur : 0;
  let t;
  if (tl.idx >= tl.list.length) t = totalSeg + (Date.now() - (tl.blackAt || Date.now())) / 1000; // 黑屏
  else t = (segs[tl.idx] ? segs[tl.idx].start : 0) + (video.currentTime || 0);
  music.volume = tlMusicVolAt(segs, t, master, tlTransition());
  tlOverlayTick();
  if (t >= totalSeg + 2 && music.volume <= 0.001) music.pause();
}
async function tlMusicStart(fromId) {
  const cfg = timelineCfg(), music = $('#tlMusic');
  clearInterval(tl.volTimer);
  if (!cfg.musicRel) return;
  const url = await assetUrl(cfg.musicRel);
  if (music.dataset.rel !== cfg.musicRel) { music.src = url; music.dataset.rel = cfg.musicRel; }
  const seek = () => {
    const off = tlOffsetOf(fromId);
    if (music.duration && isFinite(music.duration) && music.duration > 0) music.currentTime = off % music.duration;
    else music.currentTime = off;
  };
  if (music.readyState >= 1) seek(); else music.addEventListener('loadedmetadata', seek, { once: true });
  music.play().catch(() => {});
  tlMusicTick(); // 起始音量直接落曲线上（淡入段从 0 起，其余段不从静音爬）
  tl.volTimer = setInterval(tlMusicTick, 50);
}
function tlMusicStop() {
  clearInterval(tl.volTimer); tl.volTimer = null;
  const music = $('#tlMusic');
  if (music) music.pause();
}


// ---- 音效轨（混合配音）：多条音效定位到秒 / 挂到某一镜 ----
// cfg.sfx: [{id,rel,name,layer,start,nodeId,offset,dur,vol,fadeIn,fadeOut,loop}]
// nodeId 非空时起点=该镜拼播起点+offset（段序/排除变化自动跟随）；否则用绝对秒 start。
// dur=0 表示原长（循环时到片尾）；预览拼播与导出混音同一口径。
const SFX_LAYERS = {
  amb:     { label: '环境底噪', vol: 0.12, fadeIn: 1,   fadeOut: 2,   loop: true },
  action:  { label: '动作音效', vol: 0.6,  fadeIn: 0,   fadeOut: 0.1, loop: false },
  emotion: { label: '情绪音效', vol: 0.45, fadeIn: 0.3, fadeOut: 0.8, loop: false },
  near:    { label: '近场声',   vol: 0.35, fadeIn: 0.05,fadeOut: 0.2, loop: false },
};
const sfxList = () => { const c = timelineCfg(); if (!Array.isArray(c.sfx)) c.sfx = []; return c.sfx; };
const sfxStartOf = (x) => x.nodeId ? tlOffsetOf(x.nodeId) + (+x.offset || 0) : Math.max(0, +x.start || 0);
function sfxNew(rel, name, layer, anchorNodeId) {
  const p = SFX_LAYERS[layer] || SFX_LAYERS.action;
  return { id: uid(), rel, name: name || rel, layer: layer || 'action',
    start: anchorNodeId ? 0 : 0, nodeId: anchorNodeId || '', offset: 0,
    dur: 0, vol: p.vol, fadeIn: p.fadeIn, fadeOut: p.fadeOut, loop: p.loop };
}
let sfxPreviewAudio = null;
function tlSfxStop() {
  (tl.sfxTimers || []).forEach(clearTimeout); tl.sfxTimers = [];
  (tl.sfxAudios || []).forEach(a => { try { a.pause(); } catch {} }); tl.sfxAudios = [];
  tl.sfxScheduled = false;
  if (sfxPreviewAudio) { try { sfxPreviewAudio.pause(); } catch {} sfxPreviewAudio = null; }
}
function tlAbsNow() {
  const segs = tlSegsForMusic();
  const totalSeg = segs.length ? segs[segs.length - 1].start + segs[segs.length - 1].dur : 0;
  if (tl.idx >= tl.list.length) return totalSeg + (Date.now() - (tl.blackAt || Date.now())) / 1000;
  return (segs[tl.idx] ? segs[tl.idx].start : 0) + ($('#tlVideo')?.currentTime || 0);
}
// 从拼播绝对秒 fromT 起调度全部音效（中途起播自动 seek 到对应位置）
async function tlSfxStart(fromT) {
  tlSfxStop();
  const cfg = timelineCfg();
  if (cfg.sfxOn === false || !sfxList().length) return;
  tl.sfxScheduled = true;
  const nodes = timelineNodes().filter(tlIncluded);
  const total = nodes.reduce((s, n) => s + tlDur(n), 0) + (+cfg.endSeconds || 7);
  for (const x of sfxList()) {
    const st = sfxStartOf(x);
    const dur = +x.dur > 0 ? +x.dur : (x.loop ? Math.max(0, total - st) : 0);
    if (dur > 0 && st + dur <= fromT) continue;
    const url = await assetUrl(x.rel).catch(() => '');
    if (!url || !tl.playing) continue;
    const a = new Audio(url); a.loop = !!x.loop; a.preload = 'auto';
    const vol = Math.min(1, Math.max(0, x.vol != null ? +x.vol : 0.5));
    const begin = () => {
      if (!tl.playing) return;
      const into = Math.max(0, fromT - st);
      if (into > 0) { try { a.currentTime = (a.duration && isFinite(a.duration) && a.duration > 0) ? into % a.duration : into; } catch {} }
      const fi = Math.max(0, +x.fadeIn || 0), fo = Math.max(0, +x.fadeOut || 0);
      a.volume = fi > 0 && into < fi ? vol * (into / fi) : vol;
      a.play().catch(() => {});
      if ((fi > 0 && into < fi) || (fo > 0 && dur > 0)) {
        const t0 = Date.now();
        const ramp = setInterval(() => {
          if (a.paused) { clearInterval(ramp); return; }
          const el = into + (Date.now() - t0) / 1000;
          let v = vol;
          if (fi > 0 && el < fi) v = vol * (el / fi);
          if (fo > 0 && dur > 0 && el > dur - fo) v = Math.min(v, vol * Math.max(0, (dur - el) / fo));
          a.volume = Math.min(1, Math.max(0, v));
          if (el >= Math.max(fi, dur)) clearInterval(ramp);
        }, 60);
        tl.sfxTimers.push(ramp);
      }
      if (dur > 0) tl.sfxTimers.push(setTimeout(() => { try { a.pause(); } catch {} }, Math.max(0, (dur - into) * 1000)));
    };
    tl.sfxAudios.push(a);
    const delay = Math.max(0, (st - fromT) * 1000);
    if (delay > 30) tl.sfxTimers.push(setTimeout(begin, delay)); else begin();
  }
}
async function tlAddSfxFiles(files, anchorNodeId) {
  const layer = $('#tlSfxLayer')?.value || 'action';
  let added = 0;
  for (const file of [...(files || [])]) {
    if (!/^audio\//.test(file.type || '') && !/\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(file.name)) continue;
    const srcPath = window.api.getPathForFile(file);
    if (!srcPath) { toast('拿不到「' + file.name + '」的本地路径，点「选本地音效」选'); continue; }
    const r = await window.api.importAsset({ srcPath, projectId: proj.id, nodeId: 'sfx-' + uid() });
    sfxList().push(sfxNew(r.rel, r.fileName || file.name, layer, anchorNodeId));
    warnPremixBed(file.name);
    added++;
  }
  if (added) {
    timelineCfg().sfxOn = true; save(); renderTimeline();
    const anchor = anchorNodeId ? nodeById(anchorNodeId) : null;
    toast(`已加 ${added} 条音效（${SFX_LAYERS[layer].label}预设）` + (anchor ? `，挂在「${anchor.title}」镜首` : '，在音效轨里改秒数/挂镜'));
  } else toast('没加成：音效轨只收 mp3/wav/m4a 等音频文件');
}
function renderSfx() {
  const cfg = timelineCfg(), list = sfxList();
  const on = $('#tlSfxOn'); if (!on) return;
  on.checked = cfg.sfxOn !== false;
  $('#tlSfxCount').textContent = list.length
    ? `已加 ${list.length} 条音效（${cfg.sfxOn === false ? '已停用' : '启用中'}）`
    : '还没加音效：把音效文件拖到这里（可多选），或拖到下面某一镜行上就挂到那一镜';
  const audNodes = proj.nodes.filter(n => n.kind === 'audio' && n.rel);
  $('#tlSfxNode').innerHTML = '<option value="">从音频节点加…</option>' +
    audNodes.map(n => `<option value="${n.id}">${esc(n.title)}</option>`).join('');
  const segs = timelineNodes().filter(tlIncluded);
  const total = Math.max(1, segs.reduce((s, n) => s + tlDur(n), 0) + (+cfg.endSeconds || 7));
  // 标尺：镜色块 + 音效圆点（可拖改秒数，拖动后变绝对秒定位）
  const ruler = $('#tlSfxRuler'); ruler.innerHTML = '';
  let acc = 0;
  for (const n of segs) {
    const d = tlDur(n), blk = document.createElement('div');
    blk.className = 'segBlk'; blk.style.left = (acc / total * 100) + '%'; blk.style.width = (d / total * 100) + '%';
    blk.textContent = n.title; blk.title = `${n.title} ${acc.toFixed(1)}–${(acc + d).toFixed(1)}秒`;
    ruler.appendChild(blk); acc += d;
  }
  for (const x of list) {
    const dot = document.createElement('div');
    dot.className = 'sfxDot'; dot.style.left = Math.min(100, sfxStartOf(x) / total * 100) + '%';
    dot.title = `${x.name} @ ${sfxStartOf(x).toFixed(1)}秒（拖动改秒数）`;
    dot.addEventListener('pointerdown', (e) => {
      e.preventDefault(); dot.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const r = ruler.getBoundingClientRect();
        const t = Math.min(total, Math.max(0, (ev.clientX - r.left) / r.width * total));
        x.nodeId = ''; x.start = +t.toFixed(1);
        dot.style.left = (t / total * 100) + '%'; dot.title = `${x.name} @ ${t.toFixed(1)}秒`;
      };
      const up = () => { dot.removeEventListener('pointermove', move); dot.removeEventListener('pointerup', up); save(); renderTimeline(); };
      dot.addEventListener('pointermove', move); dot.addEventListener('pointerup', up);
    });
    ruler.appendChild(dot);
  }
  const box = $('#tlSfxRows'); box.innerHTML = '';
  [...list].sort((a, b) => sfxStartOf(a) - sfxStartOf(b)).forEach(x => {
    const row = document.createElement('div'); row.className = 'sfxRow';
    const anchorOpts = `<option value="" ${!x.nodeId ? 'selected' : ''}>绝对秒</option>` +
      segs.map(n => `<option value="${n.id}" ${x.nodeId === n.id ? 'selected' : ''}>挂「${esc(n.title)}」</option>`).join('');
    row.innerHTML = `
      <select class="sLayer">${Object.entries(SFX_LAYERS).map(([k, v]) => `<option value="${k}" ${x.layer === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select>
      <span class="sName" title="${esc(x.rel)}">${esc(x.name)}</span>
      <select class="sAnchor">${anchorOpts}</select>
      <span class="sLab">${x.nodeId ? '镜内+' : '起点'}</span><input type="number" class="sStart" min="0" step="0.1" value="${x.nodeId ? (+x.offset || 0) : (+x.start || 0)}"><span class="sLab">秒（=${sfxStartOf(x).toFixed(1)}s）</span>
      <span class="sLab">时长</span><input type="number" class="sDur" min="0" step="0.1" value="${+x.dur || 0}" title="0=原长，循环时到片尾"><span class="sLab">秒</span>
      <span class="sLab">音量</span><input type="range" class="sVol" min="0" max="100" value="${Math.round((x.vol != null ? x.vol : 0.5) * 100)}"><span class="sVolVal">${Math.round((x.vol != null ? x.vol : 0.5) * 100)}%</span>
      <span class="sLab">淡入</span><input type="number" class="sFi" min="0" step="0.1" value="${+x.fadeIn || 0}">
      <span class="sLab">淡出</span><input type="number" class="sFo" min="0" step="0.1" value="${+x.fadeOut || 0}">
      <label><input type="checkbox" class="sLoop" ${x.loop ? 'checked' : ''}> 循环</label>
      <button class="sPlay">▶ 试听</button><button class="sDel">删</button>`;
    row.querySelector('.sLayer').addEventListener('change', (e) => {
      const p = SFX_LAYERS[e.target.value]; x.layer = e.target.value;
      x.vol = p.vol; x.fadeIn = p.fadeIn; x.fadeOut = p.fadeOut; x.loop = p.loop;
      save(); renderTimeline(); toast(`「${x.name}」已套${p.label}预设：音量${Math.round(p.vol * 100)}%${p.loop ? '·循环' : ''}·淡入${p.fadeIn}s·淡出${p.fadeOut}s`);
    });
    row.querySelector('.sAnchor').addEventListener('change', (e) => { x.nodeId = e.target.value; if (!x.nodeId) x.start = +sfxStartOf(x).toFixed(1); save(); renderTimeline(); });
    row.querySelector('.sStart').addEventListener('change', (e) => { const v = Math.max(0, +e.target.value || 0); if (x.nodeId) x.offset = v; else x.start = v; save(); renderTimeline(); });
    row.querySelector('.sDur').addEventListener('change', (e) => { x.dur = Math.max(0, +e.target.value || 0); save(); });
    row.querySelector('.sVol').addEventListener('input', (e) => { x.vol = e.target.value / 100; row.querySelector('.sVolVal').textContent = e.target.value + '%'; save(); });
    row.querySelector('.sFi').addEventListener('change', (e) => { x.fadeIn = Math.max(0, +e.target.value || 0); save(); });
    row.querySelector('.sFo').addEventListener('change', (e) => { x.fadeOut = Math.max(0, +e.target.value || 0); save(); });
    row.querySelector('.sLoop').addEventListener('change', (e) => { x.loop = e.target.checked; save(); });
    row.querySelector('.sPlay').onclick = async () => {
      tlSfxStop();
      sfxPreviewAudio = new Audio(await assetUrl(x.rel));
      sfxPreviewAudio.loop = !!x.loop; sfxPreviewAudio.volume = Math.min(1, Math.max(0, x.vol != null ? +x.vol : 0.5));
      sfxPreviewAudio.play().catch(() => {});
      if (+x.dur > 0) setTimeout(() => { try { sfxPreviewAudio?.pause(); } catch {} }, +x.dur * 1000);
    };
    row.querySelector('.sDel').onclick = () => { cfg.sfx = list.filter(y => y.id !== x.id); save(); renderTimeline(); };
    box.appendChild(row);
  });
}

// ---- 声音包拖入自动处理：识别清单，音乐/环境/音效自动上轨、按秒定位、层级套好 ----
const parseTimeVal = (v) => {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v;
  const s = String(v).trim();
  const m = s.match(/^(?:(\d+):)?(\d+(?:\.\d+)?)s?$/);
  if (m) return (+(m[1] || 0)) * 60 + (+m[2]);
  const n = parseFloat(s); return isFinite(n) ? n : null;
};
const parseVolVal = (v, dflt) => {
  if (v == null || v === '') return dflt;
  let n = parseFloat(String(v).replace('%', ''));
  if (!isFinite(n)) return dflt;
  if (n > 1) n /= 100;
  return Math.min(1, Math.max(0, n));
};
function parseManifestText(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch {}
  const block = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (block) { try { return JSON.parse(block[1]); } catch {} }
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch {} }
  return null;
}
const segNodeByRef = (ref) => {
  if (!ref) return null;
  const nodes = timelineNodes().filter(tlIncluded);
  const all = timelineNodes();
  const s = String(ref).trim();
  const hit = nodes.find(n => n.title === s) || nodes.find(n => n.title.includes(s) || s.includes(n.title)) ||
    (/^G?\d+$/i.test(s) ? nodes.find(n => new RegExp('^' + s.replace(/^G/i, 'G0?') + '\\b', 'i').test(n.title) || n.title.toUpperCase().startsWith(s.toUpperCase())) : null);
  if (hit) return hit;
  // 标题对不上时按段号落到拼播顺序的同序号段（G07=第7段），不靠标题猜
  const num = s.match(/^G?(\d{1,2})$/i);
  if (num && nodes[+num[1] - 1]) return nodes[+num[1] - 1];
  return all.find(n => n.title === s) || null;
};
// SEG-ANCHOR-BEGIN 声音包段锚定映射（纯函数，沙箱可抽测）
// 病根：声音包按设计秒数混/定位（如20段设计115秒），生成片实际时长不同
// （如拼播123.9秒），绝对秒定位越往后错得越多（末尾差8.9秒）。
// 修法：设计时间轴段边界映射到画布实际每段 tlDur 累计边界，段内按比例缩放。
// designSegs=[{segment,dur}], actualSegs=[{id,title,dur}]，段数相同才建映射。
function buildSegAnchorMap(designSegs, actualSegs) {
  const d = (designSegs || []).map(s => +s.dur || 0);
  const a = (actualSegs || []).map(s => +s.dur || 0);
  if (!d.length || d.length !== a.length || d.some(x => !(x > 0)) || a.some(x => !(x > 0))) return null;
  const dB = [0], aB = [0];
  d.forEach(x => dB.push(dB[dB.length - 1] + x));
  a.forEach(x => aB.push(aB[aB.length - 1] + x));
  const designTotal = dB[dB.length - 1], actualTotal = aB[aB.length - 1];
  // 设计秒 t → {segIndex, offset(实际段内秒), abs(实际拼播秒), ratio}
  const mapTime = (t) => {
    const tt = Math.min(Math.max(0, +t || 0), designTotal);
    let i = d.findIndex((_, k) => tt < dB[k + 1]);
    if (i < 0) i = d.length - 1; // t==designTotal 落末段末端，末点精确对齐 actualTotal
    const ratio = Math.min(1, Math.max(0, (tt - dB[i]) / d[i]));
    const offset = ratio * a[i];
    return { segIndex: i, offset, abs: aB[i] + offset, ratio };
  };
  return { designSegs, actualSegs, designBounds: dB, actualBounds: aB, designTotal, actualTotal, mapTime };
}
// 清单里的设计段表：designSegments/segments/shots/designDurations 多种写法都认
function designSegsOfManifest(m) {
  if (!m || typeof m !== 'object') return null;
  const raw = m.designSegments || m.segments || m.shots || m.designDurations || m.设计段;
  if (!Array.isArray(raw) || !raw.length) return null;
  const segs = raw.map((s, i) => {
    if (typeof s === 'number') return { segment: 'G' + String(i + 1).padStart(2, '0'), dur: s };
    const dur = +s.dur || +s.duration || ((+s.end || 0) - (+s.start || 0)) || +s.seconds || 0;
    return { segment: String(s.segment || s.id || s.title || ('G' + String(i + 1).padStart(2, '0'))), dur };
  }).filter(s => s.dur > 0);
  return segs.length === raw.length ? segs : null;
}
// 预混声音床识别：整条混死的单文件，段长一变就整体错位，只能警告不能锚定
const isPremixBedName = (name) => /混合声音床|声音床|预混|premix|sound[-_ ]?bed/i.test(String(name || ''));
// SEG-ANCHOR-END
function warnPremixBed(name) {
  if (!isPremixBedName(name)) return false;
  const nodes = timelineNodes().filter(tlIncluded);
  const actual = nodes.reduce((s, n) => s + tlDur(n), 0);
  toast(`⚠「${name}」是预混声音床：按设计时长混死的单文件，当前拼播实际 ${actual.toFixed(1)} 秒` +
    `（+黑屏 ${+timelineCfg().endSeconds || 7} 秒），段长对不上时音效/音乐点越往后越错位。` +
    `建议改拖分轨声音包 zip（清单带段锚点，导入时按实际段长自动对齐）；床只作试听参考。`, 12000);
  return true;
}
async function tlImportSoundPack(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  const srcPaths = files.map(f => window.api.getPathForFile(f)).filter(Boolean);
  if (!srcPaths.length) { toast('拿不到拖入文件的本地路径，点「选声音包」选文件'); return; }
  toast('声音包处理中：识别清单、自动上轨…');
  let pack;
  try { pack = await window.api.importSoundPack({ srcPaths, projectId: proj.id }); }
  catch (err) { toast('声音包处理失败：' + (err.message || err), 9000); return; }
  const imported = pack.files || [];
  if (!imported.length && !pack.manifestText) { toast('声音包里没找到音频或清单（只认 mp3/wav/m4a 等音频 + json/md 清单）', 9000); return; }
  const manifest = parseManifestText(pack.manifestText);
  const cfg = timelineCfg();
  const byName = new Map();
  for (const f of imported) { byName.set(f.name.toLowerCase(), f); byName.set(f.packPath.toLowerCase(), f); }
  // 清单引用但包里没文件时，退回匹配画布音频节点/已有音效
  const findFile = (ref) => {
    if (!ref) return null;
    const s = String(ref).replace(/\\/g, '/').toLowerCase();
    return byName.get(s) || byName.get(s.split('/').pop()) ||
      imported.find(f => f.packPath.toLowerCase().endsWith('/' + s) || s.endsWith('/' + f.name.toLowerCase())) ||
      (() => { const n = proj.nodes.find(n => n.kind === 'audio' && n.rel && (n.title === ref || String(n.rel).split('/').pop() === s.split('/').pop())); return n ? { rel: n.rel, name: n.title, packPath: n.title } : null; })();
  };
  const plan = { music: null, amb: null, sfx: [], cues: {}, unmatched: [], guessed: 0, anchored: 0, anchorMap: null, stemDialogue: null };
  // 段锚定：清单带设计段表且与当前拼播段数一致时，全部音效/音乐点按段映射到实际 tlDur
  const designSegs = designSegsOfManifest(manifest);
  if (designSegs) {
    const inc = timelineNodes().filter(tlIncluded);
    plan.anchorMap = buildSegAnchorMap(designSegs,
      inc.map(n => ({ id: n.id, title: n.title, dur: tlDur(n) })));
    if (!plan.anchorMap) plan.anchorNote = `清单设计段 ${designSegs.length} 段与当前拼播 ${inc.length} 段对不上，未锚定、按绝对秒定位`;
  }
  if (!manifest) imported.forEach(f => warnPremixBed(f.name));
  const usedRels = new Set();
  const layerOf = (it, fallback) => {
    const t = String(it.layer || it.track || it.type || it.kind || it.层级 || it.轨道 || '').toLowerCase();
    if (/music|bgm|配乐|音乐/.test(t)) return 'music';
    if (/amb|environment|环境|底噪/.test(t) && !/sfx|音效/.test(t)) return 'ambTrack';
    if (/emotion|情绪/.test(t)) return 'emotion';
    if (/near|近场/.test(t)) return 'near';
    if (/action|动作/.test(t)) return 'action';
    if (/sfx|音效|effect/.test(t)) return 'action';
    return fallback;
  };
  const addItem = (it, fallbackLayer) => {
    if (!it || typeof it !== 'object') return;
    const ref = it.file || it.name || it.fileName || it.rel || it.path || it.文件;
    const f = findFile(ref);
    if (!f) { if (ref) plan.unmatched.push(String(ref)); return; }
    const layer = layerOf(it, fallbackLayer);
    const vol = parseVolVal(it.vol != null ? it.vol : (it.volume != null ? it.volume : it.音量), null);
    if (layer === 'music' && !plan.music) {
      plan.music = { rel: f.rel, name: f.name, vol: vol != null ? vol : DEFAULT_MUSIC_VOL }; usedRels.add(f.rel); return;
    }
    if (layer === 'ambTrack' && !plan.amb) {
      plan.amb = { rel: f.rel, name: f.name, vol: vol != null ? vol : 0.12 }; usedRels.add(f.rel); return;
    }
    const lay = SFX_LAYERS[layer] ? layer : (layer === 'ambTrack' ? 'amb' : 'action');
    const anchor = (featOn('stemCue') && it.anchor && typeof it.anchor === 'object') ? it.anchor : {};
    const segRef = it.segment || anchor.segment || it.node || it.title2 || it.镜 || it.段 || it.shot;
    const segNode = segNodeByRef(segRef);
    const x = sfxNew(f.rel, f.name, lay, segNode ? segNode.id : '');
    const start = parseTimeVal(it.start != null ? it.start : (it.at != null ? it.at : (it.time != null ? it.time : it.起点)));
    let offset = parseTimeVal(it.offset != null ? it.offset : (anchor.offset != null ? anchor.offset : it.镜内));
    // cue锚「第N句台词前后」：按该段字幕cue估位置，不锚绝对秒
    const lineNo = +(it.line != null ? it.line : (anchor.line != null ? anchor.line : anchor.afterLine)) || 0;
    if (offset == null && lineNo > 0 && segNode) {
      const lc = subtitleCuesOf(segNode, tlDur(segNode))[lineNo - 1];
      if (lc) offset = anchor.beforeLine ? lc.start : lc.end;
    }
    const dur = parseTimeVal(it.dur != null ? it.dur : (it.duration != null ? it.duration : it.时长));
    const end = parseTimeVal(it.end != null ? it.end : it.终点);
    // 设计秒：优先 start/end；只有 segment+offset 时用设计段边界拼
    let dStart = start, dEnd = end != null ? end : (start != null && dur != null ? start + dur : null);
    if (dStart == null && plan.anchorMap && segRef) {
      const di = plan.anchorMap.designSegs.findIndex(s => s.segment === String(segRef).trim());
      if (di >= 0) {
        dStart = plan.anchorMap.designBounds[di] + Math.max(0, offset || 0);
        if (dEnd == null && dur != null) dEnd = dStart + dur;
      }
    }
    if (plan.anchorMap && dStart != null) {
      // 按段锚定：起点/终点各自映射（跨段底噪终点落到终点段），段内比例缩放
      const ms = plan.anchorMap.mapTime(dStart);
      const node = timelineNodes().filter(tlIncluded)[ms.segIndex];
      if (node) {
        x.nodeId = node.id; x.offset = +ms.offset.toFixed(3); x.start = +ms.abs.toFixed(3);
        x.segRef = plan.anchorMap.designSegs[ms.segIndex].segment;
        x.designStart = dStart; x.designEnd = dEnd;
        if (dEnd != null) x.dur = Math.max(0, +(plan.anchorMap.mapTime(dEnd).abs - ms.abs).toFixed(3));
        else if (dur != null) x.dur = dur;
        plan.anchored++;
      }
    } else if (segNode) {
      // 无设计段表：挂镜+镜内偏移，偏移按实际/设计段长比例缩放（清单给了 segDur 才缩）
      const segDur = parseTimeVal(it.segDur != null ? it.segDur : it.段长);
      const baseOff = Math.max(0, offset != null ? offset : 0);
      x.offset = segDur > 0 && tlDur(segNode) > 0 ? +(baseOff * tlDur(segNode) / segDur).toFixed(3) : baseOff;
      x.segRef = String(segRef || '');
      if (dur != null) x.dur = segDur > 0 && tlDur(segNode) > 0 ? +(dur * tlDur(segNode) / segDur).toFixed(3) : dur;
    } else {
      x.start = Math.max(0, start != null ? start : 0);
      if (dur != null) x.dur = Math.max(0, dur);
    }
    if (vol != null) x.vol = vol;
    const fi = parseTimeVal(it.fadeIn != null ? it.fadeIn : it.淡入); if (fi != null) x.fadeIn = Math.max(0, fi);
    const fo = parseTimeVal(it.fadeOut != null ? it.fadeOut : it.淡出); if (fo != null) x.fadeOut = Math.max(0, fo);
    if (it.loop != null) x.loop = !!it.loop;
    if (it.循环 != null) x.loop = !!it.循环;
    plan.sfx.push(x); usedRels.add(f.rel);
  };
  if (manifest && typeof manifest === 'object') {
    const m = manifest;
    // 五大痛点5：stem分轨（dialogue/music/amb/sfx）+cue段锚定
    if (featOn('stemCue') && m.stems) {
      const stems = Array.isArray(m.stems) ? m.stems
        : Object.entries(m.stems).map(([k, v]) => typeof v === 'string' ? { track: k, file: v } : { track: k, ...v });
      for (const st of stems) {
        const tr = String(st.track || st.layer || '').toLowerCase();
        if (/dialogue|voice|对白|人声/.test(tr)) {
          const f = findFile(st.file || st.name || st.rel);
          if (f) { plan.stemDialogue = { rel: f.rel, name: f.name }; usedRels.add(f.rel); }
          else if (st.file) plan.unmatched.push(String(st.file));
        } else addItem(st, /music|bgm|音乐/.test(tr) ? 'music' : /amb|环境|底噪/.test(tr) ? 'ambTrack' : 'action');
      }
    }
    if (m.music) addItem(typeof m.music === 'string' ? { file: m.music } : { ...m.music, track: 'music' }, 'music');
    const ambRef = m.amb || m.ambient || m.environment || m.环境音;
    if (ambRef) addItem(typeof ambRef === 'string' ? { file: ambRef } : { ...ambRef, track: 'amb' }, 'ambTrack');
    for (const key of ['sfx', 'items', 'tracks', 'clips', 'sounds', '音效', '声音']) {
      if (Array.isArray(m[key])) m[key].forEach(it => addItem(it, 'action'));
    }
    if (Array.isArray(m)) m.forEach(it => addItem(it, 'action'));
    const cues = m.cues || m.musicCues || m.音乐点;
    if (Array.isArray(cues)) for (const c of cues) {
      const n = segNodeByRef(c.segment || c.node || c.title || c.镜 || c.段);
      if (n && CUE_MODES[c.mode]) plan.cues[n.id] = { mode: c.mode, vol: parseVolVal(c.vol, DEFAULT_CUE_VOL) };
    } else if (cues && typeof cues === 'object') for (const [k, c] of Object.entries(cues)) {
      const n = segNodeByRef(k);
      if (n && c && CUE_MODES[c.mode]) plan.cues[n.id] = { mode: c.mode, vol: parseVolVal(c.vol, DEFAULT_CUE_VOL) };
    }
    if (m.musicVol != null && plan.music) plan.music.vol = parseVolVal(m.musicVol, plan.music.vol);
  }
  // 清单没覆盖到的音频：按路径/文件名关键词自动归轨（音乐/环境/音效），秒数与镜号从文件名猜
  for (const f of imported) {
    if (usedRels.has(f.rel)) continue;
    const p = f.packPath.toLowerCase();
    plan.guessed++;
    if (!plan.music && /(^|\/)(music|bgm|配乐|音乐)/.test(p)) { plan.music = { rel: f.rel, name: f.name, vol: DEFAULT_MUSIC_VOL }; continue; }
    if (!plan.amb && /(^|\/)(amb|ambient|environment|环境|底噪)/.test(p)) { plan.amb = { rel: f.rel, name: f.name, vol: 0.12 }; continue; }
    const lay = /emotion|情绪/.test(p) ? 'emotion' : /near|近场/.test(p) ? 'near' : /(amb|环境|底噪)/.test(p) ? 'amb' : 'action';
    const segM = f.name.match(/\b(G\d{1,2})\b/i);
    const segNode = segM ? segNodeByRef(segM[1]) : null;
    const atM = f.name.match(/@(\d+(?:\.\d+)?)s?\b/) || f.name.match(/^(\d+(?:\.\d+)?)s[_-]/);
    const x = sfxNew(f.rel, f.name, lay, segNode ? segNode.id : '');
    if (segNode && atM) x.offset = +atM[1]; else if (!segNode && atM) x.start = +atM[1];
    plan.sfx.push(x);
  }
  if (!plan.music && !plan.amb && !plan.sfx.length) {
    toast('声音包没识别出可上轨的条目' + (plan.unmatched.length ? '，清单引用的文件包里没有：' + plan.unmatched.slice(0, 5).join('、') : ''), 9000);
    return;
  }
  const existing = (cfg.sfx || []).length;
  const anchorMsg = plan.anchorMap
    ? `段锚定：设计 ${plan.anchorMap.designTotal.toFixed(1)} 秒 → 实际拼播 ${plan.anchorMap.actualTotal.toFixed(1)} 秒，${plan.anchored} 条按段比例对齐（末点对齐 ${plan.anchorMap.actualTotal.toFixed(1)} 秒）`
    : (plan.anchorNote || '');
  if (existing && !(await askConfirm(`声音包识别完成：音乐${plan.music ? '1' : '0'} · 环境${plan.amb ? '1' : '0'} · 音效${plan.sfx.length}条。${anchorMsg ? '\n' + anchorMsg + '。' : ''}\n将替换当前音效轨的 ${existing} 条${plan.music ? '和音乐轨' : ''}${plan.amb ? '和环境音轨' : ''}（素材文件不删），继续？`))) return;
  if (plan.stemDialogue) { cfg.stemDialogueRel = plan.stemDialogue.rel; cfg.stemDialogueName = plan.stemDialogue.name; }
  if (plan.music) { cfg.musicRel = plan.music.rel; cfg.musicName = plan.music.name; cfg.musicVol = plan.music.vol; }
  if (plan.amb) { cfg.ambRel = plan.amb.rel; cfg.ambName = plan.amb.name; cfg.ambVol = plan.amb.vol; cfg.ambOn = true; }
  if (Object.keys(plan.cues).length) cfg.cues = { ...(cfg.cues || {}), ...plan.cues };
  cfg.sfx = plan.sfx; cfg.sfxOn = true;
  save();
  $('#timelinePanel').classList.remove('hidden');
  renderTimeline();
  toast(`声音包已自动上轨：音乐${plan.music ? '「' + plan.music.name + '」' : '无'} · 环境${plan.amb ? '「' + plan.amb.name + '」' : '无'} · 音效${plan.sfx.length}条${plan.anchored ? '已按段锚定对齐实际段长' : '已按秒定位'}` +
    (anchorMsg ? `（${anchorMsg}）` : '') +
    (plan.guessed && !manifest ? '（没清单，按文件名归轨，秒数在音效轨里核）' : '') +
    (plan.unmatched.length ? `；${plan.unmatched.length}条清单文件包里没有：${plan.unmatched.slice(0, 4).join('、')}` : '') +
    '。从头拼播听混音。', 10000);
}
const isSoundPackDrop = (files) => {
  const fs2 = [...(files || [])];
  if (!fs2.length) return false;
  if (fs2.some(f => /\.zip$/i.test(f.name))) return true;
  if (fs2.some(f => /\.(json|md|txt)$/i.test(f.name)) && fs2.some(f => /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(f.name))) return true;
  if (fs2.length === 1 && /\.json$/i.test(fs2[0].name)) return true;
  return false;
};

function initSfx() {
  const bar = $('#tlSfxBar'); if (!bar) return;
  bar.addEventListener('dragover', (e) => { e.preventDefault(); bar.classList.add('dragover'); });
  bar.addEventListener('dragleave', () => bar.classList.remove('dragover'));
  bar.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); bar.classList.remove('dragover'); if (isSoundPackDrop(e.dataTransfer.files)) tlImportSoundPack(e.dataTransfer.files); else tlAddSfxFiles(e.dataTransfer.files, ''); });
  $('#tlSfxFile').addEventListener('change', (e) => { tlAddSfxFiles(e.target.files, ''); e.target.value = ''; });
  $('#tlSfxNode').addEventListener('change', (e) => {
    const n = nodeById(e.target.value); if (!n || !n.rel) return;
    sfxList().push(sfxNew(n.rel, n.title, $('#tlSfxLayer').value, ''));
    timelineCfg().sfxOn = true; save(); renderTimeline(); toast('音效已加（音频节点）：' + n.title + '，在下面改秒数/挂镜');
  });
  $('#tlSfxOn').addEventListener('change', (e) => { timelineCfg().sfxOn = e.target.checked; if (!e.target.checked) tlSfxStop(); save(); renderTimeline(); });
  $('#tlSfxClear').onclick = async () => {
    if (!sfxList().length) return;
    if (!(await askConfirm(`清空全部 ${sfxList().length} 条音效？（只删音效轨条目，不删素材文件）`))) return;
    timelineCfg().sfx = []; tlSfxStop(); save(); renderTimeline();
  };
  $('#tlSfxExport').onclick = async () => {
    const segs = timelineNodes().filter(tlIncluded);
    const data = sfxList().map(x => ({ name: x.name, rel: x.rel, layer: x.layer,
      segment: x.segRef || (x.nodeId ? (nodeById(x.nodeId)?.title || '') : ''), offset: x.nodeId ? +x.offset || 0 : null,
      designStart: x.designStart != null ? x.designStart : null, designEnd: x.designEnd != null ? x.designEnd : null,
      start: +sfxStartOf(x).toFixed(2), dur: +x.dur || 0, vol: x.vol, fadeIn: +x.fadeIn || 0, fadeOut: +x.fadeOut || 0, loop: !!x.loop }));
    const r = await window.api.exportText({ text: JSON.stringify({ project: proj.name, sfx: data }, null, 2), name: `${proj.name}-音效清单.json` });
    if (!r.canceled) toast('音效清单已导出到 ' + r.path);
  };
  $('#tlSfxImport').addEventListener('change', (e) => { tlImportSoundPack(e.target.files); e.target.value = ''; });
  $('#tlSoundPackFile').addEventListener('change', (e) => { tlImportSoundPack(e.target.files); e.target.value = ''; });
}

const TRANSITIONS = { cut: '硬切', fade: '叠化', fadewhite: '闪白', zoomin: '推镜' };
const subStyleOf = () => Object.assign({ on: true, yellowOn: true, font: 'Microsoft YaHei', fontCustom: '', size: 40, margin: 42, yellowSize: 46 }, timelineCfg().subStyle || {});
const transOf = () => Object.assign({ type: 'cut', dur: 0.6 }, timelineCfg().transition || {});

// 台词提取：官方合用格式 (Sx) says ...: <d>[Chinese] 台词</d> 为主，
// 兼容旧 (Sx) says ...: "中文台词" / 「中文台词」；新旧混排按出现顺序合并、不丢句。
function extractDialogueLines(text) {
  const t = String(text || '');
  const hits = [...t.matchAll(/<d>\s*(?:\[[^\]]*\])?\s*([^<]+)<\/d>/g)]
    .map(x => ({ i: x.index, s: x[1].trim() })).filter(x => x.s);
  let pos = 0;
  for (const line of t.split('\n')) {
    const start = pos; pos += line.length + 1;
    if (/<d>/.test(line)) continue;
    if (!/\(S\d+\)/.test(line) || !/says/i.test(line)) continue;
    const m = /[:：]\s*["“「]([^"”」]+)["”」]/.exec(line) || /["“]([\u3400-\u9fff][^"”]*)["”]/.exec(line);
    if (m && /[\u3400-\u9fff]/.test(m[1])) hits.push({ i: start + m.index, s: m[1].trim() });
  }
  return hits.sort((a, b) => a.i - b.i).map(x => x.s);
}
const rawSubsOf = (n) => (Array.isArray(n.subtitles) && n.subtitles.length ? n.subtitles : extractDialogueLines(n.prompt));
const rawSubsOfOld = (n) => (Array.isArray(n.subtitles) && n.subtitles.length ? n.subtitles : [...String(n.prompt || '').matchAll(/<d>\s*(?:\[[^\]]*\])?\s*([^<]+)<\/d>/g)].map(x => x[1].trim()).filter(Boolean));
// 一条 <d> 里常有好几句：按句末标点拆开，长句再按逗号断成短句，绝不整段堆屏。
function splitSubtitleText(text) {
  const src = String(text || '').replace(/\s+/g, ' ').trim();
  if (!src) return [];
  const chunks = src.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || [src];
  const out = [];
  for (let chunk of chunks) {
    chunk = chunk.trim();
    if (!chunk) continue;
    while (chunk.length > 20) {
      const win = chunk.slice(0, 20);
      let cut = Math.max(win.lastIndexOf('，'), win.lastIndexOf('、'), win.lastIndexOf(','), win.lastIndexOf('……'), win.lastIndexOf('——'));
      if (cut < 7) cut = 17;
      else cut += chunk[cut] === '…' || chunk[cut] === '—' ? 2 : 1;
      out.push(chunk.slice(0, cut).trim());
      chunk = chunk.slice(cut).trim();
    }
    if (chunk) out.push(chunk);
  }
  return out.filter(Boolean);
}
const wrapSubtitleText = (text) => {
  const t = String(text || '').trim();
  if (t.length <= 18 || t.includes('\n')) return t;
  const mid = Math.floor(t.length / 2);
  let cut = -1;
  for (let d = 0; d < t.length; d++) {
    for (const i of [mid + d, mid - d]) {
      if (i > 5 && i < t.length - 5 && /[，、；：,;:]/.test(t[i])) { cut = i + 1; break; }
    }
    if (cut > 0) break;
  }
  if (cut < 0) cut = mid;
  return t.slice(0, cut).trim() + '\n' + t.slice(cut).trim();
};
function estimateSpeechSeconds(text) {
  const t = String(text || '');
  const chars = (t.match(/[\u3400-\u9fffA-Za-z0-9]/g) || []).length;
  const pauses = ((t.match(/……|\.\.\./g) || []).length * 0.35)
    + ((t.match(/[，、,]/g) || []).length * 0.14)
    + ((t.match(/[。！？!?；;]/g) || []).length * 0.22);
  return Math.min(6.5, Math.max(0.9, chars / 3.8 + pauses));
}
// 自动排时：按每句字数/停顿估说话时长，在段内留头尾气口；句前 0.2 秒入、说完即出。
// 用户在时间线改过文字或起止时间后，n.subtitleCues 固化保存，预览与导出共用同一份。
function subtitleCuesOf(n, durIn) {
  const dur = Math.max(0.5, +durIn || tlDur(n) || n.seconds || 12);
  if (Array.isArray(n.subtitleCues) && n.subtitleCues.length) {
    return n.subtitleCues.filter(c => c && String(c.text || '').trim()).map(c => {
      const start = Math.min(dur - 0.1, Math.max(0, +c.start || 0));
      const end = Math.min(dur, Math.max(start + 0.2, +c.end || start + 1));
      return { text: String(c.text).trim(), start: +start.toFixed(2), end: +end.toFixed(2) };
    }).sort((a, b) => a.start - b.start);
  }
  const groups = rawSubsOf(n).map(splitSubtitleText).filter(g => g.length);
  const flat = [];
  groups.forEach((g, gi) => g.forEach((text, si) => flat.push({ text, gi, si, speech: estimateSpeechSeconds(text) })));
  if (!flat.length) return [];
  const gapOf = (i) => i >= flat.length - 1 ? 0 : (flat[i + 1].gi !== flat[i].gi ? 0.55 : 0.15);
  const rawTotal = flat.reduce((sum, c, i) => sum + c.speech + gapOf(i), 0);
  const headPad = Math.min(1, Math.max(0.5, dur * 0.06));
  const avail = Math.max(1, dur - headPad - 0.5);
  let scale = Math.min(1.28, Math.max(0.72, avail / rawTotal));
  if (rawTotal * scale > avail) scale = avail / rawTotal;
  let cursor = headPad;
  const slack = Math.max(0, avail - rawTotal * scale);
  if (slack > 0) cursor += Math.min(2.5, slack * 0.45);
  const interGaps = flat.filter((c, i) => i < flat.length - 1 && flat[i + 1].gi !== c.gi).length;
  const extraInter = interGaps ? Math.max(0, slack - Math.min(2.5, slack * 0.45)) * 0.55 / interGaps : 0;
  const cues = flat.map((c, i) => {
    const speechStart = cursor;
    const speechEnd = Math.min(dur - 0.15, speechStart + c.speech * scale);
    cursor = speechEnd + gapOf(i) * scale + (i < flat.length - 1 && flat[i + 1].gi !== c.gi ? extraInter : 0);
    return {
      text: c.text,
      start: +Math.max(0, speechStart - 0.2).toFixed(2),
      end: +Math.min(dur, speechEnd + 0.12).toFixed(2),
    };
  });
  cues.forEach((c, i) => { if (cues[i + 1]) c.end = Math.min(c.end, +(cues[i + 1].start - 0.02).toFixed(2)); });
  return cues;
}
const subsOf = (n) => subtitleCuesOf(n).map(c => c.text);
function tlSubtitleListText() {
  const nodes = timelineNodes().filter(tlIncluded);
  const lines = [`# ${proj.name} 字幕清单核对（导出前逐句看错别字）`, ''];
  for (const n of nodes) {
    lines.push(`## ${n.title}`);
    if (n.yellowCard) lines.push(`- 黄字卡：${n.yellowCard}`);
    const cues = subtitleCuesOf(n);
    if (!cues.length) lines.push('- （无对白字幕）');
    cues.forEach((c, i) => lines.push(`- 字幕${i + 1} [${c.start.toFixed(1)}-${c.end.toFixed(1)}秒]：${c.text}`));
    lines.push('');
  }
  const cfg = timelineCfg();
  lines.push(`黑屏结尾：${cfg.endLine1 || ''} / ${cfg.endLine2 || ''}`);
  return lines.join('\n');
}
function tlOverlayTick() {
  const subEl = $('#tlSubtitle'), yEl = $('#tlYellow'), video = $('#tlVideo');
  if (!subEl || tl.idx < 0 || tl.idx >= tl.list.length) { subEl?.classList.add('hidden'); yEl?.classList.add('hidden'); return; }
  const n = nodeById(tl.list[tl.idx]); if (!n) return;
  const st = subStyleOf(), dur = tlDur(n) || 1, t = video.currentTime || 0;
  const font = st.fontCustom || st.font;
  let cur = '';
  if (st.on) {
    const cue = subtitleCuesOf(n, dur).find(c => t >= c.start && t < c.end);
    if (cue) cur = wrapSubtitleText(cue.text);
  }
  subEl.textContent = cur;
  subEl.style.fontFamily = font; subEl.style.fontSize = Math.max(16, st.size * 0.7) + 'px';
  subEl.style.bottom = Math.max(3, st.margin / 10) + '%';
  subEl.classList.toggle('hidden', !cur);
  const y = st.yellowOn ? (n.yellowCard || '') : '';
  yEl.textContent = y;
  yEl.style.fontFamily = font; yEl.style.fontSize = Math.max(18, st.yellowSize * 0.7) + 'px';
  yEl.classList.toggle('hidden', !y || t > Math.min(4.5, dur));
}
function renderTimeline() {
  const cfg = timelineCfg();
  $('#tlEnd1').value = cfg.endLine1 || '';
  $('#tlEnd2').value = cfg.endLine2 || '';
  $('#tlEndSec').value = cfg.endSeconds || 7;
  $('#tlMusicName').textContent = cfg.musicRel
    ? '已选：' + (cfg.musicName || cfg.musicRel)
    : '还没选音乐：把音乐文件拖进这个面板，或从画布音频节点选';
  const volPct = Math.round((cfg.musicVol != null ? cfg.musicVol : DEFAULT_MUSIC_VOL) * 100);
  $('#tlMusicVol').value = volPct;
  $('#tlMusicVolVal').textContent = volPct + '%';
  const tr = tlTransition();
  $('#tlMusicTrans').value = tr;
  $('#tlMusicTransVal').textContent = tr.toFixed(1) + '秒';
  const nodeSel = $('#tlMusicNode');
  const audNodes = proj.nodes.filter(n => n.kind === 'audio' && n.rel);
  nodeSel.innerHTML = '<option value="">从音频节点选…</option>' +
    audNodes.map(n => `<option value="${n.id}">${esc(n.title)}</option>`).join('');
  const st = subStyleOf(), trCfg = transOf();
  $('#tlSubOn').checked = st.on !== false; $('#tlYellowOn').checked = st.yellowOn !== false;
  $('#tlFont').value = st.font; $('#tlFontCustom').value = st.fontCustom || '';
  $('#tlSubSize').value = st.size; $('#tlSubSizeVal').textContent = st.size;
  $('#tlSubMargin').value = st.margin; $('#tlSubMarginVal').textContent = st.margin;
  $('#tlYellowSize').value = st.yellowSize; $('#tlYellowSizeVal').textContent = st.yellowSize;
  $('#tlTransition').value = trCfg.type; $('#tlTransDur').value = trCfg.dur;
  $('#tlTransDurVal').textContent = (+trCfg.dur).toFixed(1) + '秒';
  $('#tlAmbOn').checked = !!cfg.ambOn;
  $('#tlAmbName').textContent = cfg.ambRel ? '已选：' + (cfg.ambName || cfg.ambRel) : '还没选：拖环境音文件进来，或从音频节点选';
  const ambPct = Math.round((cfg.ambVol != null ? cfg.ambVol : 0.12) * 100);
  $('#tlAmbVol').value = ambPct; $('#tlAmbVolVal').textContent = ambPct + '%';
  const ambSel = $('#tlAmbNode');
  ambSel.innerHTML = '<option value="">从音频节点选…</option>' + audNodes.map(n => `<option value="${n.id}">${esc(n.title)}</option>`).join('');
  const pub = cfg.publish || {};
  if (document.activeElement !== $('#tlPubTitle')) $('#tlPubTitle').value = pub.title || '';
  if (document.activeElement !== $('#tlPubTopics')) $('#tlPubTopics').value = pub.topics || '';
  if (document.activeElement !== $('#tlPubBody')) $('#tlPubBody').value = pub.body || '';
  const cov = cfg.cover || {};
  $('#tlCoverOn').checked = !!cov.on;
  $('#tlCoverAutoTitle').checked = cov.autoTitle !== false;
  if (document.activeElement !== $('#tlCoverTitle')) {
    const pubC = cfg.publish || {};
    $('#tlCoverTitle').value = cov.title != null ? cov.title : (cov.autoTitle === false ? '' : (pubC.coverText || pubC.title || ''));
  }
  if (cov.size) $('#tlCoverSize').value = cov.size;
  renderSfx();
  renderSfxPlan();
  const nodes = timelineNodes();
  const box = $('#tlRows');
  box.innerHTML = '';
  if (!nodes.length) box.innerHTML = '<div class="histEmpty">还没有已生成的视频段。生成后各段会出现在这里拼播预览。</div>';
  nodes.forEach((n, i) => {
    const cue = cueOf(n);
    const row = document.createElement('div');
    row.className = 'tlRow' + (tl.playing && tl.list[tl.idx] === n.id ? ' playing' : '');
    row.draggable = true; row.dataset.id = n.id;
    row.innerHTML = `<input type="checkbox" class="tInc" ${tlIncluded(n) ? 'checked' : ''}>
      <span class="tTitle">${esc(n.title)}</span>
      <span class="tMeta">第${(n.history || []).length}版 · ${tlDur(n).toFixed(1)}秒</span>
      <span class="tCueLab">音乐点</span>
      <select class="tCue">${Object.entries(CUE_MODES).map(([k, v]) =>
        `<option value="${k}" ${cue.mode === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <input type="range" class="tCueVol" min="0" max="100" value="${Math.round((cue.vol != null ? cue.vol : DEFAULT_CUE_VOL) * 100)}" title="该段音乐音量档位">
      <span class="tCueVal">${Math.round((cue.vol != null ? cue.vol : DEFAULT_CUE_VOL) * 100)}%</span>
      <span class="spacer"></span>
      <button class="tPlay">▶ 从这段播</button><button class="tUp">↑</button><button class="tDown">↓</button>`;
    const setCue = (patch) => {
      cfg.cues = cfg.cues || {};
      cfg.cues[n.id] = { ...cueOf(n), ...patch };
      save();
    };
    row.querySelector('.tCue').addEventListener('change', (e) => setCue({ mode: e.target.value }));
    row.querySelector('.tCueVol').addEventListener('input', (e) => {
      row.querySelector('.tCueVal').textContent = e.target.value + '%';
      setCue({ vol: e.target.value / 100 });
    });
    // 拖行排序时别让滑杆/下拉触发行拖拽
    row.querySelectorAll('select,input,button').forEach(el =>
      el.addEventListener('pointerdown', () => { row.draggable = false; setTimeout(() => row.draggable = true, 300); }));
    row.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); row.classList.add('dragover'); } });
    row.addEventListener('dragleave', () => row.classList.remove('dragover'));
    row.addEventListener('drop', (e) => {
      if (!(e.dataTransfer.files && e.dataTransfer.files.length)) return;
      e.preventDefault(); e.stopPropagation(); row.classList.remove('dragover');
      tlAddSfxFiles(e.dataTransfer.files, n.id);
    });
    row.querySelector('.tInc').addEventListener('change', (e) => {
      cfg.excluded = (cfg.excluded || []).filter(x => x !== n.id);
      if (!e.target.checked) cfg.excluded.push(n.id);
      save(); renderTimeline();
    });
    row.querySelector('.tPlay').onclick = () => tlPlayFrom(n.id);
    const move = (d) => {
      const ids = timelineNodes().map(x => x.id);
      const j = ids.indexOf(n.id) + d;
      if (j < 0 || j >= ids.length) return;
      [ids[ids.indexOf(n.id)], ids[j]] = [ids[j], ids[ids.indexOf(n.id)]];
      cfg.order = ids; save(); renderTimeline();
    };
    row.querySelector('.tUp').onclick = () => move(-1);
    row.querySelector('.tDown').onclick = () => move(1);
    row.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'tl:' + n.id));
    row.addEventListener('dragover', (e) => e.preventDefault());
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      const fromId = (e.dataTransfer.getData('text/plain') || '').replace(/^tl:/, '');
      if (!fromId || fromId === n.id) return;
      const ids = timelineNodes().map(x => x.id).filter(x => x !== fromId);
      ids.splice(ids.indexOf(n.id), 0, fromId);
      cfg.order = ids; save(); renderTimeline();
    });
    box.appendChild(row);
    const er = document.createElement('div');
    er.className = 'tlEditRow';
    er.innerHTML = `<span class="tLab">${esc(n.title)} 黄字</span><input class="tYellow" placeholder="黄字卡（顶部，留空不烧）" value="${esc(n.yellowCard || '')}">`;
    er.querySelector('.tYellow').addEventListener('input', (e) => { n.yellowCard = e.target.value; save(); });
    box.appendChild(er);
    const cues = subtitleCuesOf(n);
    cues.forEach((cue, si) => {
      const sr = document.createElement('div');
      sr.className = 'tlEditRow tlSubRow';
      sr.innerHTML = `<span class="tLab">字幕${si + 1}</span><input class="tSub" value="${esc(cue.text)}" title="字幕文字，可改错别字">
        <label class="tTimeLab">入 <input class="tSubStart" type="number" min="0" step="0.1" value="${cue.start.toFixed(1)}"> 秒</label>
        <label class="tTimeLab">出 <input class="tSubEnd" type="number" min="0" step="0.1" value="${cue.end.toFixed(1)}"> 秒</label>
        <button class="tSubAdd" title="在这一句后加一句">+句</button><button class="tSubDel" title="删除这一句">删</button>`;
      const materialize = () => { if (!Array.isArray(n.subtitleCues) || !n.subtitleCues.length) n.subtitleCues = subtitleCuesOf(n); return n.subtitleCues; };
      sr.querySelector('.tSub').addEventListener('input', (e) => { materialize()[si].text = e.target.value; save(); tlOverlayTick(); });
      sr.querySelector('.tSubStart').addEventListener('change', (e) => { materialize()[si].start = Math.max(0, +e.target.value || 0); save(); renderTimeline(); tlOverlayTick(); });
      sr.querySelector('.tSubEnd').addEventListener('change', (e) => { materialize()[si].end = Math.max(0.2, +e.target.value || 0); save(); renderTimeline(); tlOverlayTick(); });
      sr.querySelector('.tSubAdd').onclick = () => { const cs = materialize(); cs.splice(si + 1, 0, { text: '新字幕', start: cue.end, end: Math.min(tlDur(n) || cue.end + 1, cue.end + 1.5) }); save(); renderTimeline(); };
      sr.querySelector('.tSubDel').onclick = () => { materialize().splice(si, 1); save(); renderTimeline(); tlOverlayTick(); };
      box.appendChild(sr);
    });
    if (cues.length) {
      const ar = document.createElement('div');
      ar.className = 'tlEditRow';
      ar.innerHTML = `<span class="tLab">${esc(n.title)} 字幕时序</span><span class="tHint">已按句拆分自动排时（句前0.2秒入、说完出），起止秒可微调</span><button class="tSubAuto">重新自动排时</button>`;
      ar.querySelector('.tSubAuto').onclick = () => { delete n.subtitleCues; save(); renderTimeline(); tlOverlayTick(); toast(n.title + ' 字幕已重新按句自动排时'); };
      box.appendChild(ar);
    } else {
      const ar = document.createElement('div');
      ar.className = 'tlEditRow';
      ar.innerHTML = `<span class="tLab">${esc(n.title)} 字幕</span><span class="tHint">无字幕cue：提示词里没解析到台词（认 &lt;d&gt; 或 (S1) says: "台词" 格式）</span><button class="tSubGen">一键从提示词生成</button>`;
      ar.querySelector('.tSubGen').onclick = () => { n.subtitles = extractDialogueLines(n.prompt); delete n.subtitleCues; save(); renderTimeline(); tlOverlayTick(); toast(n.subtitles.length ? n.title + ' 已生成' + n.subtitles.length + '句字幕' : n.title + ' 提示词里仍没台词，手动在生成器补台词行', 6000); };
      box.appendChild(ar);
    }
  });
  const total = nodes.filter(tlIncluded).reduce((s, n) => s + tlDur(n), 0) + (+cfg.endSeconds || 7);
  $('#tlTotal').textContent = `拼播总时长约 ${total.toFixed(1)} 秒（段 ${nodes.filter(tlIncluded).length} 个 + 黑屏 ${+cfg.endSeconds || 7} 秒）`;
}
// 一键配乐模板：开场淡入→冲突抽空→推进压低→空镜抬高→高潮砸满→金句抽空→收尾淡出
// 8 段按定版位置套；段数不同时按比例映射到同一条情绪曲线。
function tlApplyCueTemplate() {
  const cfg = timelineCfg();
  const nodes = timelineNodes().filter(tlIncluded);
  if (!nodes.length) { toast('没有可套模板的段（先生成并勾选）'); return; }
  const curve8 = ['fadein', 'mute', 'duck', 'duck', 'raise', 'full', 'mute', 'fadeout'];
  cfg.cues = cfg.cues || {};
  nodes.forEach((n, i) => {
    const pos = nodes.length === 1 ? 0 : Math.round(i * 7 / (nodes.length - 1));
    const oldVol = cueOf(n).vol;
    // 套模板时把旧版默认档位60%升到80%；用户调过的其它档位保留
    cfg.cues[n.id] = { mode: curve8[pos], vol: oldVol == null || oldVol === 0.6 ? DEFAULT_CUE_VOL : oldVol };
  });
  save(); renderTimeline();
  toast(`配乐模板已套到 ${nodes.length} 段：开场淡入→冲突抽空→推进压低→空镜抬高→高潮砸满→金句抽空→收尾淡出，黑屏停`);
}
function tlCueListText() {
  const cfg = timelineCfg();
  const nodes = timelineNodes().filter(tlIncluded);
  let t = 0;
  const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const lines = [`# ${proj.name} 音乐点清单`, '',
    `音乐：${cfg.musicName || cfg.musicRel || '（未选）'} · 总音量 ${Math.round((cfg.musicVol != null ? cfg.musicVol : DEFAULT_MUSIC_VOL) * 100)}% · 过渡时长 ${tlTransition().toFixed(1)}秒（段间平滑过渡，抽空留底、黑屏2秒淡出）`, ''];
  for (const n of nodes) {
    const cue = cueOf(n), d = tlDur(n);
    lines.push(`- ${fmt(t)}–${fmt(t + d)} ${n.title}（${d.toFixed(1)}秒）音乐点：${CUE_MODES[cue.mode] || cue.mode} · 音量档位 ${Math.round((cue.vol != null ? cue.vol : DEFAULT_CUE_VOL) * 100)}%`);
    t += d;
  }
  lines.push(`- ${fmt(t)}–${fmt(t + (+cfg.endSeconds || 7))} 黑屏结尾（${+cfg.endSeconds || 7}秒）音乐：2秒淡出`);
  lines.push('', '口径：台词压低=音乐让出台词；空镜抬高=无台词段音乐抬起；抽空=金句/冲突段音乐渐弱到留底不归零；砸满=高潮段音乐拉满。');
  lines.push('', tlSfxListText());
  return lines.join('\n');
}
async function tlPlayFrom(startId) {
  const list = timelineNodes().filter(tlIncluded);
  if (!list.length) { toast('没有可拼播的段（先生成，或勾选要播的段）'); return; }
  tlStop();
  tl.list = list.map(n => n.id);
  tl.idx = Math.max(0, tl.list.indexOf(startId));
  tl.playing = true;
  await tlMusicStart(tl.list[tl.idx]);
  tlSfxStart(tlOffsetOf(tl.list[tl.idx]));
  clearInterval(tl.subTimer); tl.subTimer = setInterval(tlOverlayTick, 120);
  const cfgA = timelineCfg(), amb = $('#tlAmb');
  if (cfgA.ambOn && cfgA.ambRel && amb) {
    const url = await assetUrl(cfgA.ambRel);
    if (amb.dataset.rel !== cfgA.ambRel) { amb.src = url; amb.dataset.rel = cfgA.ambRel; }
    amb.volume = cfgA.ambVol != null ? cfgA.ambVol : 0.12;
    amb.play().catch(() => {});
  }
  await tlPlayCurrent();
}
async function tlPlayCurrent() {
  tlSfxPlanStop(); // 切段清理上一段自动规划音效
  const cfg = timelineCfg();
  const video = $('#tlVideo'), card = $('#tlEndCard');
  if (tl.idx >= tl.list.length) { // 黑屏结尾，音乐 2 秒淡出
    tl.blackAt = Date.now();
    video.pause(); video.removeAttribute('src'); video.load();
    $('#tlEndLine1').textContent = cfg.endLine1 || '';
    $('#tlEndLine2').textContent = cfg.endLine2 || '';
    card.classList.remove('hidden');
    $('#tlNow').textContent = '黑屏结尾';
    renderTimeline();
    tl.timer = setTimeout(() => { tlStop(); toast('拼播预览结束'); }, (+cfg.endSeconds || 7) * 1000);
    return;
  }
  const n = nodeById(tl.list[tl.idx]);
  if (!n) { tl.idx++; return tlPlayCurrent(); }
  card.classList.add('hidden');
  $('#tlNow').textContent = `${n.title}（${tl.idx + 1}/${tl.list.length}）· 音乐：${CUE_MODES[cueOf(n).mode] || ''}`;
  video.src = await assetUrl(n.rel);
  const tr = transOf();
  video.className = '';
  if (tr.type !== 'cut' && tl.idx > 0) {
    video.classList.add(tr.type === 'fadewhite' ? 'transWhite' : tr.type === 'zoomin' ? 'transZoom' : 'transFade');
    setTimeout(() => { video.className = ''; }, Math.max(200, tr.dur * 1000));
  }
  renderTimeline();
  video.play().catch(() => {});
  tlSfxPlanSchedule(n);
}
function tlStop() {
  tl.playing = false; tl.idx = -1;
  clearTimeout(tl.timer); clearInterval(tl.subTimer);
  $('#tlSubtitle')?.classList.add('hidden'); $('#tlYellow')?.classList.add('hidden'); $('#tlAmb')?.pause(); tlSfxStop(); tlSfxPlanStop();
  tlMusicStop();
  const video = $('#tlVideo');
  if (video) { video.pause(); }
  $('#tlEndCard')?.classList.add('hidden');
  const now = $('#tlNow'); if (now) now.textContent = '';
  if (!$('#timelinePanel').classList.contains('hidden')) renderTimeline();
}
async function tlSetMusicFile(file) {
  if (!file) return;
  if (!/^audio\//.test(file.type || '') && !/\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(file.name)) {
    toast('这不是音频文件，音乐轨只收 mp3/wav/m4a 等音频'); return;
  }
  const srcPath = window.api.getPathForFile(file);
  if (!srcPath) { toast('拿不到这个文件的本地路径，换个方式：点「选本地音乐」'); return; }
  const r = await window.api.importAsset({ srcPath, projectId: proj.id, nodeId: 'bgm-' + uid() });
  const cfg = timelineCfg();
  cfg.musicRel = r.rel; cfg.musicName = r.fileName || file.name;
  save(); renderTimeline();
  if (!warnPremixBed(file.name))
    toast('音乐已挂上：' + cfg.musicName + '。套个模板或逐段设音乐点，然后从头拼播听混音');
}
function initTimeline() {
  $('#timelineBtn').onclick = () => { $('#timelinePanel').classList.remove('hidden'); renderTimeline(); };
  $('#tlClose').onclick = () => { tlStop(); $('#timelinePanel').classList.add('hidden'); };
  $('#timelinePanel').addEventListener('pointerdown', (e) => { if (e.target.id === 'timelinePanel') { tlStop(); $('#timelinePanel').classList.add('hidden'); } });
  initSfx();
  // 自动规划音效（声音设计）：总音量默认50%不盖人声；自动配/逐条删/清空重配/导出规划清单
  $('#tlSfxPlanVol').addEventListener('input', (e) => {
    timelineCfg().sfxVol = e.target.value / 100;
    $('#tlSfxPlanVolVal').textContent = e.target.value + '%';
    save();
  });
  $('#tlSfxAuto').onclick = tlAutoSfx;
  $('#tlSfxPlanClear').onclick = () => { timelineCfg().sfxCues = {}; tlSfxPlanStop(); save(); renderTimeline(); toast('自动规划清单已清空，点「自动配音效」重新配'); };
  $('#tlSfxPlanExport').onclick = async () => {
    const r = await window.api.exportText({ text: tlSfxListText(), name: `${proj.name}-音效轨规划清单.md` });
    if (!r.canceled) toast('音效轨规划清单已导出到 ' + r.path);
  };
  $('#tlPlay').onclick = () => tlPlayFrom(null);
  $('#tlStop').onclick = tlStop;
  const video = $('#tlVideo');
  video.addEventListener('ended', () => { if (tl.playing) { tl.idx++; tlPlayCurrent(); } });
  video.addEventListener('pause', () => { if (tl.playing && !video.ended) { $('#tlMusic').pause(); tlSfxStop(); tlSfxPlanStop(); } });
  video.addEventListener('play', () => { if (!tl.playing) return; if (timelineCfg().musicRel) $('#tlMusic').play().catch(() => {}); if (!tl.sfxScheduled) tlSfxStart(tlAbsNow()); const cur = nodeById(tl.list[tl.idx]); if (cur) tlSfxPlanSchedule(cur, video.currentTime || 0); });
  const bindEnd = (id, key, num) => $(id).addEventListener('input', (e) => {
    timelineCfg()[key] = num ? Math.min(30, Math.max(1, +e.target.value || 7)) : e.target.value;
    save(); renderTimelineTotalOnly();
  });
  const renderTimelineTotalOnly = () => {
    const cfg = timelineCfg();
    const nodes = timelineNodes().filter(tlIncluded);
    const total = nodes.reduce((s, n) => s + tlDur(n), 0) + (+cfg.endSeconds || 7);
    $('#tlTotal').textContent = `拼播总时长约 ${total.toFixed(1)} 秒（段 ${nodes.length} 个 + 黑屏 ${+cfg.endSeconds || 7} 秒）`;
  };
  bindEnd('#tlEnd1', 'endLine1'); bindEnd('#tlEnd2', 'endLine2'); bindEnd('#tlEndSec', 'endSeconds', true);
  // 音乐轨：拖入 / 选文件 / 从音频节点选 / 清除 / 总音量
  const bar = $('#tlMusicBar');
  bar.addEventListener('dragover', (e) => { e.preventDefault(); bar.classList.add('dragover'); });
  bar.addEventListener('dragleave', () => bar.classList.remove('dragover'));
  bar.addEventListener('drop', (e) => {
    e.preventDefault(); bar.classList.remove('dragover');
    tlSetMusicFile(e.dataTransfer.files && e.dataTransfer.files[0]);
  });
  $('#timelinePanel').addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
  $('#timelinePanel').addEventListener('drop', (e) => {
    if (e.target.closest('#tlMusicBar') || e.target.closest('#tlSfxBar') || e.target.closest('#tlAmbBar') || e.target.closest('.tlRow')) return;
    if (e.dataTransfer.files && e.dataTransfer.files.length) {
      e.preventDefault();
      if (isSoundPackDrop(e.dataTransfer.files)) tlImportSoundPack(e.dataTransfer.files);
      else tlSetMusicFile(e.dataTransfer.files[0]);
    }
  });
  $('#tlMusicFile').addEventListener('change', (e) => { tlSetMusicFile(e.target.files[0]); e.target.value = ''; });
  $('#tlMusicNode').addEventListener('change', (e) => {
    const n = nodeById(e.target.value);
    if (!n || !n.rel) return;
    const cfg = timelineCfg();
    cfg.musicRel = n.rel; cfg.musicName = n.title;
    save(); renderTimeline();
    toast('音乐已挂上（音频节点）：' + n.title);
  });
  $('#tlMusicClear').onclick = () => {
    const cfg = timelineCfg();
    cfg.musicRel = ''; cfg.musicName = '';
    tlMusicStop(); save(); renderTimeline();
  };
  $('#tlMusicVol').addEventListener('input', (e) => {
    timelineCfg().musicVol = e.target.value / 100;
    $('#tlMusicVolVal').textContent = e.target.value + '%';
    save();
  });
  $('#tlMusicTrans').addEventListener('input', (e) => {
    timelineCfg().musicTransition = +e.target.value;
    $('#tlMusicTransVal').textContent = (+e.target.value).toFixed(1) + '秒';
    save();
  });
  $('#tlCueTemplate').onclick = tlApplyCueTemplate;
  $('#tlCueExport').onclick = async () => {
    const r = await window.api.exportText({ text: tlCueListText(), name: `${proj.name}-音乐点清单.md` });
    if (!r.canceled) toast('音乐点清单已导出到 ' + r.path);
  };
  const bindSub = () => {
    const cfg = timelineCfg();
    cfg.subStyle = { on: $('#tlSubOn').checked, yellowOn: $('#tlYellowOn').checked,
      font: $('#tlFont').value, fontCustom: $('#tlFontCustom').value.trim(),
      size: +$('#tlSubSize').value, margin: +$('#tlSubMargin').value, yellowSize: +$('#tlYellowSize').value };
    $('#tlSubSizeVal').textContent = $('#tlSubSize').value;
    $('#tlSubMarginVal').textContent = $('#tlSubMargin').value;
    $('#tlYellowSizeVal').textContent = $('#tlYellowSize').value;
    save(); tlOverlayTick();
  };
  ['#tlSubOn','#tlYellowOn','#tlFont','#tlFontCustom','#tlSubSize','#tlSubMargin','#tlYellowSize']
    .forEach(id => $(id).addEventListener('input', bindSub));
  const bindTrans = () => {
    timelineCfg().transition = { type: $('#tlTransition').value, dur: +$('#tlTransDur').value };
    $('#tlTransDurVal').textContent = (+$('#tlTransDur').value).toFixed(1) + '秒';
    save();
  };
  $('#tlTransition').addEventListener('change', bindTrans);
  $('#tlTransDur').addEventListener('input', bindTrans);
  $('#tlSubCheck').onclick = async () => {
    const r = await window.api.exportText({ text: tlSubtitleListText(), name: `${proj.name}-字幕清单.md` });
    if (!r.canceled) toast('字幕清单已导出，逐句核对错别字后回时间线改字');
  };
  // 五大痛点2：响度预检LUFS面板+归一增益（对白-16/音乐-27/底噪-30/音效峰值口径）
  $('#tlLoudCheck').onclick = async () => {
    if (!featOn('loudness')) { toast('「响度预检LUFS+归一」开关已关，先在设置打开'); return; }
    const cfg = timelineCfg(), nodes = timelineNodes().filter(tlIncluded);
    const items = nodes.map(n => ({ rel: n.rel, name: n.title, layer: '对白', target: -16 }));
    if (cfg.musicRel) items.push({ rel: cfg.musicRel, name: cfg.musicName || '音乐', layer: '音乐', target: -27 });
    if (cfg.ambRel) items.push({ rel: cfg.ambRel, name: cfg.ambName || '环境', layer: '底噪', target: -30 });
    for (const x of (cfg.sfx || [])) if (x.rel && !items.some(i => i.rel === x.rel))
      items.push({ rel: x.rel, name: x.name, layer: '音效', target: -20 });
    if (!items.length) { toast('没有可测的段/轨道'); return; }
    $('#tlLoudSummary').textContent = '测响度中（本机 ffmpeg 逐条测 LUFS）…';
    try {
      const res = await window.api.measureLoudness({ items });
      cfg.normGains = cfg.normGains || {};
      const rows = res.map(r => {
        if (r.error || !isFinite(r.i)) return `${r.layer}「${r.name}」测不出：${r.error || ''}`;
        const gain = Math.max(-12, Math.min(12, +(r.target - r.i).toFixed(1)));
        cfg.normGains[r.rel] = gain;
        const spread = r.layer === '对白' && Math.abs(r.i + 16) > 2 ? ' ⚠段间差>2LU' : '';
        return `${r.layer}「${r.name}」${r.i.toFixed(1)} LUFS 峰值${r.tp.toFixed(1)}dBTP → 增益${gain >= 0 ? '+' : ''}${gain}dB${spread}`;
      });
      save();
      $('#tlLoudSummary').textContent = `响度预检完成 ${res.filter(r => isFinite(r.i)).length}/${res.length} 条，归一增益已存，导出自动套用（对白-16/音乐低11LU/底噪-30）`;
      $('#tlLoudRows').innerHTML = rows.map(esc).join('<br>');
    } catch (err) { $('#tlLoudSummary').textContent = '响度预检失败：' + (err.message || err); }
  };
  // 五大痛点6：字幕强制对齐轻量版（实际语音活动段内按字数比例排cue）
  $('#tlAlignSubs').onclick = async () => {
    if (!featOn('forcedAlign')) { toast('「字幕强制对齐」开关已关，先在设置打开'); return; }
    const nodes = timelineNodes().filter(tlIncluded);
    let done = 0, low = [];
    for (const n of nodes) {
      const lines = rawSubsOf(n).flatMap(splitSubtitleText);
      if (!lines.length) continue;
      try {
        const { dur, spans } = await window.api.alignSpeech({ rel: n.rel });
        const D = tlDur(n) || dur;
        const speech = spans.reduce((s, x) => s + x.end - x.start, 0);
        const rate = D ? speech / D : 0;
        n.alignRate = +rate.toFixed(2);
        if (!spans.length || rate < 0.08) { low.push(n.title); continue; }
        const weights = lines.map(s => Math.max(2, s.length));
        const totalW = weights.reduce((a, b) => a + b, 0);
        let pos = 0; const cues = [];
        const atSpeech = (frac) => { // 语音时间轴比例→实际秒
          let need = frac * speech;
          for (const sp of spans) { const len = sp.end - sp.start;
            if (need <= len) return sp.start + need; need -= len; }
          return spans[spans.length - 1].end;
        };
        lines.forEach((text, i) => {
          const s0 = atSpeech(pos / totalW); pos += weights[i];
          const s1 = atSpeech(pos / totalW);
          cues.push({ text, start: +Math.max(0, s0 - 0.2).toFixed(2),
            end: +Math.min(D, Math.max(s0 + 0.3, s1 + 0.12)).toFixed(2) });
        });
        cues.forEach((c, i) => { if (cues[i + 1]) c.end = Math.min(c.end, +(cues[i + 1].start - 0.02).toFixed(2)); });
        n.subtitleCues = cues; done++;
        if (rate < 0.25) low.push(n.title + '(语音占比' + Math.round(rate * 100) + '%)');
      } catch (err) { low.push(n.title + ':' + (err.message || err)); }
    }
    save(); renderTimeline(); tlOverlayTick();
    toast(`字幕强制对齐完成 ${done} 段（按实际语音位置排cue）` +
      (low.length ? `；⚠匹配率低/失败 ${low.join('、')}——可能是改词/漏说/串声，回落原排时请人工核` : ''), 12000);
  };
  $('#tlExportSrt').onclick = async () => {
    const nodes = timelineNodes().filter(tlIncluded);
    const fmt = (s) => { const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60),
      ss = Math.floor(s % 60), ms = Math.round((s % 1) * 1000);
      return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(ss).padStart(2,'0')},${String(ms).padStart(3,'0')}`; };
    let t = 0, idx = 1; const out = [];
    for (const n of nodes) {
      for (const c of subtitleCuesOf(n, tlDur(n)))
        out.push(`${idx++}\n${fmt(t + c.start)} --> ${fmt(t + c.end)}\n${c.text}\n`);
      t += tlDur(n);
    }
    if (!out.length) { toast('没有字幕cue可导'); return; }
    const r = await window.api.exportText({ text: out.join('\n'), name: `${proj.name}-字幕.srt` });
    if (!r.canceled) toast('SRT已导出到 ' + r.path + '（剪映可导入）');
  };
  async function tlExportFinal(btn, label) {
    const cfg = timelineCfg();
    const nodes = timelineNodes().filter(tlIncluded);
    if (!nodes.length) { toast('没有可导出的段（先生成并勾选）'); return; }
    const stC = subStyleOf(), trC = transOf();
    const sfxPC = tlSfxCounts();
    if (!(await askConfirm(`一键成片开关：字幕${stC.on ? '开' : '关'} · 黄字${stC.yellowOn ? '开' : '关'} · 转场${TRANSITIONS[trC.type]} · 音乐${cfg.musicRel ? '开' : '无'} · 环境音${cfg.ambOn && cfg.ambRel ? '开' : '关'} · 音效${cfg.sfxOn !== false && (cfg.sfx || []).length ? (cfg.sfx || []).length + '条' : '无'} · 自动规划音效${sfxOn() ? `开（共${sfxPC.total}条，已挂文件${sfxPC.matched}条进成片，待选文件${sfxPC.pending}条不进成片）` : '关'}。不合适的先取消去关掉。\n导出前核对字幕（错别字回时间线逐句改）：\n` +
      nodes.map(n => `${n.title}：${subsOf(n).join(' / ') || '（无字幕）'}${n.yellowCard ? '；黄字：' + n.yellowCard : ''}`).join('\n')))) return;
    btn.disabled = true; const old = btn.textContent; btn.textContent = '成片导出中…';
    try {
      let t = 0;
      const gains = (featOn('loudness') && cfg.normGains) || {};
      const segs = nodes.map(n => {
        const cue = cueOf(n), d = tlDur(n);
        const s = { rel: n.rel, title: n.title, start: t, dur: d, mode: cue.mode,
          vol: cue.vol != null ? cue.vol : DEFAULT_CUE_VOL, gainDb: gains[n.rel],
          subtitles: subsOf(n), subtitleCues: subtitleCuesOf(n, d), yellowCard: n.yellowCard || '' };
        t += d; return s;
      });
      const r = await window.api.exportMix({
        projectName: proj.name, segments: segs, musicRel: cfg.musicRel || '',
        musicVol: cfg.musicVol != null ? cfg.musicVol : DEFAULT_MUSIC_VOL,
        endSeconds: +cfg.endSeconds || 7, endLine1: cfg.endLine1 || '', endLine2: cfg.endLine2 || '',
        transition: tlTransition(), subStyle: subStyleOf(), segTransition: transOf(),
        ambRel: cfg.ambOn ? (cfg.ambRel || '') : '', ambVol: cfg.ambVol != null ? cfg.ambVol : 0.12,
        loudnessOn: featOn('loudness'), sidechainDuck: featOn('sidechainDuck'),
        loudnorm: featOn('loudnormExport'), segFade: featOn('loudnormExport'),
        musicGainDb: gains[cfg.musicRel], ambGainDb: gains[cfg.ambRel],
        stemDialogueRel: featOn('stemCue') ? (cfg.stemDialogueRel || '') : '',
        sfx: cfg.sfxOn === false ? [] : sfxList().map(x => ({ rel: x.rel, name: x.name, layer: x.layer,
          start: +sfxStartOf(x).toFixed(3), segIndex: x.nodeId ? nodes.findIndex(n => n.id === x.nodeId) : -1,
          dur: +x.dur || 0, vol: x.vol != null ? +x.vol : 0.5,
          fadeIn: +x.fadeIn || 0, fadeOut: +x.fadeOut || 0, loop: !!x.loop, gainDb: gains[x.rel] })),
        // 自动规划音效：只传已挂文件的（待选文件/静默标记不进成片，确认框已明说条数）
        sfxVol: sfxMaster(),
        sfxCues: sfxOn() ? nodes.flatMap((n, segIndex) => ((cfg.sfxCues || {})[n.id] || [])
          .filter(c => c.rel && c.cat !== '静默')
          .map(c => ({ rel: c.rel, cat: c.cat, name: c.name, segIndex,
            at: segs[segIndex].start + (+c.at || 0), vol: +c.vol || 0 }))) : [],
      });
      if (!r.canceled) toast(label + '已导出到 ' + r.path + (r.loudness
        ? `｜响度 ${r.loudness.before.i.toFixed(1)}→${r.loudness.after ? r.loudness.after.i.toFixed(1) : '?'} LUFS（目标-15，峰值${r.loudness.after ? r.loudness.after.tp.toFixed(1) : '?'}dBTP）`
        : r.loudnessError ? '｜loudnorm失败已交付未归一版：' + r.loudnessError : ''), 12000);
    } catch (err) {
      toast('导出失败：' + (err.message || err), 9000);
    } finally { btn.disabled = false; btn.textContent = old; }
  }
  // 环境音轨：独立开关，默认关；选了文件自动开，可随时关掉不用
  async function tlSetAmbFile(file) {
    if (!file) return;
    const srcPath = window.api.getPathForFile(file);
    if (!srcPath) { toast('拿不到这个文件的本地路径，点「选本地环境音」'); return; }
    const r = await window.api.importAsset({ srcPath, projectId: proj.id, nodeId: 'amb-' + uid() });
    const cfg = timelineCfg();
    cfg.ambRel = r.rel; cfg.ambName = r.fileName || file.name; cfg.ambOn = true;
    if (cfg.ambVol == null) cfg.ambVol = 0.12;
    save(); renderTimeline();
    if (!warnPremixBed(file.name))
      toast('环境音已挂上并启用：' + cfg.ambName + '（垫底' + Math.round(cfg.ambVol * 100) + '%，可关）');
  }
  const ambBar = $('#tlAmbBar');
  ambBar.addEventListener('dragover', (e) => { e.preventDefault(); ambBar.classList.add('dragover'); });
  ambBar.addEventListener('dragleave', () => ambBar.classList.remove('dragover'));
  ambBar.addEventListener('drop', (e) => { e.preventDefault(); ambBar.classList.remove('dragover'); tlSetAmbFile(e.dataTransfer.files && e.dataTransfer.files[0]); });
  $('#tlAmbFile').addEventListener('change', (e) => { tlSetAmbFile(e.target.files[0]); e.target.value = ''; });
  $('#tlAmbNode').addEventListener('change', (e) => {
    const n = nodeById(e.target.value); if (!n || !n.rel) return;
    const cfg = timelineCfg(); cfg.ambRel = n.rel; cfg.ambName = n.title; cfg.ambOn = true;
    save(); renderTimeline(); toast('环境音已挂上（音频节点）：' + n.title);
  });
  $('#tlAmbClear').onclick = () => { const cfg = timelineCfg(); cfg.ambRel = ''; cfg.ambName = ''; cfg.ambOn = false; $('#tlAmb')?.pause(); save(); renderTimeline(); };
  $('#tlAmbOn').addEventListener('change', (e) => { timelineCfg().ambOn = e.target.checked; if (!e.target.checked) $('#tlAmb')?.pause(); save(); });
  $('#tlAmbVol').addEventListener('input', (e) => {
    timelineCfg().ambVol = e.target.value / 100;
    $('#tlAmbVolVal').textContent = e.target.value + '%';
    const amb = $('#tlAmb'); if (amb) amb.volume = e.target.value / 100;
    save();
  });
  $('#tlAmbTemplate').onclick = () => {
    const cfg = timelineCfg(); cfg.ambVol = 0.12; if (cfg.ambRel) cfg.ambOn = true;
    save(); renderTimeline(); toast('环境音垫底模板已套：全程12%垫底、首尾淡入淡出，不盖人声');
  };
  // 发布文案：可改字，逐项复制或一键全复制；不用就不复制
  const pubSave = () => {
    const cfg = timelineCfg();
    cfg.publish = { ...(cfg.publish || {}), title: $('#tlPubTitle').value, topics: $('#tlPubTopics').value, body: $('#tlPubBody').value };
    save();
  };
  ['#tlPubTitle', '#tlPubTopics', '#tlPubBody'].forEach(id => $(id).addEventListener('input', pubSave));
  const copyText = async (txt, label) => {
    if (!txt.trim()) { toast(label + '是空的，先导入全套包或手动填'); return; }
    try { await navigator.clipboard.writeText(txt); toast(label + '已复制，去平台粘贴即可'); }
    catch { toast('复制失败，手动选中文字复制', 6000); }
  };
  document.querySelectorAll('#tlPubBar [data-copy]').forEach(b => b.onclick = () => {
    const k = b.dataset.copy;
    copyText(k === 'title' ? $('#tlPubTitle').value : k === 'topics' ? $('#tlPubTopics').value : $('#tlPubBody').value,
      k === 'title' ? '标题' : k === 'topics' ? '话题词' : '简介');
  });
  $('#tlPubCopyAll').onclick = () => copyText(
    [$('#tlPubTitle').value, $('#tlPubBody').value, $('#tlPubTopics').value].filter(x => x.trim()).join('\n\n'), '发布文案全部');
  // 封面候选：独立开关默认关；4张=不同段首帧×不同标题排版，点选下载；可无字、可不用
  let coverSel = -1;
  const coverSave = () => {
    const cfg = timelineCfg();
    cfg.cover = { on: $('#tlCoverOn').checked, autoTitle: $('#tlCoverAutoTitle').checked,
      title: $('#tlCoverTitle').value, size: $('#tlCoverSize').value };
    save();
  };
  ['#tlCoverOn', '#tlCoverAutoTitle', '#tlCoverTitle', '#tlCoverSize'].forEach(id => $(id).addEventListener('input', coverSave));
  $('#tlCoverAutoTitle').addEventListener('change', () => {
    if ($('#tlCoverAutoTitle').checked) {
      const pubC = timelineCfg().publish || {};
      $('#tlCoverTitle').value = pubC.coverText || pubC.title || '';
      coverSave();
    }
  });
  function drawCover(ctx, W, H, img, title, layout) {
    ctx.fillStyle = '#111'; ctx.fillRect(0, 0, W, H);
    if (img) {
      const sc = Math.max(W / img.naturalWidth, H / img.naturalHeight);
      const dw = img.naturalWidth * sc, dh = img.naturalHeight * sc;
      ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
    }
    if (!title.trim()) return;
    const font = (subStyleOf().fontCustom || subStyleOf().font || 'Microsoft YaHei');
    const wrap = (text, maxW, size) => {
      ctx.font = `bold ${size}px ${font}`;
      const lines = []; let line = '';
      for (const ch of text) {
        if (ctx.measureText(line + ch).width > maxW && line) { lines.push(line); line = ch; }
        else line += ch;
      }
      if (line) lines.push(line);
      return lines;
    };
    let size = Math.round(W * 0.11);
    let lines = wrap(title, W * 0.86, size);
    while (lines.length > 3 && size > 36) { size -= 8; lines = wrap(title, W * 0.86, size); }
    ctx.font = `bold ${size}px ${font}`;
    ctx.textAlign = layout === 2 ? 'left' : 'center';
    ctx.lineWidth = Math.max(6, size / 8); ctx.strokeStyle = '#000'; ctx.lineJoin = 'round';
    const lh = size * 1.25;
    let y;
    if (layout === 0) { // 顶部黄字
      const g = ctx.createLinearGradient(0, 0, 0, H * 0.42);
      g.addColorStop(0, 'rgba(0,0,0,.72)'); g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H * 0.42);
      ctx.fillStyle = '#ffd83d'; y = H * 0.08 + size;
    } else if (layout === 1) { // 底部白字
      const g = ctx.createLinearGradient(0, H * 0.58, 0, H);
      g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(0,0,0,.78)');
      ctx.fillStyle = g; ctx.fillRect(0, H * 0.58, W, H * 0.42);
      ctx.fillStyle = '#fff'; y = H - H * 0.07 - lh * (lines.length - 1);
    } else if (layout === 2) { // 左上竖排感大字左对齐
      ctx.fillStyle = 'rgba(0,0,0,.45)'; ctx.fillRect(0, 0, W * 0.72, lh * lines.length + H * 0.1);
      ctx.fillStyle = '#fff'; y = H * 0.07 + size;
    } else { // 中部横幅
      const bh = lh * lines.length + size * 0.7;
      ctx.fillStyle = 'rgba(0,0,0,.62)'; ctx.fillRect(0, H / 2 - bh / 2, W, bh);
      ctx.fillStyle = '#ffd83d'; y = H / 2 - lh * (lines.length - 1) / 2 + size * 0.35;
    }
    const x = layout === 2 ? W * 0.06 : W / 2;
    lines.forEach((ln, i) => { ctx.strokeText(ln, x, y + i * lh); ctx.fillText(ln, x, y + i * lh); });
    ctx.textAlign = 'left';
  }
  $('#tlCoverGen').onclick = async () => {
    if (!$('#tlCoverOn').checked) { toast('封面开关没开：先勾「要封面」，不想要就不用管它'); return; }
    const nodes = timelineNodes().filter(tlIncluded);
    const pool = nodes.length ? nodes : batchNodes();
    if (!pool.length) { toast('还没有段节点，先导入全套包'); return; }
    const [W, H] = $('#tlCoverSize').value.split('x').map(Number);
    const title = $('#tlCoverTitle').value;
    // 4张候选取不同段：首段/中段/高潮段(倒数第二)/末段，去重补齐
    const picks = [0, Math.floor(pool.length / 2), Math.max(0, pool.length - 2), pool.length - 1];
    const box = $('#tlCoverCands'); box.innerHTML = ''; coverSel = -1;
    $('#tlCoverDownload').disabled = true;
    const layoutNames = ['顶部黄字', '底部白字', '左上大字', '中部横幅'];
    for (let i = 0; i < 4; i++) {
      const n = pool[picks[i] % pool.length];
      const img = await firstFrameImage(n);
      const wrapEl = document.createElement('div');
      wrapEl.className = 'coverCand';
      const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
      drawCover(cv.getContext('2d'), W, H, img, title, i);
      wrapEl.appendChild(cv);
      const cap = document.createElement('div');
      cap.textContent = `候选${i + 1} · ${n.title}首帧 · ${layoutNames[i]}${img ? '' : '（无首帧图）'}`;
      wrapEl.appendChild(cap);
      wrapEl.onclick = () => {
        coverSel = i;
        box.querySelectorAll('.coverCand').forEach((el, j) => el.classList.toggle('sel', j === i));
        $('#tlCoverDownload').disabled = false;
      };
      box.appendChild(wrapEl);
    }
    toast('4张封面候选已出，点一张选中再下载；都不喜欢可不用封面');
  };
  $('#tlCoverDownload').onclick = async () => {
    const cvs = document.querySelectorAll('#tlCoverCands canvas');
    if (coverSel < 0 || !cvs[coverSel]) { toast('先点一张候选封面选中'); return; }
    const saved = await window.api.saveDataUrl({ dataUrl: cvs[coverSel].toDataURL('image/png'), projectId: proj.id, nodeId: 'cover', suffix: '-c' + (coverSel + 1) });
    const r = await window.api.saveAs({ rel: saved.rel, title: '封面候选' + (coverSel + 1), projectId: proj.id, projectName: proj.name });
    if (!r.canceled) toast('封面已下载到 ' + r.path);
  };
  $('#tlMixExport').onclick = () => tlExportFinal($('#tlMixExport'), '混音 MP4');
  $('#tlOneClick').onclick = () => tlExportFinal($('#tlOneClick'), '成品 MP4');
}

// ---- 画布交互 ----
function initCanvas() {
  const wrap = $('#canvasWrap');
  let spaceDown = false;
  addEventListener('keydown', (e) => { if (e.code === 'Space' && !isEditable(e.target)) spaceDown = true; });
  addEventListener('keyup', (e) => { if (e.code === 'Space') spaceDown = false; });
  wrap.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.node') || e.target.closest('#zoomCtl')) return;
    if (e.button === 1 || (e.button === 0 && spaceDown)) { // 中键/空格+拖 = 平移
      e.preventDefault();
      const pan = { sx: e.clientX, sy: e.clientY, ox: view.x, oy: view.y };
      const move = (ev) => { view.x = pan.ox + ev.clientX - pan.sx; view.y = pan.oy + ev.clientY - pan.sy; applyView(); };
      const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); save(); };
      addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
      return;
    }
    if (e.button !== 0) return;
    // 空白左键拖 = 框选；Shift 框选为加选。没拖动（点击空白）= 取消选中
    const sx = e.clientX, sy = e.clientY, additive = e.shiftKey;
    const base = additive ? new Set(selIds) : new Set();
    const box = document.createElement('div'); box.id = 'selBox'; wrap.appendChild(box);
    let moved = false;
    const move = (ev) => {
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) > 3) moved = true;
      if (!moved) return;
      const x1 = Math.min(sx, ev.clientX), y1 = Math.min(sy, ev.clientY);
      const x2 = Math.max(sx, ev.clientX), y2 = Math.max(sy, ev.clientY);
      const wr = wrap.getBoundingClientRect();
      Object.assign(box.style, { left: x1 - wr.left + 'px', top: y1 - wr.top + 'px', width: x2 - x1 + 'px', height: y2 - y1 + 'px' });
      selIds = new Set(base);
      document.querySelectorAll('.node').forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.left < x2 && r.right > x1 && r.top < y2 && r.bottom > y1) selIds.add(el.dataset.id);
      });
      selId = [...selIds].pop() || null;
      refreshSelClasses();
    };
    const up = () => {
      box.remove();
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
      if (!moved && !additive) select(null);
      else if (moved) toast(`已选中 ${selIds.size} 个节点，Ctrl+C 复制 / Ctrl+D 复制一份`);
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  });
  // 右键菜单：节点上复制/复制一份/删除；空白处粘贴到鼠标位置+新建
  wrap.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const nodeElHit = e.target.closest('.node');
    const pos = screenToWorld(e.clientX, e.clientY);
    if (nodeElHit) {
      const id = nodeElHit.dataset.id;
      if (!selIds.has(id)) select(id);
      const count = selIds.size;
      const hitNode = nodeById(id);
      showMenu(e.clientX, e.clientY, [
        ...(hitNode && hitNode.kind === 'video' && hitNode.rel && featOn('localSubtitle')
          ? [{ label: '本地去字幕（不连 AutoDL）', fn: () => openSubtitlePanel(hitNode) }] : []),
        { label: `复制${count > 1 ? `（${count} 个节点）` : ''}  Ctrl+C`, fn: copySelection },
        { label: '复制一份  Ctrl+D', fn: duplicateSelection },
        { label: `删除${count > 1 ? `（${count} 个）` : ''}`, fn: () => deleteNodes(new Set(selIds)) },
      ]);
    } else {
      showMenu(e.clientX, e.clientY, [
        { label: '粘贴到这里  Ctrl+V', fn: () => pasteClipboard(pos), disabled: !clipboard },
        ...Object.keys(KIND_LABEL).map(k => ({
          label: '新建' + KIND_LABEL[k] + '节点',
          fn: () => { const n = addNode(proj, k, pos.x, pos.y); select(n.id); save(); render(); },
        })),
      ]);
    }
  });
  wrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = wrap.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const k2 = Math.min(2.5, Math.max(0.15, view.k * (e.deltaY < 0 ? 1.1 : 0.9)));
    view.x = mx - (mx - view.x) * k2 / view.k;
    view.y = my - (my - view.y) * k2 / view.k;
    view.k = k2; applyView(); save();
  }, { passive: false });
  wrap.addEventListener('dblclick', (e) => {
    if (e.target.closest('.node')) return;
    const pos = screenToWorld(e.clientX, e.clientY);
    showMenu(e.clientX, e.clientY, Object.keys(KIND_LABEL).map(k => ({
      label: '新建' + KIND_LABEL[k] + '节点',
      fn: () => { const n = addNode(proj, k, pos.x, pos.y); select(n.id); save(); render(); },
    })));
  });
  // 画布 drop 只接受外部文件与主体库拖拽；节点内部拖拽（移动节点）一律忽略，绝不建新节点
  wrap.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes('text/plain')) e.preventDefault(); });
  wrap.addEventListener('drop', async (e) => {
    e.preventDefault();
    const pos = screenToWorld(e.clientX, e.clientY);
    const subjId = (e.dataTransfer.getData('text/plain') || '').replace(/^subject:/, '');
    if (subjId && subjects().some(x => x.id === subjId)) { placeSubject(subjId, pos); return; }
    if (!e.dataTransfer.files.length) return;
    if (isSoundPackDrop(e.dataTransfer.files)) { await tlImportSoundPack(e.dataTransfer.files); return; }
    await handleCanvasDrop([...e.dataTransfer.files], pos);
  });
  // 全局封死节点内原生拖拽源头（媒体/文本选中拖拽），移动只走 pointer
  wrap.addEventListener('dragstart', (e) => { if (e.target.closest('.node')) e.preventDefault(); });
  document.querySelectorAll('#toolbar button[data-add]').forEach(b => b.addEventListener('click', () => {
    const c = screenToWorld(innerWidth / 2, innerHeight / 2);
    const n = addNode(proj, b.dataset.add, c.x - 160 + Math.random() * 60, c.y - 80 + Math.random() * 60);
    select(n.id); save(); render();
  }));
  $('#zoomIn').onclick = () => { view.k = Math.min(2.5, view.k * 1.2); applyView(); save(); };
  $('#zoomOut').onclick = () => { view.k = Math.max(0.15, view.k / 1.2); applyView(); save(); };
  $('#zoomFit').onclick = () => {
    if (!proj.nodes.length) return;
    const xs = proj.nodes.map(n => n.x), ys = proj.nodes.map(n => n.y);
    view.k = Math.min(1, (innerWidth - 160) / (Math.max(...xs) - Math.min(...xs) + 380));
    view.x = 80 - Math.min(...xs) * view.k; view.y = 60 - Math.min(...ys) * view.k;
    applyView(); save();
  };
  addEventListener('keydown', (e) => {
    if (isEditable(e.target) || isEditable(document.activeElement)) return; // 输入框内走系统剪贴板，不劫持
    const mod = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
    if (mod && key === 'z' && e.shiftKey) { e.preventDefault(); doRedo(); }
    else if (mod && key === 'z') { e.preventDefault(); doUndo(); }
    else if (mod && key === 'y') { e.preventDefault(); doRedo(); }
    else if (mod && key === 'c' && selIds.size) { e.preventDefault(); copySelection(); }
    else if (mod && key === 'v') { e.preventDefault(); pasteClipboard(); }
    else if (mod && key === 'd' && selIds.size) { e.preventDefault(); duplicateSelection(); }
    else if (mod && key === 'a') { e.preventDefault(); selIds = new Set(proj.nodes.map(n => n.id)); selId = proj.nodes[proj.nodes.length - 1]?.id || null; refreshSelClasses(); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && selIds.size) deleteNodes(new Set(selIds));
  });
  addEventListener('resize', positionGenerator);
  // 面板自身高度变化（参考素材增减、预检行数、提示词框拉高）后重新贴位
  let lastGenSize = '';
  new ResizeObserver(() => {
    const gen = $('#generator');
    const size = gen.offsetWidth + 'x' + gen.offsetHeight;
    if (size !== lastGenSize) { lastGenSize = size; positionGenerator(); }
  }).observe($('#generator'));
}
function isEditable(el) {
  return !!el && (['TEXTAREA', 'INPUT', 'SELECT'].includes(el.tagName) || el.isContentEditable);
}
function showMenu(x, y, items) {
  const m = $('#menu');
  m.innerHTML = '';
  items.forEach(it => {
    const b = document.createElement('button');
    b.textContent = it.label;
    b.disabled = !!it.disabled;
    b.onclick = () => { m.classList.add('hidden'); it.fn(); };
    m.appendChild(b);
  });
  m.style.left = x + 'px'; m.style.top = y + 'px';
  m.classList.remove('hidden');
  setTimeout(() => addEventListener('pointerdown', function h(e) {
    if (!m.contains(e.target)) { m.classList.add('hidden'); removeEventListener('pointerdown', h); }
  }), 0);
}

// ---- AutoDL 机器状态（顶栏常驻开关）----
// 关机灰 / 开机中黄 / 运行中绿；运行时长与费用（¥1.88/小时）实时走。
// 开机/关机都要二次确认，绝不自动开机。
let machineState = { status: 'unknown', comfyReady: false, startedAt: 0, elapsedSec: 0, costYuan: 0, rate: 1.88 };
let machineBusy = false, machinePollTimer = null;
function fmtElapsed(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return h ? `${h}小时${m}分` : m ? `${m}分${String(s).padStart(2, '0')}秒` : `${s}秒`;
}
function machineElapsedSec() {
  if (machineState.status === 'running' && machineState.startedAt)
    return Math.max(0, Math.floor((Date.now() - machineState.startedAt) / 1000));
  return machineState.elapsedSec || 0;
}
function machineLabel() {
  const st = machineState.status;
  if (st === 'no-token') return '未填 Token（设置里填）';
  if (st === 'running') {
    const el = machineElapsedSec();
    return `运行中${machineState.comfyReady ? '' : '（ComfyUI 启动中）'} · 已运行 ${fmtElapsed(el)} · 约 ¥${(el / 3600 * machineState.rate).toFixed(2)}`;
  }
  if (st === 'starting') return '开机中…';
  if (st === 'stopping') return '关机中…';
  if (st === 'stopped' || st === 'shutdown') return '已关机';
  return '状态 ' + st;
}
function renderMachine() {
  const st = machineState.status;
  const dot = $('#machineDot');
  dot.className = 'mdot ' + (st === 'running' ? (machineState.comfyReady ? 'green' : 'yellow')
    : ['starting', 'stopping'].includes(st) ? 'yellow'
    : st === 'no-token' ? 'red' : 'gray');
  $('#machineText').textContent = '机器：' + machineLabel();
  const btn = $('#machinePowerBtn');
  const running = st === 'running';
  btn.textContent = machineBusy ? '处理中…' : running ? '关机' : st === 'starting' ? '开机中' : st === 'stopping' ? '关机中' : '开机';
  btn.className = running ? 'off' : 'on';
  btn.disabled = machineBusy || ['starting', 'stopping'].includes(st);
  const n = nodeById(selId);
  if (n && n.kind === 'video' && n.model === 'autodl' && !$('#genMachine').classList.contains('hidden')) {
    // 只更新机器行文字，不整绘生成器（每秒 tick 不能打扰打字）
    $('#genMachineText').textContent = '机器：' + machineLabel();
    const gp = $('#genMachinePower');
    gp.textContent = running ? '关机' : '开机';
    gp.disabled = machineBusy || ['starting', 'stopping'].includes(st);
  }
}
async function refreshMachine() {
  const prev = machineState.status + '/' + machineState.comfyReady;
  try { machineState = await window.api.autodlStatus(); }
  catch (e) { machineState = { ...machineState, status: 'error' }; $('#machineText').textContent = '机器：查状态失败'; }
  renderMachine();
  if (prev !== machineState.status + '/' + machineState.comfyReady) renderGenerator(); // 状态变化时刷新生成按钮可用性
  // 开机/关机过渡期加密轮询，就绪/停稳后恢复慢轮询
  clearTimeout(machinePollTimer);
  const fast = ['starting', 'stopping'].includes(machineState.status) || (machineState.status === 'running' && !machineState.comfyReady);
  machinePollTimer = setTimeout(refreshMachine, fast ? 5000 : 30000);
  return machineState;
}
async function toggleMachinePower() {
  if (machineBusy) return;
  if (!settings.autodlTokenSet) { toast('先在设置里填 AutoDL Token（控制台 → 账号 → 设置 → 开发者Token）', 8000); $('#settingsBtn').click(); return; }
  const running = machineState.status === 'running';
  if (!running) {
    if (!(await askConfirm('开机 AutoDL 机器？开机后按 ¥1.88/小时计费，直到你点关机。北京B区没库存时会开机失败、不扣费。'))) return;
    machineBusy = true; renderMachine();
    try {
      const r = await window.api.autodlPowerOn();
      machineState = r; toast(r.message || '已开机', 9000);
    } catch (e) { toast('开机失败：' + (e.message || e), 10000); }
    finally { machineBusy = false; refreshMachine(); }
  } else {
    const el = machineElapsedSec();
    if (!(await askConfirm(`关机？本次已运行 ${fmtElapsed(el)}，约 ¥${(el / 3600 * machineState.rate).toFixed(2)}。关机后停止计费，正在生成的任务会被中断。`))) return;
    machineBusy = true; renderMachine();
    try {
      let r = await window.api.autodlPowerOff({});
      if (r.needsConfirm) {
        const ok = await askConfirm(`队列里还有 ${r.running} 发在跑、${r.pending} 发排队，关机会把它们全冲掉。确定还要关机？`);
        if (!ok) { toast('已取消关机，机器继续运行计费中'); return; }
        r = await window.api.autodlPowerOff({ force: true });
      }
      machineState = r; toast(r.message || '已关机', 9000);
    } catch (e) { toast('关机失败：' + (e.message || e), 10000); }
    finally { machineBusy = false; refreshMachine(); }
  }
}
function initMachine() {
  $('#machinePowerBtn').onclick = toggleMachinePower;
  $('#genMachinePower').onclick = toggleMachinePower;
  setInterval(() => { if (machineState.status === 'running') renderMachine(); }, 1000); // 时长/费用每秒走
  refreshMachine();
}


// ---- 九宫格分镜总览 ----
// 各段首帧（上游图1）拼 3x3 带段号；无首帧用成片第一帧，再没有占位标注。
// 超过 9 段分页。导出 PNG 走下载编号（故事名-九宫格分镜-001）。
let gridPageIdx = 0, gridPages = 1;
function segCodeOf(n) { const m = /G\d+/i.exec(n.title || ''); return m ? m[0].toUpperCase() : n.title; }
async function firstFrameImage(n) {
  const refs = refsOf(n).filter(r => r.kind === 'image' && r.rel);
  const load = (url) => new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = url; });
  if (refs.length) { const img = await load(await assetUrl(refs[0].rel)); if (img) return img; }
  if (n.rel) { // 无首帧图：截成片第一帧
    const v = document.createElement('video');
    v.muted = true; v.preload = 'auto'; v.src = await assetUrl(n.rel);
    const ok = await new Promise((res) => { v.onloadeddata = () => res(true); v.onerror = () => res(false); setTimeout(() => res(false), 4000); });
    if (ok && v.videoWidth) {
      const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      return load(c.toDataURL('image/png'));
    }
  }
  return null;
}
async function renderGrid() {
  const nodes = batchNodes();
  gridPages = Math.max(1, Math.ceil(nodes.length / 9));
  gridPageIdx = Math.min(gridPageIdx, gridPages - 1);
  $('#gridPage').textContent = `第 ${gridPageIdx + 1}/${gridPages} 页 · 共 ${nodes.length} 段`;
  const cv = $('#gridCanvas'), ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height, pad = 24, headH = 64, gap = 14;
  const cw = (W - pad * 2 - gap * 2) / 3, ch = (H - headH - pad - gap * 2) / 3;
  ctx.fillStyle = '#141414'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#f2f2f2'; ctx.font = 'bold 34px sans-serif';
  ctx.fillText(`${proj.name} · 九宫格分镜${gridPages > 1 ? `（${gridPageIdx + 1}/${gridPages}）` : ''}`, pad, 44);
  const page = nodes.slice(gridPageIdx * 9, gridPageIdx * 9 + 9);
  for (let i = 0; i < 9; i++) {
    const x = pad + (i % 3) * (cw + gap), y = headH + Math.floor(i / 3) * (ch + gap);
    const n = page[i];
    ctx.fillStyle = '#222'; ctx.fillRect(x, y, cw, ch);
    if (!n) continue;
    const img = await firstFrameImage(n);
    if (img) { // cover 裁切填满格子
      const s = Math.max(cw / img.naturalWidth, ch / img.naturalHeight);
      const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, cw, ch); ctx.clip();
      ctx.drawImage(img, x + (cw - dw) / 2, y + (ch - dh) / 2, dw, dh); ctx.restore();
    } else {
      ctx.fillStyle = '#3a3a3a'; ctx.fillRect(x, y, cw, ch);
      ctx.fillStyle = '#999'; ctx.font = '28px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('无首帧（未导入/未生成）', x + cw / 2, y + ch / 2); ctx.textAlign = 'left';
    }
    ctx.fillStyle = 'rgba(0,0,0,.72)'; ctx.fillRect(x, y + ch - 46, cw, 46);
    ctx.fillStyle = '#fff'; ctx.font = 'bold 26px sans-serif';
    ctx.fillText(`${segCodeOf(n)} · ${n.seconds || ''}秒${n.rel ? ' · 已生成' : ''}`, x + 14, y + ch - 14);
  }
}
function initGrid() {
  $('#gridBtn').onclick = async () => {
    if (!batchNodes().length) { toast('画布上还没有视频段节点，先导入全套包或建段'); return; }
    gridPageIdx = 0;
    $('#gridPanel').classList.remove('hidden');
    await renderGrid();
  };
  $('#gridClose').onclick = () => $('#gridPanel').classList.add('hidden');
  $('#gridPanel').addEventListener('pointerdown', (e) => { if (e.target.id === 'gridPanel') $('#gridPanel').classList.add('hidden'); });
  $('#gridPrev').onclick = async () => { if (gridPageIdx > 0) { gridPageIdx--; await renderGrid(); } };
  $('#gridNext').onclick = async () => { if (gridPageIdx < gridPages - 1) { gridPageIdx++; await renderGrid(); } };
  $('#gridExport').onclick = async () => {
    const dataUrl = $('#gridCanvas').toDataURL('image/png');
    const saved = await window.api.saveDataUrl({ dataUrl, projectId: proj.id, nodeId: 'grid', suffix: '-p' + (gridPageIdx + 1) });
    const r = await window.api.saveAs({ rel: saved.rel, title: '九宫格分镜', projectId: proj.id, projectName: proj.name });
    if (!r.canceled) toast('九宫格已导出到 ' + r.path);
  };
}

// ---- 顶栏/设置 ----
function initChrome() {
  $('#undoBtn').onclick = doUndo;
  $('#redoBtn').onclick = doRedo;
  renderUndoButtons();
  $('#projectSel').addEventListener('change', (e) => {
    proj = data.projects.find(p => p.id === e.target.value);
    data.activeId = proj.id; selId = null; selIds = new Set(); save(); render();
  });
  $('#newProject').onclick = async () => {
    const name = await askText('新画布名称', '新故事');
    if (!name) return;
    proj = newProject(name); data.projects.push(proj); data.activeId = proj.id; selId = null; selIds = new Set(); save(); render();
  };
  $('#renameProject').onclick = async () => {
    const name = await askText('画布名称', proj.name);
    if (name) { proj.name = name; save(); render(); }
  };
  $('#delProject').onclick = async () => {
    if (data.projects.length <= 1) { toast('至少留一块画布'); return; }
    if (!(await askConfirm(`删除画布「${proj.name}」？节点和连线一起删，素材文件保留在数据目录。`))) return;
    data.projects = data.projects.filter(p => p.id !== proj.id);
    proj = data.projects[0]; data.activeId = proj.id; selId = null; selIds = new Set(); save(); render();
  };
  $('#settingsBtn').onclick = async () => { $('#zzaiKey').value = ''; $('#autodlToken').value = '';
    $('#autodlInstance').value = settings.instanceId || 'pro-79019c264c72';
    $('#autodlManualUrl').value = settings.manualComfyUrl || '';
    $('#autodlResult').textContent = '';
    $('#idleEnabled').checked = idleCfg().enabled;
    $('#idleMinutes').value = idleCfg().minutes;
    document.querySelectorAll('.featSwitch').forEach(sw => { sw.checked = featOn(sw.dataset.feat); });
    $('#settings').classList.remove('hidden');
    renderDlCounters(); };
  // 下载编号按故事（画布）独立：设置里逐个故事显示下一次编号、可单独重置
  async function renderDlCounters() {
    const box = $('#dlCounterList'); box.innerHTML = '';
    try {
      const c = await window.api.downloadCounter({ projects: data.projects.map(p => ({ id: p.id, name: p.name })), activeId: proj.id });
      for (const it of c.list) {
        const row = document.createElement('div'); row.className = 'row';
        const label = document.createElement('span');
        label.textContent = `「${it.name}」下一次编号：${String(it.next).padStart(3, '0')}${it.id === proj.id ? '（当前故事）' : ''}`;
        const btn = document.createElement('button'); btn.textContent = '重置';
        btn.onclick = async () => {
          if (!(await askConfirm(`把故事「${it.name}」的下载编号重置为 001？之后下载可能与旧文件同名（同名时会自动顺延，不覆盖）。`))) return;
          await window.api.resetDownloadCounter({ projectId: it.id });
          toast(`「${it.name}」编号已重置为 001`); renderDlCounters();
        };
        row.append(label, btn); box.appendChild(row);
      }
    } catch { box.textContent = '编号读取失败'; }
  }
  $('#settingsCancel').onclick = () => $('#settings').classList.add('hidden');
  $('#settingsSave').onclick = async () => {
    settings = await window.api.saveSettings({ zzaiKey: $('#zzaiKey').value || undefined, autodlToken: $('#autodlToken').value || undefined,
      instanceId: $('#autodlInstance').value, manualComfyUrl: $('#autodlManualUrl').value });
    prefs().idleShutdownEnabled = $('#idleEnabled').checked;
    prefs().idleMinutes = Math.min(120, Math.max(1, +$('#idleMinutes').value || 10));
    document.querySelectorAll('.featSwitch').forEach(sw => { prefs()['feat_' + sw.dataset.feat] = sw.checked; });
    save(); applyFeatVisibility(); renderSkillCards(); render();
    $('#settings').classList.add('hidden');
    toast('设置已保存');
    renderGenerator(); refreshBalance(); refreshMachine();
  };
  $('#testBalance').onclick = async () => {
    $('#balanceResult').textContent = '查询中…';
    try {
      // 先把输入框里的 Key 存上再测
      if ($('#zzaiKey').value) settings = await window.api.saveSettings({ zzaiKey: $('#zzaiKey').value });
      const b = await window.api.balance();
      $('#balanceResult').textContent = `余额 ${b.amount} ${b.currency}${b.username ? '（' + b.username + '）' : ''}`;
      $('#balanceLabel').textContent = `真真余额 ${b.amount} ${b.currency}`;
    } catch (e) { $('#balanceResult').textContent = e.message; }
  };
  $('#testAutodl').onclick = async () => {
    $('#autodlResult').textContent = '查询中…';
    try {
      if ($('#autodlToken').value || $('#autodlInstance').value)
        settings = await window.api.saveSettings({ autodlToken: $('#autodlToken').value || undefined,
          instanceId: $('#autodlInstance').value, manualComfyUrl: $('#autodlManualUrl').value });
      const r = await window.api.autodlTest();
      machineState = r; renderMachine();
      $('#autodlResult').textContent = r.message;
    } catch (e) { $('#autodlResult').textContent = e.message; }
  };
  $('#genPrompt').addEventListener('input', (e) => { const n = nodeById(selId); if (n) { n.prompt = e.target.value; save(); renderGenerator(); } });
$('#antiSubBtn')?.addEventListener('click', () => {
  const n = nodeById(selId); if (!n) return;
  const sentence = 'No subtitles, captions or any text appear anywhere in the image.';
  if (/no subtitles/i.test(n.prompt || '')) { toast('已有防字幕句，不重复加（重复反而易被烧成乱码）'); return; }
  const p = String(n.prompt || '');
  // 插到 detailed_description 段末（overall_soundscape 之前），没有则加到末尾；只加一遍
  n.prompt = /overall_soundscape/i.test(p) ? p.replace(/\noverall_soundscape/i, ' ' + sentence + '\noverall_soundscape') : (p.trimEnd() + ' ' + sentence);
  save(); renderGenerator(); toast('防字幕句已加一遍');
});
  $('#genRatio').addEventListener('change', (e) => { const n = nodeById(selId); if (n) { n.ratio = e.target.value; save(); } });
  $('#genModel').addEventListener('change', (e) => { const n = nodeById(selId); if (n) { n.model = e.target.value; save(); renderGenerator(); } });
  $('#genUpscale').addEventListener('change', (e) => { const n = nodeById(selId); if (n) { n.upscale = e.target.value; save(); renderGenerator(); } });
  $('#genMachineWf').addEventListener('change', (e) => { const n = nodeById(selId); if (n) { n.machineWorkflow = e.target.value; save(); renderGenerator(); } });
  $('#genRes').addEventListener('change', (e) => { const n = nodeById(selId); if (n) { n.resolution = e.target.value; save(); renderGenerator(); } });
  $('#genSeconds').addEventListener('change', (e) => { const n = nodeById(selId); if (n) { n.seconds = +e.target.value; save(); renderGenerator(); } });
  $('#genBtn').onclick = doGenerate;
  $('#genImgBtn').onclick = doImageGenerate;
  $('#genAudioBtn').onclick = doFishGenerate;
  $('#genAudioHistory').onclick = () => { if (selId) openHistory(selId); };
  $('#genAudioAsRef').onclick = () => { const n = nodeById(selId); if (n) audioAsRef(n); };
  $('#genImgHistory').onclick = () => { if (selId) openHistory(selId); };
  $('#genImgMode').addEventListener('change', (e) => { const n = nodeById(selId); if (n) { n.imgMode = e.target.value; save(); renderGenerator(); } });
  $('#genImgRatio').addEventListener('change', (e) => { const n = nodeById(selId); if (n) { n.ratio = e.target.value; save(); } });
  $('#genImgSize').addEventListener('change', (e) => { const n = nodeById(selId); if (n) { n.imgSize = e.target.value; save(); } });
  const rqBtn = $('#genRequery'); if (rqBtn) rqBtn.onclick = doRequery;
  $('#genHistory').onclick = () => { if (selId) openHistory(selId); };
  $('#histClose').onclick = closeHistory;
  $('#historyPanel').addEventListener('pointerdown', (e) => { if (e.target.id === 'historyPanel') closeHistory(); });
}
async function refreshBalance() {
  if (!settings.zzaiKeySet) return;
  try {
    const b = await window.api.balance();
    $('#balanceLabel').textContent = `真真余额 ${b.amount} ${b.currency}`;
  } catch {}
}

// ---- 剧本流水线：剧本→分集→角色→场景→分镜（v1.17.0）----
// 节点复用 text kind + pipe 标记（script/episode/character/scene/storyboard），
// 不改旧数据结构；分镜一键转现有 video 生成节点+占位，复用占位填入/批量队列。
const PIPE_LABEL = { script: '剧本', episode: '分集', character: '角色', scene: '场景', storyboard: '分镜' };
function parseScriptPipeline(text) {
  text = String(text || '');
  if (!text.trim()) throw new Error('剧本是空的：粘贴剧本或全套包 md 再解析');
  const pack = parsePack(text);
  const titleM = /^#\s*(.+)$/m.exec(text);
  const title = titleM ? titleM[1].replace(/全套包.*$/, '').trim() : '未命名剧本';
  // 分集：按「第X集」标题切；没有就整本一集
  const epHeads = [...text.matchAll(/^#{1,3}\s*(第[一二三四五六七八九十百\d]+集[^\n]*)$/gm)];
  const epSlices = epHeads.length
    ? epHeads.map((h, i) => ({ name: h[1].trim(), slice: text.slice(h.index, i + 1 < epHeads.length ? epHeads[i + 1].index : text.length) }))
    : [{ name: title, slice: text }];
  // 角色：声音锚点卡行 + 外观锚点行 + 合板名单 + 段标题说话人
  const chars = new Map();
  const addChar = (name, note) => {
    name = String(name || '').replace(/[（(].*$/, '').trim();
    if (!name || name.length > 12 || /锚点|合板|场景|人物|参考|片外/.test(name)) return;
    if (!chars.has(name)) chars.set(name, { name, notes: [] });
    if (note && !chars.get(name).notes.includes(note)) chars.get(name).notes.push(note);
  };
  const voiceSec = /人物声音锚点卡[\s\S]*?(?=\n#{2,3}\s|\n#\s|$)/.exec(text);
  if (voiceSec) for (const m of voiceSec[0].matchAll(/^-\s*([^：:\n]{1,14})[：:]\s*(.+)$/gm))
    m[1].split('/').forEach(n => addChar(n, '声音：' + m[2].trim()));
  const lookSec = /外观锚点[\s\S]*?(?=\n#{2,3}\s|\n#\s|$)/.exec(text);
  if (lookSec) {
    for (const m of lookSec[0].matchAll(/^-\s*([^：:\n]{1,14})[：:]\s*(.+)$/gm)) {
      if (/合板/.test(m[1])) {
        const names = /左→右[：:]\s*([^\n；;]+)/.exec(m[0]);
        if (names) names[1].split(/[／/、]/).forEach(n => addChar(n, '定版板：' + m[2].trim()));
      } else if (!/场景/.test(m[1])) addChar(m[1], '外观：' + m[2].trim());
    }
  }
  for (const m of text.matchAll(/([^\s，,；;。]+?)说话人\s*\d/g)) addChar(m[1].replace(/^.*[；;]/, ''));
  // 场景：主场景一/二…；没有就按段标题地点归组
  const scenes = [];
  for (const m of text.matchAll(/主场景[一二三四五六七八九十\d]+\s*([^\s（(—\-，,；;+]+)\s*(?:[（(]([^）)]*)[）)])?\s*(?:——|—|-)?\s*([^；;。\n]*)/g)) {
    if (!scenes.some(s => s.name === m[1]))
      scenes.push({ name: m[1], master: (m[2] || '').trim(), note: (m[3] || '').trim() });
  }
  // 分镜：提示词段（parsePack）+ 脚本段标题（台词/地点）合并
  const scriptHeads = [...text.matchAll(/^#{2,3}\s*(G\d+)\b\s*([^\n]*)$/gm)];
  const scriptInfo = {};
  scriptHeads.forEach((h, i) => {
    const slice = text.slice(h.index, i + 1 < scriptHeads.length ? scriptHeads[i + 1].index : text.length);
    if (scriptInfo[h[1]]) return;
    const lines = [...slice.matchAll(/台词[^：:\n]*[：:]\s*「([^」]+)」/g)].map(x => x[1]);
    scriptInfo[h[1]] = { head: h[2].trim(), lines, slice: slice.split(/\n##\s/)[0].slice(0, 2500) };
  });
  const codes = [...new Set([...pack.segs.map(s => s.code), ...Object.keys(scriptInfo)])]
    .sort((a, b) => +a.slice(1) - +b.slice(1));
  if (!codes.length) throw new Error('没解析到分镜段：需要 ### G01（14秒）… 段标题（脚本或全套包提示词单）');
  const shots = codes.map(code => {
    const seg = pack.segs.find(s => s.code === code) || {};
    const info = scriptInfo[code] || { head: '', lines: [], slice: '' };
    const secM = /(\d+)\s*秒/.exec(info.head);
    const hay = info.head + '\n' + info.slice;
    const num = +code.slice(1);
    const scene = scenes.find(s => { const r = /F(\d+)\s*[–—-]\s*F(\d+)/.exec(s.master || '');
        return r && num >= +r[1] && num <= +r[2]; }) ||
      scenes.find(s => hay.includes(s.name)) ||
      scenes.find(s => [...s.name].filter(c => hay.includes(c)).length >= Math.min(3, s.name.length)) || null;
    return {
      code, head: info.head, seconds: seg.seconds || (secM ? +secM[1] : 12),
      lines: info.lines.length ? info.lines : (seg.subtitles || []),
      prompt: seg.prompt || '', images: seg.images || [], audios: seg.audios || [], bindings: seg.bindings || [],
      subtitles: seg.subtitles || info.lines, yellow: (pack.yellowCards || {})[code] || '',
      chars: [...chars.keys()].filter(n => hay.includes(n) ||
        (seg.audios || []).some(a => a.name.includes(n))),
      scene: scene ? scene.name : '',
    };
  });
  if (!scenes.length) {
    for (const sh of shots) {
      const loc = /(室[内外][^\s，,]*|[^（(\s]{2,8}(?:医院|诊室|客厅|院子|街道|教室|办公室|厨房|卧室))/.exec(sh.head);
      sh.scene = loc ? loc[1] : '主场景';
      if (!scenes.some(s => s.name === sh.scene)) scenes.push({ name: sh.scene, master: '', note: '' });
    }
  }
  // 分集归属：段码出现在该集切片里（多集时）；单集全归它
  const episodes = epSlices.map(ep => ({
    name: ep.name,
    shots: epSlices.length === 1 ? shots : shots.filter(sh => ep.slice.includes(sh.code)),
  })).filter(ep => ep.shots.length);
  if (!episodes.length) episodes.push({ name: title, shots });
  return { title, ratio: pack.ratio, episodes, characters: [...chars.values()], scenes, shots };
}
function pipeNode(pipe, x, y, title, body, pipeData) {
  const n = addNode(proj, 'text', x, y, title);
  n.pipe = pipe; n.body = body || ''; n.pipeData = pipeData || {};
  return n;
}
function linkNodes(from, to) {
  if (!proj.edges.some(e => e.from === from.id && e.to === to.id))
    proj.edges.push({ id: uid(), from: from.id, to: to.id });
}
async function buildScriptPipeline(text) {
  let parsed;
  try { parsed = parseScriptPipeline(text); }
  catch (e) { toast('剧本解析失败：' + (e.message || e), 10000); return null; }
  const baseY = proj.nodes.length ? Math.max(...proj.nodes.map(n => n.y)) + 520 : 80;
  const script = pipeNode('script', 80, baseY, '📜 ' + parsed.title,
    `${parsed.episodes.length} 集 · ${parsed.characters.length} 角色 · ${parsed.scenes.length} 场景 · ${parsed.shots.length} 分镜\n定稿剧本：原文 ${text.length} 字\n台词表：共 ${parsed.shots.reduce((a, sh) => a + sh.lines.length, 0)} 句（在各分镜节点）\n每集钩子：待编剧补齐（写进本节点即消红）`);
  const charNodes = new Map(), sceneNodes = new Map();
  parsed.characters.forEach((c, i) => {
    const subj = subjects().find(s => s.name === c.name);
    const n = pipeNode('character', 840, baseY + i * 300, '👤 ' + c.name,
      (c.notes.join('\n') || '（锚点待补）') + `\n定版板：${subj ? '主体库已有「' + subj.name + '」' : '缺板占位，点下方绑主体/建占位'}`,
      { name: c.name, subjectId: subj ? subj.id : '' });
    charNodes.set(c.name, n); linkNodes(script, n);
  });
  const sceneY = baseY + Math.max(1, parsed.characters.length) * 300 + 80;
  parsed.scenes.forEach((s, i) => {
    const n = pipeNode('scene', 840, sceneY + i * 300, '🏠 ' + s.name,
      (s.note || '（空间模型备注待补：平面+四面展开，母版派生首帧）') +
      `\n母版：${s.master || '缺母版占位，点下方建占位挂图'}`,
      { name: s.name, master: s.master });
    sceneNodes.set(s.name, n); linkNodes(script, n);
  });
  let shotY = baseY, shotIdx = 0;
  for (const ep of parsed.episodes) {
    const epNode = pipeNode('episode', 460, shotY, '🎬 ' + ep.name,
      ep.shots.map(s => `${s.code} ${s.seconds}秒`).join(' · '));
    linkNodes(script, epNode);
    for (const sh of ep.shots) {
      const body = [
        sh.head, `${sh.seconds}秒` + (sh.scene ? ' · ' + sh.scene : ''),
        sh.lines.length ? '台词：' + sh.lines.map(l => '「' + l + '」').join(' ') : '',
        sh.images.length ? '挂图：' + sh.images.map(im => `图${im.slot}=${im.token}`).join('，') : '挂图：待定',
        sh.audios.length ? '挂声：' + sh.audios.map(a => a.name).join('，') : '',
        sh.prompt ? '提示词已带入，转生成节点后可直接跑' : '无提示词（纯剧本），转生成节点后补写',
      ].filter(Boolean).join('\n');
      const sp = segPos(shotIdx, 1220, baseY, 460); // 分镜同样每列12个横向分列
      const n = pipeNode('storyboard', sp.x, baseY + sp.row * 340, `🎞 ${sh.code} 分镜`, body,
        { ...sh, ratio: parsed.ratio });
      linkNodes(epNode, n);
      sh.chars.forEach(cn => { if (charNodes.has(cn)) linkNodes(charNodes.get(cn), n); });
      if (sh.scene && sceneNodes.has(sh.scene)) linkNodes(sceneNodes.get(sh.scene), n);
      shotIdx++; shotY += 340;
    }
    shotY += 80;
  }
  save(); await render(); renderSkillCards();
  toast(`流水线建好：${parsed.episodes.length} 集 / ${parsed.characters.length} 角色 / ${parsed.scenes.length} 场景 / ${parsed.shots.length} 分镜。分镜点「转生成节点」进批量队列`, 12000);
  return parsed;
}
// 分镜 → 现有视频生成节点（挂图挂声占位同全套包导入，拖素材自动填）
async function storyboardToVideo(n) {
  const d = n.pipeData || {};
  if (d.videoId && nodeById(d.videoId)) { select(d.videoId); toast(d.code + ' 已转过生成节点，已选中'); return nodeById(d.videoId); }
  const refs = [];
  let rx = n.x + 400;
  for (const im of d.images || []) {
    let r = proj.nodes.find(x => x.kind === 'image' && x.importKey === im.token);
    if (!r) { r = addNode(proj, 'image', rx, n.y, im.token); r.importKey = im.token; }
    if (!refs.includes(r)) refs.push(r); rx += 360;
  }
  for (const au of d.audios || []) {
    let r = proj.nodes.find(x => x.kind === 'audio' && x.importKey === au.name);
    if (!r) {
      r = addNode(proj, 'audio', rx, n.y, au.name + (au.variant === 'orig' ? '（原版）' : '') + ' 参考声');
      r.importKey = au.name; r.importAliases = aliasesInText(au.name);
    }
    if (!refs.includes(r)) refs.push(r); rx += 360;
  }
  const v = addNode(proj, 'video', Math.max(rx, n.x + 760), n.y, d.code || n.title);
  v.prompt = d.prompt || ''; v.seconds = Math.min(15, Math.max(5, d.seconds || 12));
  v.ratio = d.ratio || '16:9'; v.subtitles = d.subtitles || []; v.yellowCard = d.yellow || '';
  v.bindings = d.bindings || [];
  for (const r of refs) { linkNodes(r, v); if (!v.refOrder.includes(r.id)) v.refOrder.push(r.id); }
  linkNodes(n, v);
  d.videoId = v.id; n.pipeData = d;
  save(); await render(); select(v.id);
  toast(`${d.code} 已转生成节点（${refs.length} 个挂图挂声占位），拖图包素材自动填，可进批量生成`);
  return v;
}
async function bindCharacterSubject(n) {
  const name = (n.pipeData || {}).name || n.title.replace(/^👤\s*/, '');
  const subj = subjects().find(s => s.name === name);
  if (subj) { placeSubject(subj.id, { x: n.x + 400, y: n.y }); return; }
  let r = proj.nodes.find(x => x.kind === 'image' && x.importKey === name);
  if (!r) { r = addNode(proj, 'image', n.x + 400, n.y, name + ' 定版板'); r.importKey = name; }
  linkNodes(n, r); save(); await render();
  toast(`主体库没有「${name}」，已建定版板占位：把定版板拖进画布自动填，或去主体库新建`, 9000);
}
async function sceneMasterPlaceholder(n) {
  const name = (n.pipeData || {}).name || n.title.replace(/^🏠\s*/, '');
  const key = ((n.pipeData || {}).master || name + '母版').split(/[+＋]/)[0].trim();
  let r = proj.nodes.find(x => x.kind === 'image' && x.importKey === key);
  if (!r) { r = addNode(proj, 'image', n.x + 400, n.y, key); r.importKey = key; }
  linkNodes(n, r); save(); await render();
  toast(`场景「${name}」母版占位已建（${key}），把母版图拖进画布自动填`);
}
function applyScriptEntryVisibility() {
  const btn = $('#scriptBtn');
  if (btn) btn.style.display = prefs().scriptPipeline === false ? 'none' : '';
  const sw = $('#scriptSwitch');
  if (sw) sw.checked = prefs().scriptPipeline !== false;
}
function initScriptPipeline() {
  applyScriptEntryVisibility();
  $('#scriptBtn').onclick = () => $('#scriptPanel').classList.remove('hidden');
  $('#scriptClose').onclick = () => $('#scriptPanel').classList.add('hidden');
  $('#scriptPanel').addEventListener('pointerdown', (e) => { if (e.target.id === 'scriptPanel') $('#scriptPanel').classList.add('hidden'); });
  $('#scriptSwitch').addEventListener('change', (e) => {
    prefs().scriptPipeline = e.target.checked; save(); applyScriptEntryVisibility();
    toast(e.target.checked ? '剧本入口已显示' : '剧本入口已隐藏（已建流水线节点不受影响）');
  });
  $('#scriptFile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    try { $('#scriptText').value = await f.text(); toast(`已读入「${f.name}」，点解析建流水线`); }
    catch (err) { toast('读文件失败：' + (err.message || err), 9000); }
  });
  $('#scriptPanel').addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
  $('#scriptPanel').addEventListener('drop', async (e) => {
    e.preventDefault();
    const f = [...e.dataTransfer.files].find(x => /\.md$|\.markdown$|\.txt$/i.test(x.name));
    if (!f) { toast('拖进来的是剧本 md/txt 才行', 8000); return; }
    try { $('#scriptText').value = await f.text(); toast(`已读入「${f.name}」，点解析建流水线`); }
    catch (err) { toast('读文件失败：' + (err.message || err), 9000); }
  });
  $('#scriptBuild').onclick = async () => {
    const r = await buildScriptPipeline($('#scriptText').value);
    if (r) $('#scriptPanel').classList.add('hidden');
  };
}


// ---- AI技能包：八工种分工重构（v1.18.0）----
// 按影视剧组标准分工 + 本地生产规则（story-task-rules.md / narration-craft.md / AGENTS.md）落地，
// 不接外部平台、不需API Key；可导出/导入md更新。
// 每卡写清四件事：①只负责什么（边界）②不负责什么（越界归谁）③上游接什么交接物 ④下游交什么交接物。
// 流水线阶段把关：剧本编剧→分集/分镜导演→角色/场景美术→生成前灯光+武指→场记全程→收音→后期。
// 节点把关条显示负责技能与交接物清单；缺交接物标红并提示退回对应工种补齐（点交接物可手动标记已补）。
const SKILL_PACK = [
  { id: 'writer', name: '编剧', icon: '✍️', stage: '剧本阶段把关',
    only: '故事结构 / 分集钩子 / 台词 / 情绪链',
    not: '机位画面归导演；服装道具场景归美术指导；光线归灯光；声音挂载归收音；字幕配乐归后期特效',
    upstream: '选题与源案核实事实（SEV点选后接）',
    downstream: '交导演：定稿剧本 + 每集钩子 + 台词表',
    duty: '开场3-5秒砸最狠事实（处境不是反转），情绪链愤怒/震惊先行再治愈；对白完整有情绪（称呼+情绪转折+真人标记：重复/抢话/句尾词/吸气抽噎），不干巴巴短句，时长装不下就拉长段不砍情绪；口音写死具体地方+标志词。【秋拾思路借鉴·填空指南】开工先填：一句话创意/源案事实｜POV是谁｜主角想要什么｜阻碍/代价｜最狠事实（前3–5秒）｜锚物件符号链｜金句｜结尾落点｜目标时长与平台；真人改编另填已核实事实与禁编项，缺项先列缺项不许猜。【提问模板】按填空输出完整剧本+逐段台词表（说话人/行动/情绪转折/口音标志词）+每段钩子与情绪曲线点+信息增量表（30秒无新信息/情绪拐点判塌陷）。',
    check: ['填空指南九项齐（缺项列明不猜）', '前5秒划走测试过', '每集钩子写死', '金句不砍、事实数字不动', '煽情点搭真细节不编造'] },
  { id: 'director', name: '导演', icon: '🎬', stage: '分集/分镜阶段把关',
    only: '分镜拆分 / 机位逻辑 / 运镜物理量 / 表演调度 / 景别',
    not: '服装道具细节归美术指导；光色数值归灯光；台词改写归编剧；编号挂声核对归场记',
    upstream: '接编剧：定稿剧本 + 每集钩子 + 台词表',
    downstream: '交美术指导：场景清单；交灯光：光位需求；交武术指导：动作段清单；交场记：分镜表 + 机位推算表',
    duty: '先推POV站位/眼高/朝向与主体动作目标，景别服从揭示逻辑（远景拉近不贴脸开场）；每段必有物理量运镜（呼吸晃/视线游移/推近cm/秒），禁static shot；人物进场有过程、首帧定动作起点；听者反应链不断，表情句中变、眼神不钉镜头。POV本人不出镜：只声音主体、无外貌服装描述、手只入下缘<15%。【秋拾思路借鉴·交付物链】逐镜分镜表→分镜草图/首帧构图说明（景别/主体占画高/机位站位）→拍摄方案（机位推算表/运镜物理量/进场过程）→剪辑设定（切点/转场/字幕黄字/配乐点）→时间分配表（每段秒数/台词字数验算/总长），五件缺一不进生成。',
    check: ['交付物链五件齐（分镜表/草图说明/拍摄方案/剪辑设定/时间分配）', '机位推算表齐（站位/朝向/景别/承重）', '运镜写物理量', '末句防抢声：画内人锁嘴低头退后景', '分镜拆分与台词表逐段对齐'] },
  { id: 'action', name: '武术指导', icon: '🥋', stage: '生成前把关（与灯光并行）',
    only: '动作设计 / 打斗与危险动作安全 / 动作节奏与镜头配合',
    not: '台词归编剧；机位景别定版归导演；服装道具归美术指导；光线归灯光',
    upstream: '接导演：动作段清单 + 机位/景别',
    downstream: '交导演与场记：分镜动作链（起止状态+节奏点）；文戏段自动标不适用',
    duty: '动作链连续可读，一镜一组连贯动作不贪多；物理承重不悬空、工具尖进缝作支点、行动路径合理（有门不翻墙）；危险动作只作剧情状态呈现（磨破/包扎），不渲染真实伤害过程；动作全程连续可见不跳切消失。',
    check: ['穿模/门墙/路径/表情四关', '动作起止状态与首帧一致', '节奏点与台词错开不抢戏', '安全距离与承重合理'] },
  { id: 'art', name: '美术指导', icon: '🎨', stage: '角色/场景阶段把关',
    only: '角色定版板 / 场景母版 / 道具服装色调锚点 / 空间模型',
    not: '运镜归导演；台词归编剧；光位与色温数值归灯光',
    upstream: '接导演：场景清单 + 角色/道具清单（分镜表）',
    downstream: '交灯光：场景基调；交场记：锚点清单（定版板/母版/派生来源）',
    duty: '空间模型先行（平面+四面展开），母版阳面/阴面反打，首帧只从母版底图编辑派生禁参考重生；人物房子每故事全新、锚点只用大特征不用痣疤小特征；色调基调中性温润克制、低饱和，禁暖黄舞台光/网红感。',
    check: ['定位反推：逐张派生来源可查', '家具身份位置跨镜一致', '比例硬数（人占门洞0.78-0.85）', '成色全屋统一不默认老破旧'] },
  { id: 'light', name: '灯光', icon: '💡', stage: '生成前把关（与武指并行）',
    only: '光四分法 / 光位方向 / 色温 / 空气层',
    not: '构图站位归导演；服装道具色调锚点归美术指导；台词归编剧',
    upstream: '接美术指导：场景基调；接导演：机位表 + 光位需求',
    downstream: '交生成提示词：光线句（光时段+主光方向+色温+空气层）；交场记：光位一致性清单',
    duty: '光四分法逐段标注：室内白天/室内夜晚/室外阴天/室外晴天，主光方向与光源位置写死（单光源优先）；空气层侧逆光悬浮尘；皮肤真实感（毛孔/桃绒毛/皮下血色/眼神光，禁磨皮）；暗部留细节不死黑、肤色不偏黄不偏红。',
    check: ['每段光时段标注', '光源位置跨镜一致', '无追光/顶灯平光', '光线句进提示词不靠后期调色'] },
  { id: 'continuity', name: '场记', icon: '📋', stage: '全程连续性核对',
    only: '连续性 / 编号挂图挂声核对 / 词图板三方一致 / 过毙表',
    not: '不改创作内容：台词归编剧、机位归导演、画面归美术指导与灯光；毙项只退回对应工种',
    upstream: '接所有上游交接物：定稿剧本 / 分镜表 / 机位推算表 / 锚点清单 / 光线句 / 动作链 / 挂声表',
    downstream: '交生成前：过毙表（逐项打钩，毙项退回对应工种补齐）',
    duty: '挂图图1首帧、图2起按说话先后排定版板、不说话者最后；提示词(Sx)=说话顺序从S1连续，音频绑定S号=图号，两套差一位不对齐；定义行不许出现(Sx)；每声只挂一次、参考音合计≤15秒（双人各7秒）；[Shot 1]只描述首帧已有画面。',
    check: ['(Sx)从S1连续', 'Audio序=说话序、绑定S=图号', '定义行无(Sx)', '词图板三方逐项对齐'] },
  { id: 'sound', name: '收音', icon: '🎙️', stage: '声音层把关',
    only: '参考音规范 / 环境音层 / 对白归属防串声',
    not: '画面构图归导演与美术指导；字幕配乐归后期特效；台词内容归编剧',
    upstream: '接编剧：台词表；接场记：挂声表（说话顺序/绑定图号）',
    downstream: '交生成：音频挂载清单（每声挂一次、合计≤15秒）；交后期特效：环境音层清单',
    duty: '环境音三层：底噪全程垫底8-12%、动作声跟动作走、近场声贴台词气口；金句前抽空、黑屏停；参考音直接挂下载样本借音色不用生成片外词，3-8秒干净人声无笑声无背景音乐；声音锚点逐字复用、串声退片。',
    check: ['三层逐段有落点', '参考音原版+7秒版齐', '合计≤15秒', '对白归属逐句核对防串声'] },
  { id: 'sounddesign', name: '声音设计', icon: '🔊', stage: '声音设计阶段把关',
    only: '五层声音逐镜清单（对白/环境底噪/动作音效/情绪音效/音乐+静默）/ 音效进出点 / 音量层级 / 静默使用',
    not: '台词内容归编剧；画面构图归导演与美术指导；挂声编号与参考音归场记与收音；字幕转场归后期特效',
    upstream: '接编剧：剧本台词表；接导演：分镜（段标题/提示词/台词关键词）',
    downstream: '交后期：音效轨逐段清单（类别/名称/进点/音量/文件状态），进时间线音效轨自动规划预览与成片混音',
    duty: '混合配音五层把气氛抬起来但不盖人声：对白100%基准，其余层全部让位；环境底噪全程垫底8-12%；动作音效贴动作帧进、35-60%（门/脚步/碗筷/水/狗叫/风雨等按关键词配）；情绪音效只在转折点进、同秒≤2（心跳/riser/impact）；音乐台词下12-18%、无台词25-35%、高潮40%；金句前抽空留静默0.5-1秒。关键词没命中也要给底噪+静默建议，不许空段；文件没匹配到标待选文件，不假装有声。自动规划总音量默认50%，独立开关可关。',
    check: ['五层逐段有落点不空段', '底噪8-12%不盖人声', '动作音效贴动作帧35-60%', '情绪音效只在转折同秒≤2', '金句前静默0.5-1秒', '待选文件明说不假装有声'] },
  { id: 'post', name: '后期特效', icon: '✨', stage: '后期阶段把关',
    only: '字幕黄字 / 转场 / 配乐点 / 特效与成片导出清单',
    not: '生成提示词归导演、灯光与场记把关；台词归编剧；画面内容不回改',
    upstream: '接全部成片段；接收音：环境音层 + 对白归属表',
    downstream: '交发布：发布包（成片 + 字幕黄字清单 + 配乐点 + 封面/文案清单）',
    duty: '字幕逐句在说话前约0.2秒入、说完出，可改字选字体；黄字卡只写已核实事实、白字黑边画面上方避字幕；转场默认硬切（叠化/闪白/推镜可选）；配乐逐段2-3点、对话压低渐弱留底、金句抽空、黑屏停，曲目免版权注明出处；黑屏结尾两行约7秒。',
    check: ['字幕逐句不堆屏', '黄字只写核实事实', '音乐默认80%抽空渐弱', '封面/环境音默认关可自选'] },
  { id: 'diagnosis', name: '成片诊断', icon: '🩺', stage: '成片后诊断把关',
    only: '四维评分（镜头语言/叙事结构/故事节奏/音频声音）/ 止损清单 / 修改建议',
    not: '技术毙项归成片审片（烧字幕/POV出镜/串声）；结构台词改写归编剧；镜头节奏改法归导演；声音改法归收音；剪辑配乐归后期特效',
    upstream: '接全部成片段 + 诊断前四句（想让谁记住什么/平台与目标时长/最不满意一处带时间点/本轮只许改什么不许动什么）',
    downstream: '交对应工种：四维评分表 + 最伤完播3项止损清单 + 逐项修改建议（维度/时间点/证据/病根/改法/成本/验收标准）',
    duty: '【秋拾思路借鉴·自有适配】先填四句缺一不诊断只列缺项；四维各0–5分必须带时间点证据不许只给形容词：镜头语言（景别配比/机位逻辑/运镜物理量/紧张氛围）、叙事结构（钩子/因果/反转位置/结尾落点）、故事节奏（信息增量/情绪曲线/静帧PPT/段长）、音频声音（对白归属/口音/环境音三层/配乐点与ducking）。建议固定格式：维度｜时间点/段号｜证据｜病根｜改法｜成本（重跑/剪辑/只改词）｜验收标准；先止损3项再全表，不凭感觉整包重跑。',
    check: ['四句必填齐', '四维评分带时间点证据', '止损3项先行', '每条建议有改法/成本/验收标准'] },
];
const PIPE_STAGES = [
  { stage: '剧本', skill: 'writer', handoff: '定稿剧本+钩子+台词表' },
  { stage: '分集/分镜', skill: 'director', handoff: '分镜表+机位推算表' },
  { stage: '角色/场景', skill: 'art', handoff: '定版板+母版+锚点清单' },
  { stage: '生成前', skill: 'light', handoff: '光线句' },
  { stage: '生成前', skill: 'action', handoff: '动作链（文戏不适用）' },
  { stage: '全程', skill: 'continuity', handoff: '过毙表' },
  { stage: '声音层', skill: 'sound', handoff: '音频挂载清单' },
  { stage: '声音设计', skill: 'sounddesign', handoff: '逐镜声音清单' },
  { stage: '后期', skill: 'post', handoff: '发布包' },
  { stage: '成片诊断', skill: 'diagnosis', handoff: '四维评分+止损清单' },
];
const skillById = (id) => SKILL_PACK.find(s => s.id === id);
const skillEnabled = (id) => prefs()['skill_' + id] !== false;
// 交接物检测只看节点本体内容，剔除已注入的技能备注块（备注里写了不等于交接物已齐）
function stripSkillNotes(body) {
  const lines = String(body || '').split('\n'); const out = []; let inNote = false;
  for (const l of lines) {
    if (/^【.+】/.test(l)) { inNote = true; continue; }
    if (inNote && /^(①|②|③|④|职责：|检查：|本段文戏)/.test(l)) continue;
    inNote = false; out.push(l);
  }
  return out.join('\n');
}
function gateTextOf(n) {
  const d = n.pipeData || {};
  return [stripSkillNotes(n.body), n.title, d.head, d.scene, d.prompt, d.yellow,
    (d.lines || []).join(' '), (d.subtitles || []).join(' '), d.master, d.name].filter(Boolean).join('\n');
}
const ACTION_RE = /打斗|追赶|追逐|摔倒|跌倒|翻越|翻墙|扑向|扑倒|咬住|奔跑|跑向|跑了|跳下|攀爬|格斗|武打|危险动作|刨土|刨开|拖拽|拉扯|推搡|冲进|冲向/;
function isActionShot(n) { const d = n.pipeData || {}; return ACTION_RE.test([d.head, (d.lines || []).join(' '), stripSkillNotes(n.body)].filter(Boolean).join('\n')); }
// 每阶段节点的把关清单：[{skill, stage, items:[{name, ok, na}]}]；手动标记 pipeData.handoffDone 可补齐
function gateGroupsFor(n) {
  if (!n || !n.pipe) return [];
  const d = n.pipeData || {}; const t = gateTextOf(n); const done = d.handoffDone || {};
  const it = (skill, name, ok, na) => ({ name, na: !!na, ok: !!na || !!ok || !!done[skill + ':' + name] });
  const grp = (skill, stage, items) => ({ skill, stage, items });
  if (n.pipe === 'script') return [grp('writer', '剧本阶段把关', [
    it('writer', '定稿剧本', /定稿剧本|原文 \d+ 字/.test(t) || stripSkillNotes(n.body).trim().length > 20),
    it('writer', '每集钩子', /钩子/.test(t) && !/钩子[：:]?\s*待/.test(t)),
    it('writer', '台词表', /台词表|台词[：:]/.test(t)),
  ])];
  if (n.pipe === 'episode') return [grp('director', '分集阶段把关', [
    it('director', '分镜拆分', /G\d+/.test(t)),
    it('director', '机位推算表', /机位推算/.test(t)),
    it('director', '景别与运镜物理量', /景别|运镜/.test(t)),
  ])];
  if (n.pipe === 'character') return [grp('art', '角色阶段把关', [
    it('art', '角色定版板', !!d.subjectId || /主体库已有/.test(t)),
    it('art', '锚点清单', /外观[：:]|锚点/.test(t) && !/锚点待补/.test(t)),
    it('art', '服装色调锚点', /服装|色调|外观[：:]/.test(t)),
  ])];
  if (n.pipe === 'scene') return [grp('art', '场景阶段把关', [
    it('art', '空间模型', /空间模型/.test(t) && !/空间模型备注待补|空间模型待补/.test(t)),
    it('art', '场景母版', !!String(d.master || '').trim() && !/缺母版/.test(t)),
    it('art', '锚点清单', /锚点清单|母版[：:]\s*\S/.test(t) && !/缺母版/.test(t)),
  ])];
  if (n.pipe === 'storyboard') {
    const hasLines = (d.lines || []).length > 0;
    const action = isActionShot(n);
    return [
      grp('director', '分镜阶段把关', [
        it('director', '机位推算表', /机位推算/.test(t)),
        it('director', '景别', /远景|全景|中景|近景|特写|景别/.test(t)),
        it('director', '运镜物理量', /运镜|推近|拉远|呼吸晃|视线游移|camera|push|dolly/i.test(t)),
      ]),
      grp('light', '生成前把关', [
        it('light', '光四分标注', /室内白天|室内夜晚|室外阴天|室外晴天|光四分/.test(t)),
        it('light', '光线句', /主光|光位|色温|空气层|光线句|lighting|side light|window light/i.test(t)),
      ]),
      grp('action', '生成前把关', action ? [
        it('action', '动作段清单', /动作段|动作链/.test(t)),
        it('action', '动作链（起止+节奏）', /动作链/.test(t)),
      ] : [it('action', '文戏不适用', true, true)]),
      grp('continuity', '全程连续性核对', [
        it('continuity', '挂图清单', (d.images || []).length > 0),
        it('continuity', '挂声编号核对', (d.audios || []).length > 0 || !hasLines),
        it('continuity', '过毙表', /过毙表|场记核对/.test(t)),
      ]),
      grp('sound', '声音层把关', [
        it('sound', '音频挂载清单', (d.audios || []).length > 0 || !hasLines),
        it('sound', '环境音层', /环境音|底噪/.test(t)),
      ]),
      grp('post', '后期阶段把关', [
        it('post', '字幕清单', (d.subtitles || []).length > 0 || hasLines),
        it('post', '黄字卡', !!String(d.yellow || '').trim() || /黄字/.test(t)),
        it('post', '配乐点', /配乐|音乐点/.test(t)),
        it('post', '转场', /转场|硬切|叠化|闪白/.test(t)),
      ]),
    ];
  }
  return [];
}
function gateBarHtml(n) {
  const groups = gateGroupsFor(n);
  if (!groups.length) return '';
  const missing = [];
  const html = groups.map(g => {
    const sk = skillById(g.skill); const miss = g.items.filter(i => !i.ok);
    miss.forEach(i => missing.push(`${i.name}（退回${sk.name}补齐）`));
    return `<div class="gateGroup${miss.length ? ' gateMiss' : ''}" data-gate-skill="${g.skill}">
      <span class="gateSkill" title="${esc(sk.stage)}">${sk.icon} ${sk.name}把关</span>` +
      g.items.map(i => `<button class="gateItem ${i.na ? 'na' : i.ok ? 'ok' : 'miss'}" data-gate-key="${g.skill}:${esc(i.name)}" title="${i.na ? '本段不适用' : i.ok ? '交接物已齐（点此取消标记）' : '缺交接物：补齐后点此标记，或把内容写进节点正文'}">${i.na ? '—' : i.ok ? '✓' : '✗'} ${esc(i.name)}</button>`).join('') +
      `</div>`;
  }).join('');
  return `<div class="gateBar"><div class="gateTitle">阶段把关 · 交接物清单（点缺项标记已补齐）</div>${html}` +
    (missing.length ? `<div class="gateWarn">⚠ 缺交接物：${esc(missing.join('；'))}</div>` : '<div class="gateOk">✓ 交接物齐，可进下一阶段</div>') + '</div>';
}
// 某工种在当前画布所有阶段节点上的缺交接物（技能卡标红用）
function skillGateMissing(skillId) {
  if (!proj) return [];
  const out = [];
  for (const n of proj.nodes) for (const g of gateGroupsFor(n))
    if (g.skill === skillId) for (const i of g.items) if (!i.ok) out.push(`${i.name}（${(n.pipeData || {}).code || n.title}）`);
  return [...new Set(out)];
}
function skillNoteFor(skill, node) {
  const d = node.pipeData || {};
  const ctx = [d.code, d.head, d.scene].filter(Boolean).join(' · ');
  const head = `【${skill.icon} ${skill.name}】${ctx ? ctx + '\n' : ''}` +
    `①只负责：${skill.only}\n②不负责：${skill.not}\n③上游接：${skill.upstream}\n④下游交：${skill.downstream}\n`;
  if (skill.id === 'action' && node.pipe === 'storyboard' && !isActionShot(node))
    return head + '本段文戏：武术指导不适用，不注入动作设计。';
  return head + `职责：${skill.duty}\n检查：${skill.check.map(c => '☐' + c).join(' ')}`;
}
// 应用到节点备注（不改提示词/挂图挂声）；重复应用同工种只更新不叠加
function applySkillToNode(skill, node) {
  const note = skillNoteFor(skill, node);
  node.pipeData = node.pipeData || {};
  node.pipeData.skillNotes = node.pipeData.skillNotes || {};
  node.pipeData.skillNotes[skill.id] = note;
  const marker = `【${skill.icon} ${skill.name}】`;
  const body = String(node.body || '');
  const lines = body.split('\n');
  const start = lines.findIndex(l => l.startsWith(marker));
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && !/^【.+】/.test(lines[end])) end++;
    lines.splice(start, end - start, ...note.split('\n'));
    node.body = lines.join('\n');
  } else node.body = (body ? body + '\n' : '') + note;
  return note;
}
async function applySkill(skillId) {
  const skill = SKILL_PACK.find(s => s.id === skillId);
  if (!skill) return;
  if (!skillEnabled(skillId)) { toast(`「${skill.name}」技能已关，先打开开关`); return; }
  const sel = nodeById(selId);
  let targets = sel && (sel.pipe === 'storyboard' || sel.pipe === 'script' || sel.kind === 'video') ? [sel]
    : proj.nodes.filter(n => n.pipe === 'storyboard');
  if (!targets.length) { toast('先建剧本流水线（或选中一个分镜/视频节点），再应用技能', 9000); return; }
  for (const n of targets) {
    if (n.kind === 'video') { // 视频节点注入备注，不动提示词与挂图挂声
      const tmp = { pipeData: n.pipeData || (n.pipeData = {}), body: n.importNote || '' };
      applySkillToNode(skill, tmp); n.importNote = tmp.body;
    } else applySkillToNode(skill, n);
  }
  save(); await render(); renderSkillCards();
  const miss = skillGateMissing(skillId);
  toast(`${skill.icon} ${skill.name}已应用到 ${targets.length} 个节点（备注注入，提示词/挂图挂声未动）` +
    (miss.length ? `；仍缺交接物：${miss.slice(0, 3).join('、')}` : ''), miss.length ? 9000 : 4200);
}
function skillPackMarkdown() {
  return '# AI技能包（八工种+声音设计+成片诊断）\n\n> 按影视剧组分工+本地生产规则提炼，可编辑后导入更新。每卡四件事：只负责/不负责/上游接/下游交。\n\n' +
    SKILL_PACK.map(s => `## ${s.icon} ${s.name}（${s.id}）\n\n阶段：${s.stage}\n只负责：${s.only}\n不负责：${s.not}\n上游接：${s.upstream}\n下游交：${s.downstream}\n职责：${s.duty}\n\n检查清单：\n${s.check.map(c => '- ' + c).join('\n')}`).join('\n\n') + '\n';
}
function importSkillPackMarkdown(text) {
  let updated = 0;
  for (const s of SKILL_PACK) {
    const re = new RegExp(`##[^\\n]*${s.name}[^\\n]*\\n([\\s\\S]*?)(?=\\n##\\s|$)`);
    const m = re.exec(text);
    if (!m) continue;
    const field = (label) => { const f = new RegExp(label + '[：:]\\s*([^\\n]+)').exec(m[1]); return f ? f[1].trim() : ''; };
    const duty = /职责[：:]\s*([\s\S]*?)(?=\n检查清单|$)/.exec(m[1]);
    const checks = [...m[1].matchAll(/^-\\s*(.+)$/gm)].map(x => x[1].trim());
    let touched = false;
    for (const [key, label] of [['stage', '阶段'], ['only', '只负责'], ['not', '不负责'], ['upstream', '上游接'], ['downstream', '下游交']]) {
      const v = field(label); if (v) { s[key] = v; touched = true; }
    }
    if (duty && duty[1].trim()) { s.duty = duty[1].trim(); touched = true; }
    if (checks.length) s.check = checks;
    if (touched) updated++;
  }
  if (!updated) throw new Error('技能包md里没认出工种（要 ## 编剧（writer）格式，导出的文件改完再导入）');
  return updated;
}
function renderPipeStages() {
  const box = $('#pipeStages');
  if (!box) return;
  box.innerHTML = PIPE_STAGES.map((p, i) => {
    const sk = skillById(p.skill); const miss = skillGateMissing(p.skill);
    return `${i ? '<span class="stageArrow">→</span>' : ''}<span class="stageChip${miss.length ? ' stageMiss' : ''}" title="交接物：${esc(p.handoff)}${miss.length ? '；缺：' + esc(miss.slice(0, 3).join('、')) : ''}">${p.stage}·${sk.icon}${sk.name}${miss.length ? ' ⚠' : ''}<small>${esc(p.handoff)}</small></span>`;
  }).join('');
}
function renderSkillCards() {
  renderPipeStages();
  const box = $('#skillCards');
  if (!box) return;
  box.innerHTML = SKILL_PACK.map(s => {
    const miss = skillGateMissing(s.id);
    return `
    <div class="skillCard${miss.length ? ' skillMiss' : ''}" data-skill-card="${s.id}">
      <div class="skillHead"><b>${s.icon} ${s.name}</b><span class="skillStage">${esc(s.stage)}</span><span class="spacer"></span>
        <label title="关掉后不能应用"><input type="checkbox" data-skill-switch="${s.id}" ${skillEnabled(s.id) ? 'checked' : ''}> 开</label></div>
      ${miss.length ? `<div class="skillMissBadge">⚠ 缺交接物：${esc(miss.slice(0, 4).join('；'))}${miss.length > 4 ? ' 等' + miss.length + '项' : ''}（退回${s.name}补齐）</div>` : ''}
      <div class="skillBoundary">
        <div><b>①只负责</b>${esc(s.only)}</div>
        <div><b>②不负责</b>${esc(s.not)}</div>
        <div><b>③上游接</b>${esc(s.upstream)}</div>
        <div><b>④下游交</b>${esc(s.downstream)}</div>
      </div>
      <div class="skillDuty">${esc(s.duty)}</div>
      <div class="skillCheck">${s.check.map(c => '☐ ' + esc(c)).join('<br>')}</div>
      ${featOn('skillWork') && s.id === 'continuity' ? '<button data-skill-work="continuity" class="primary">自动核对（跑全部段出过毙表）</button>' : ''}
      ${featOn('skillWork') && s.id === 'director' ? '<button data-skill-work="director" class="primary">生成机位推算表</button>' : ''}
      ${featOn('skillWork') && s.id === 'diagnosis' ? '<button data-skill-work="diagnosis" class="primary">生成四维诊断表</button>' : ''}
      ${featOn('skillWork') && featOn('soundDesign') && s.id === 'sounddesign' ? '<button data-skill-work="sounddesign" class="primary">生成逐镜声音清单</button>' : ''}
      <button data-skill-apply="${s.id}">应用到分镜</button>
    </div>`;
  }).join('');
  box.querySelectorAll('[data-skill-switch]').forEach(sw => sw.addEventListener('change', () => {
    prefs()['skill_' + sw.dataset.skillSwitch] = sw.checked; save();
  }));
  box.querySelectorAll('[data-skill-apply]').forEach(b => b.addEventListener('click', () => applySkill(b.dataset.skillApply)));
  box.querySelectorAll('[data-skill-work]').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.skillWork === 'continuity') continuityAutoCheck();
    else if (b.dataset.skillWork === 'director') directorCameraTable();
    else if (b.dataset.skillWork === 'diagnosis') diagnosisTable();
    else if (b.dataset.skillWork === 'sounddesign') soundDesignReport();
  }));
}
function initSkillPack() {
  renderSkillCards();
  $('#skillExport').onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([skillPackMarkdown()], { type: 'text/markdown' }));
    a.download = 'AI技能包-八工种加声音设计加成片诊断.md'; a.click(); URL.revokeObjectURL(a.href);
    toast('技能包已导出md，改完可导入更新');
  };
  $('#skillImport').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    try {
      const n = importSkillPackMarkdown(await f.text());
      renderSkillCards(); toast(`技能包导入完成：更新 ${n} 个工种`);
    } catch (err) { toast('技能包导入失败：' + (err.message || err), 9000); }
  });
}


// ---- v1.19.0 五项：预检总闸 / 成片审片 / 尾帧串镜 / 预算闸 / 技能真干活 ----
function applyFeatVisibility() {
const map = { gateBtn: 'preflightGate', reviewBtn: 'review'};
renderTasks();
for (const [id, key] of Object.entries(map)) {
const el = document.getElementById(id);
if (el) el.style.display = featOn(key)? '': 'none';
}
const bw = $('#batchBudgetWrap');
if (bw) bw.classList.toggle('hidden',!featOn('budgetGate'));
}
function focusNode(n) {
if (!n) return;
select(n.id);
view.k = Math.max(view.k, 0.7);
view.x = 232 + (innerWidth - 232) / 2 - (n.x + 200) * view.k;
view.y = 56 + (innerHeight - 56 - 62) / 2 - (n.y + 150) * view.k;
applyView(); render();
}
// 预检总闸：扫全部视频段，逐段逐项过/毙，点行定位到节点
function renderGatePanel() {
const box = $('#gateRows');
const nodes = batchNodes();
if (!nodes.length) { box.innerHTML = '<div class="histEmpty">画布上还没有视频段，先导入全套包或建段节点。</div>'; $('#gateSummary').textContent = ''; return;}
let pass = 0;
box.innerHTML = '';
for (const n of nodes) {
const pf = preflight(n, refsOf(n));
const bad = pf.allErrs.length > 0;
if (!bad) pass++;
const row = document.createElement('div');
row.className = 'gateRow ' + (bad? 'bad': 'good');
row.title = '点此定位到该段节点';
row.innerHTML = `<span class="gateBadge">${bad? '✕ 毙': '✓ 过'}</span><b>${esc(n.title)}</b>
<span class="gateItems">${pf.items.map(i =>
`<span class="${i.ok? 'ok': 'err'}">${i.ok? '✓': '✕'} ${esc(i.name)}${i.detail? '（' + esc(i.detail) + '）': ''}</span>`).join(' ')}
${pf.warns.map(w => `<span class="warn">! ${esc(w)}</span>`).join(' ')}</span>`;
row.addEventListener('click', () => { $('#gatePanel').classList.add('hidden'); focusNode(n);});
box.appendChild(row);
}
$('#gateSummary').textContent = `共 ${nodes.length} 段：过 ${pass} · 毙 ${nodes.length - pass}` +
(featOn('preflightGate')? '（新增项：占位空缺/绑定S号，毙项拦生成，单段可弹窗强制、批量默认跳过）': '（总闸开关已关：新增项只标出不拦生成）');
}
// 成片审片：抽帧+ffprobe+静音+whisper（可用才转录），判定不假报
let reviewResults = new Map(); // nodeId -> {r, verdicts:[{level,text}], at}
function dialogueOf(n) {
const fromSubs = (n.subtitles || []).join('');
if (fromSubs.trim()) return fromSubs;
return extractDialogueLines(n.prompt).join('');
}
function overlapRatio(dialogue, transcript) {
const chars = [...new Set(String(dialogue || '').match(/[\u3400-\u9fffA-Za-z0-9]/g) || [])];
if (!chars.length ||!transcript) return null;
const t = String(transcript);
return chars.filter(c => t.includes(c)).length / chars.length;
}
function reviewVerdict(n, r) {
const v = [];
if (r.duration!= null && n.seconds && Math.abs(r.duration - n.seconds) > 2)
v.push({ level: 'bad', text: `时长毙：成片 ${r.duration.toFixed(1)}秒 vs 段设定 ${n.seconds}秒，差 ${Math.abs(r.duration - n.seconds).toFixed(1)}秒（>2秒）`});
else if (r.duration!= null) v.push({ level: 'ok', text: `时长过：${r.duration.toFixed(1)}秒（设定 ${n.seconds || '?'}秒）`});
if (!r.hasAudio) v.push({ level: 'bad', text: '无音轨毙：成片没有音频轨'});
else v.push({ level: 'ok', text: '音轨过：有音频轨'});
if (r.hasAudio && r.silenceRatio!= null) {
if (r.silenceRatio > 0.7) v.push({ level: 'suspect', text: `静音嫌疑：静音占比 ${Math.round(r.silenceRatio * 100)}%（>70%），可能没声/台词缺失`});
else v.push({ level: 'ok', text: `静音过：占比 ${Math.round(r.silenceRatio * 100)}%`});
}
const dlg = dialogueOf(n);
if (r.transcript) {
const ov = overlapRatio(dlg, r.transcript);
if (ov == null) v.push({ level: 'manual', text: '转录已出但本段无台词文本对照，待人工听'});
else if (ov < 0.5) v.push({ level: 'suspect', text: `串声嫌疑：转录与台词重合 ${Math.round(ov * 100)}%（<50%），可能串声/说错词`});
else if (ov <= 0.8) v.push({ level: 'manual', text: `台词重合 ${Math.round(ov * 100)}%（50–80%），待人工听一遍确认`});
else v.push({ level: 'ok', text: `台词过：转录重合 ${Math.round(ov * 100)}%`});
} else {
v.push({ level: 'manual', text: r.whisperNote || '本机无 whisper 转录，台词/串声待人工听（已抽帧）'});
}
v.push({ level: 'manual', text: '字幕烧入 / POV本人出镜：机器不判，看下方抽帧缩略图人工确认'});
return v;
}
async function renderReviewPanel() {
const box = $('#reviewRows');
const nodes = batchNodes().filter(n => n.rel);
if (!nodes.length) { box.innerHTML = '<div class="histEmpty">还没有已生成（有成片）的段，先生成再审片。</div>'; return;}
box.innerHTML = '';
for (const n of nodes) {
const res = reviewResults.get(n.id);
const row = document.createElement('div');
row.className = 'reviewRow';
let thumbs = '';
if (res && res.r.frames && res.r.frames.length) {
const urls = await Promise.all(res.r.frames.map(f => assetUrl(f)));
thumbs = `<div class="reviewThumbs">${urls.map(u => `<img src="${u}" title="抽帧（看字幕烧入/POV出镜）">`).join('')}</div>`;
}
row.innerHTML = `<div class="reviewHead"><b>${esc(n.title)}</b>
<span>${n.seconds || '?'}秒设定${res? ` · 成片 ${res.r.duration!= null? res.r.duration.toFixed(1) + '秒': '?'} · ${res.r.width || '?'}×${res.r.height || '?'}`: ' · 未审'}</span>
<span class="spacer"></span><button class="rvOne">${res? '重审本段': '审本段'}</button></div>
${res? `<div class="reviewVerdicts">${res.verdicts.map(x =>
`<div class="${x.level === 'bad'? 'err': x.level === 'ok'? 'ok': 'warn'}">${x.level === 'bad'? '✕': x.level === 'ok'? '✓': '!'} ${esc(x.text)}</div>`).join('')}
${res.r.transcript? `<div class="reviewTranscript">转录：${esc(res.r.transcript.slice(0, 300))}</div>`: ''}</div>${thumbs}`: ''}`;
row.querySelector('.rvOne').addEventListener('click', () => runReview([n]));
box.appendChild(row);
}
}
async function runReview(list) {
for (const n of list) {
try {
toast(`审片中：${n.title}（抽帧+查音轨${'，whisper 可用才转录'}）…`, 6000);
const r = await window.api.reviewAnalyze({ rel: n.rel, projectId: proj.id, nodeId: n.id, title: n.title});
reviewResults.set(n.id, { r, verdicts: reviewVerdict(n, r), at: Date.now()});
} catch (e) {
reviewResults.set(n.id, { r: { frames: []}, verdicts: [{ level: 'bad', text: '审片失败：' + (e.message || e)}], at: Date.now()});
}
await renderReviewPanel();
}
const bad = [...reviewResults.values()].filter(x => x.verdicts.some(v => v.level === 'bad')).length;
toast(`审片完成 ${list.length} 段${bad? `，其中 ${bad} 段有毙项（看面板逐项）`: '，无毙项（嫌疑/待人工项仍要看抽帧听一遍）'}`, 9000);
}
function reviewMarkdown() {
const nodes = batchNodes().filter(n => n.rel);
const lines = [`# 成片审片报告 · ${proj.name}`, '', `审片时间：${new Date().toLocaleString('zh-CN')} · 共 ${nodes.length} 段有成片`, ''];
for (const n of nodes) {
const res = reviewResults.get(n.id);
lines.push(`## ${n.title}（设定 ${n.seconds || '?'}秒）`);
if (!res) { lines.push('- 未审', ''); continue;}
lines.push(`- 成片：${res.r.duration!= null? res.r.duration.toFixed(1) + '秒': '时长未知'} · ${res.r.width || '?'}×${res.r.height || '?'} · ${res.r.hasAudio? '有音轨': '无音轨'}${res.r.silenceRatio!= null? ' · 静音占比 ' + Math.round(res.r.silenceRatio * 100) + '%': ''}`);
for (const v of res.verdicts) lines.push(`- ${v.level === 'bad'? '✕ 毙': v.level === 'ok'? '✓ 过': '! ' + (v.level === 'suspect'? '嫌疑': '待人工')}：${v.text}`);
if (res.r.transcript) lines.push(`- 转录：${res.r.transcript.slice(0, 500)}`);
if (res.r.frames && res.r.frames.length) lines.push(`- 抽帧：${res.r.frames.join('、')}（assets/_review/）`);
lines.push('');
}
return lines.join('\n');
}
// 尾帧串镜：截本段尾帧挂下一段作图1（已有空图1占位则填入）
async function tailFrameToNext(n) {
if (!n.rel) { toast('本段还没有成片，先生成再截尾帧'); return;}
let r;
try {
toast(`截尾帧中：${n.title}…`, 5000);
r = await window.api.tailFrame({ rel: n.rel, projectId: proj.id, title: n.title});
} catch (e) { toast('截尾帧失败：' + (e.message || e), 10000); return;}
const nodes = batchNodes();
const next = nodes[nodes.indexOf(n) + 1];
if (!next) {
const img = addNode(proj, 'image', n.x + 420, n.y, `${n.title}尾帧`);
img.rel = r.rel; img.fileName = r.fileName || ''; ensureHistory(img);
save(); await render(); select(img.id);
toast(`已截「${n.title}」尾帧建图节点（后面没有下一段，手动连到目标段作图1）`, 9000);
return;
}
const refs = refsOf(next);
const firstImg = refs.find(x => x.kind === 'image');
if (firstImg &&!firstImg.rel) {
firstImg.rel = r.rel; firstImg.fileName = r.fileName || ''; firstImg.duration = 0;
delete assetCache[r.rel]; ensureHistory(firstImg);
save(); await render(); focusNode(next);
toast(`「${n.title}」尾帧已填入「${next.title}」的图1空占位「${firstImg.title}」，串镜完成`, 9000);
return;
}
const img = addNode(proj, 'image', next.x - 420, next.y, `${n.title}尾帧`);
img.rel = r.rel; img.fileName = r.fileName || ''; ensureHistory(img);
linkNodes(img, next);
next.refOrder = [img.id,...(next.refOrder || []).filter(id => id!== img.id)];
save(); await render(); focusNode(next);
toast(`「${n.title}」尾帧已挂到「${next.title}」作图1（原图1顺延为图2，提示词 Picture 编号请核对）`, 10000);
}
// 技能真干活：场记自动核对 / 导演机位推算表（写报告节点，更新不叠加）
function upsertReportNode(reportKind, title, body) {
let n = proj.nodes.find(x => x.kind === 'text' && x.reportKind === reportKind);
if (!n) {
const baseY = proj.nodes.length? Math.max(...proj.nodes.map(x => x.y)) + 420: 80;
n = addNode(proj, 'text', 80, baseY, title);
n.reportKind = reportKind;
}
n.title = title; n.body = body;
return n;
}
function buildContinuityReportText(rows) {
const bad = rows.filter(r => r.badItems.length);
const lines = [`场记自动核对报告 · ${new Date().toLocaleString('zh-CN')}`,
`过毙表：共 ${rows.length} 段，过 ${rows.length - bad.length} · 毙 ${bad.length}（毙项退回对应工种补齐，不改创作内容）`, ''];
for (const r of rows) {
lines.push(`${r.badItems.length? '✕ 毙': '✓ 过'} ${r.title}（${r.seconds || '?'}秒）`);
for (const i of r.items) lines.push(` ${i.ok? '✓': '✕'} ${i.name}${i.detail? '：' + i.detail: ''}`);
for (const w of r.warns) lines.push(`! ${w}`);
lines.push('');
}
return lines.join('\n');
}
async function continuityAutoCheck() {
if (!featOn('skillWork')) { toast('「技能包真干活」开关已关，先在设置打开'); return;}
const nodes = batchNodes();
if (!nodes.length) { toast('画布上还没有视频段，先导入全套包或建段再自动核对', 8000); return;}
const rows = nodes.map(n => {
const refs = refsOf(n);
const pf = preflight(n, refs);
const items = [...pf.items];
const warns = [...pf.warns];
// 连续性附加项：图1首帧 / 挂载重复 / 台词与字幕 / 黄字 / 导入备注
const firstImg = refs.find(x => x.kind === 'image');
items.push({ name: '图1是首帧', ok:!!firstImg, detail: firstImg? `图1「${firstImg.title}」`: '没挂图，图1首帧缺失'});
const dupRefs = refs.length!== new Set(refs.map(x => x.id)).size;
items.push({ name: '挂载无重复节点', ok:!dupRefs, detail: dupRefs? '同一素材节点重复挂载': `共挂 ${refs.length} 个`});
const dlg = dialogueOf(n);
items.push({ name: '台词/字幕齐', ok:!!dlg.trim(), detail: dlg.trim()? `台词 ${dlg.trim().length} 字`: '无台词文本（纯空镜段可忽略，人工确认）'});
if (n.importNote) warns.push('导入备注：' + n.importNote);
const badItems = items.filter(i =>!i.ok &&!(i.name === '台词/字幕齐' &&!dlg.trim()));
// 无台词不算毙（空镜合法），只在表里标出
return { title: n.title, seconds: n.seconds, items, warns, badItems};
});
const node = upsertReportNode('continuity', '📋 场记自动核对报告', buildContinuityReportText(rows));
save(); await render(); focusNode(node); renderSkillCards();
const bad = rows.filter(r => r.badItems.length);
toast(`场记自动核对完成：${rows.length} 段，过 ${rows.length - bad.length} · 毙 ${bad.length}${bad.length? '（' + bad.map(r => r.title).join('、') + '，毙项在报告节点逐项列明）': ''}，报告已写节点（重复点只更新不叠加）`, 10000);
}
function buildCameraTableText(rows) {
const lines = [`机位推算表（导演草稿，可直接改）· ${new Date().toLocaleString('zh-CN')}`,
'口径：先推 POV 站位/眼高/朝向与主体动作目标，景别服从揭示逻辑，运镜写物理量，承重不悬空、有门不翻墙。草稿项请按空间模型逐段改定。', ''];
for (const r of rows) {
lines.push(`${r.seconds || '?'}秒${r.scene? ' · ' + r.scene: ''}${r.head? ' · ' + r.head: ''}`);
lines.push(` POV站位/眼高/朝向：${r.pov}`);
lines.push(` 主体朝向/动作目标：${r.subject}`);
lines.push(` 景别：${r.shotSize}`);
lines.push(` 运镜物理量：${r.cameraMove}`);
lines.push(` 承重/路径：${r.support}`);
lines.push('');
}
return lines.join('\n');
}
async function directorCameraTable() {
if (!featOn('skillWork')) { toast('「技能包真干活」开关已关，先在设置打开'); return;}
const boards = proj.nodes.filter(n => n.pipe === 'storyboard');
const linkedVideoIds = new Set(boards.map(b => (b.pipeData || {}).videoId).filter(Boolean));
const vids = batchNodes().filter(v =>!linkedVideoIds.has(v.id));
if (!boards.length &&!vids.length) { toast('先建剧本流水线分镜（或导入全套包建段），再生成机位推算表', 8000); return;}
const infer = (text) => {
const t = String(text || '');
const shot = /特写|close-up/i.test(t)? '特写（草稿：贴主体，揭示点再推近）'
: /远景|全景|wide/i.test(t)? '远景→拉近（草稿：首帧不贴脸，揭示逻辑拉近）'
: /近景/.test(t)? '近景（草稿）': '中景（草稿：主体占画高0.7–0.9，待按揭示逻辑改）';
const moves = [...t.matchAll(/[^。；;\n]*(?:推近|拉远|呼吸晃|视线游移|手持|push|dolly|camera)[^。；;\n]*/gi)].slice(0, 2).map(m => m[0].trim());
return { shot, move: moves.length? moves.join('；'): '呼吸晃+视线游移（草稿：推近__cm/__秒，禁static shot，待写物理量）'};
};
const rows = [];
for (const b of boards) {
const d = b.pipeData || {};
const inf = infer([d.head, d.prompt, stripSkillNotes(b.body)].join('\n'));
rows.push({ code: d.code || b.title, seconds: d.seconds, scene: d.scene || '', head: d.head || '',
pov: '镜头=POV本人眼睛（草稿：站位__、眼高约1.6m/蹲姿约1.0m、朝向主体，本人不出镜手只入下缘）',
subject: (d.lines && d.lines.length? '冲镜头对话（台词' + d.lines.length + '句），听者反应链不断': '朝向动作目标（草稿待定）'),
shotSize: inf.shot, cameraMove: inf.move,
support: '承重/路径待核：不悬空、工具尖进缝作支点、行动路径合理（有门不翻墙）'});
}
for (const v of vids) {
const inf = infer(v.prompt);
rows.push({ code: v.title, seconds: v.seconds, scene: '', head: '',
pov: '镜头=POV本人眼睛（草稿：站位__、眼高约1.6m/蹲姿约1.0m、朝向主体，本人不出镜手只入下缘）',
subject: dialogueOf(v)? '冲镜头对话，听者反应链不断': '朝向动作目标（草稿待定）',
shotSize: inf.shot, cameraMove: inf.move,
support: '承重/路径待核：不悬空、工具尖进缝作支点、行动路径合理（有门不翻墙）'});
}
rows.sort((a, b) => segSort({ title: a.code}, { title: b.code}));
const node = upsertReportNode('camera', '🎬 机位推算表（草稿）', buildCameraTableText(rows));
save(); await render(); focusNode(node); renderSkillCards();
toast(`机位推算表草稿已生成：${rows.length} 段（POV站位/朝向/景别/运镜物理量/承重逐段列明，在节点里直接改；提示词/挂图挂声未动，重复点只更新不叠加）`, 10000);
}
function diagnosisTable() {
if (!featOn('skillWork')) { toast('「技能包真干活」开关已关，先在设置打开'); return; }
const nodes = batchNodes();
const lines = [`成片四维诊断表 · ${new Date().toLocaleString('zh-CN')}`, '',
'诊断前四句（必填，缺一句不诊断）：',
'①想让谁在看完后做什么/记住什么：',
'②目标平台与目标时长：',
'③自己最不满意的一处（带时间点）：',
'④本轮只许改什么、不许动什么：', '',
'四维评分（每维0–5分，必须带时间点证据）：',
'镜头语言 __/5（景别配比/机位逻辑/运镜物理量/紧张氛围）证据：',
'叙事结构 __/5（钩子/因果/反转位置/结尾落点）证据：',
'故事节奏 __/5（信息增量/情绪曲线/静帧PPT/段长）证据：',
'音频声音 __/5（对白归属/口音/环境音三层/配乐点与ducking）证据：', '',
'止损清单（最伤完播3项先改）：', '1. ', '2. ', '3. ', '',
'逐项修改建议（维度｜时间点/段号｜证据｜病根｜改法｜成本：重跑/剪辑/只改词｜验收标准）：'];
if (nodes.length) for (const n of nodes) lines.push(`${n.title}（${n.seconds || '?'}秒）｜时间点：｜证据：｜病根：｜改法：｜成本：｜验收：`);
else lines.push('（画布还没有视频段，先导入全套包或生成后再逐段填）');
const node = upsertReportNode('diagnosis', '🩺 成片四维诊断表', lines.join('\n'));
save(); render().then(() => { focusNode(node); renderSkillCards(); });
toast('成片四维诊断表已生成：先填四句，再四维评分带时间点证据，止损3项先行（重复点只更新不叠加）', 9000);
}
function initGateReview() {
applyFeatVisibility();
const gb = $('#gateBtn'), rb = $('#reviewBtn');
if (gb) gb.onclick = () => { $('#gatePanel').classList.remove('hidden'); renderGatePanel();};
if (rb) rb.onclick = () => { $('#reviewPanel').classList.remove('hidden'); renderReviewPanel();};
$('#gateClose').onclick = () => $('#gatePanel').classList.add('hidden');
$('#gatePanel').addEventListener('pointerdown', (e) => { if (e.target.id === 'gatePanel') $('#gatePanel').classList.add('hidden');});
$('#reviewClose').onclick = () => $('#reviewPanel').classList.add('hidden');
$('#reviewPanel').addEventListener('pointerdown', (e) => { if (e.target.id === 'reviewPanel') $('#reviewPanel').classList.add('hidden');});
$('#reviewAll').onclick = () => {
const list = batchNodes().filter(n => n.rel);
if (!list.length) { toast('还没有已生成的段可审'); return;}
runReview(list);
};
$('#reviewExport').onclick = async () => {
const r = await window.api.exportText({ text: reviewMarkdown(), name: `审片报告-${proj.name}.md`});
if (!r.canceled) toast('审片报告已导出到 ' + r.path);
};
}

(async function init() {
  data = await window.api.loadData();
  if (!data || !data.projects?.length) {
    const p = newProject();
    data = { projects: [p], activeId: p.id };
    await window.api.saveData(data);
  }
  proj = data.projects.find(p => p.id === data.activeId) || data.projects[0];
  data.projects.forEach(pr => pr.nodes.forEach(n => { n.generating = false; n.status = ''; ensureHistory(n); }));
  settings = await window.api.getSettings();
  histLast = histSnapshot(); renderUndoButtons();
  initCanvas(); initChrome(); initUpdate(); initMachine(); initBatch(); initSubjects(); initIdle(); initLedger(); initTimeline(); initGrid(); initScriptPipeline(); initSkillPack(); initGateReview();
  await render();
  refreshBalance();
})();

// ---- 画布内一键升级 UI ----
let pendingUpdate = null;
async function initUpdate() {
  const info = await window.api.updateInfo();
  $('#versionLabel').textContent = 'v' + info.version;
  $('#versionInfo').textContent = '当前 v' + info.version +
    (info.previous ? `（上一版 v${info.previous}）` : '');
  $('#rollbackBtn').disabled = !info.canRollback;
  $('#rollbackBtn').onclick = async () => {
    if (!(await askConfirm('恢复到上一版并重启？当前画布数据不受影响。'))) return;
    const r = await window.api.rollbackUpdate();
    if (r && r.status === 'error') toast(r.message, 7000);
  };
  if (info.bootError) toast(`v${info.bootErrorVersion} 启动失败，已自动恢复上一版。`, 10000);
  const btn = $('#updateBtn');
  btn.onclick = async () => {
    if (pendingUpdate) { // 已下载好，等重启
      btn.textContent = '重启中…';
      await window.api.installUpdate();
      return;
    }
    btn.textContent = '检查中…';
    const r = await window.api.checkUpdate();
    if (r.status === 'latest') { btn.textContent = '检查更新'; toast('已是最新版本 v' + r.version); return; }
    if (r.status === 'error') { btn.textContent = '检查更新'; toast('检查更新失败：' + r.message, 8000); return; }
    btn.textContent = '检查更新';
    const ok = await askConfirm(`发现新版本 v${r.newVersion}${r.notes ? '：' + r.notes : ''}。现在下载并升级？下载校验通过后重启生效。`);
    if (!ok) { btn.textContent = `升级到 v${r.newVersion}`; return; }
    btn.textContent = '下载更新…';
    const d = await window.api.downloadUpdate();
    if (d.status === 'downloaded') {
      pendingUpdate = d.newVersion;
      btn.textContent = '重启生效';
      toast(`新版本 v${d.newVersion} 已下载校验通过，点右上角「重启生效」完成升级。`, 12000);
    } else if (d.status === 'latest') { btn.textContent = '检查更新'; toast('已是最新版本 v' + d.version); }
    else { btn.textContent = '检查更新'; toast('升级失败：' + d.message, 10000); }
  };
  window.api.onUpdate((m) => {
    if (m.status === 'available') {
      btn.textContent = `升级到 v${m.newVersion}`;
      toast(`发现新版本 v${m.newVersion}${m.notes ? '：' + m.notes : ''}，点右上角升级。`, 10000);
    } else if (m.status === 'downloading') btn.textContent = `下载更新 ${m.percent}%`;
  });
}

// ---- 本地去字幕（v1.21.0）：本机 ffmpeg，不连 AutoDL ----
// 三模式：crop 裁切底部 / delogo 模糊涂抹（非 AI 重绘，可能留痕）/ blackbar 黑条。
// 先抽帧预览红框区域，处理后 addHistory 存新版，原片保留可对比回退。
let subNode = null, subBusy = false;
const SUB_MODE_LABEL = { crop: '裁切底部', delogo: '模糊涂抹', blackbar: '黑条遮盖', cloud: '云端去字幕（真真）' };
const SUB_CLOUD_LABEL = { 'volc-standard': '火山标准版', 'volc-high': '火山高精度版', ltx: 'LTX去字幕水印' };
function subMode() { const r = document.querySelector('input[name="subMode"]:checked'); return r ? r.value : 'delogo'; }
function subParams() {
  return { mode: subMode(),
    cropRatio: +$('#subCropRatio').value / 100,
    x: +$('#subX').value / 100, y: +$('#subY').value / 100,
    w: +$('#subW').value / 100, h: +$('#subH').value / 100,
    scaleBack: $('#subScaleBack').checked, cloudModel: $('#subCloudModel').value };
}
function renderSubBox() {
  const p = subParams(), box = $('#subBox');
  $('#subCropCtl').classList.toggle('hidden', p.mode !== 'crop');
  $('#subRectCtl').classList.toggle('hidden', p.mode === 'crop' || p.mode === 'cloud');
  $('#subCloudCtl').classList.toggle('hidden', p.mode !== 'cloud');
  $('#subBox').style.display = p.mode === 'cloud' ? 'none' : '';
  $('#subCropVal').textContent = $('#subCropRatio').value + '%';
  $('#subXVal').textContent = $('#subX').value + '%';
  $('#subYVal').textContent = $('#subY').value + '%';
  $('#subWVal').textContent = $('#subW').value + '%';
  $('#subHVal').textContent = $('#subH').value + '%';
  if (p.mode === 'crop') {
    box.style.left = '0%'; box.style.width = '100%';
    box.style.top = ((1 - p.cropRatio) * 100) + '%'; box.style.height = (p.cropRatio * 100) + '%';
  } else {
    box.style.left = (p.x * 100) + '%'; box.style.top = (p.y * 100) + '%';
    box.style.width = (Math.min(p.w, 1 - p.x) * 100) + '%';
    box.style.height = (Math.min(p.h, 1 - p.y) * 100) + '%';
  }
}
async function openSubtitlePanel(n) {
  if (!n.rel) { toast('本段还没有成片，先生成再去字幕'); return; }
  subNode = n;
  $('#subTitle').textContent = '本地去字幕 · ' + n.title;
  $('#subStatus').textContent = '抽预览帧中…';
  $('#subMeta').textContent = '';
  $('#subtitlePanel').classList.remove('hidden');
  renderSubBox();
  try {
    const r = await window.api.subtitlePreview({ rel: n.rel, title: n.title });
    if (subNode !== n) return;
    $('#subPreviewImg').src = await assetUrl(r.frameRel);
    $('#subMeta').textContent = `原片 ${r.width || '?'}×${r.height || '?'} · ${r.duration ? r.duration.toFixed(1) + '秒' : '时长未知'} · ${r.hasAudio ? '有音轨（保留）' : '无音轨'}`;
    $('#subStatus').textContent = '';
  } catch (e) {
    $('#subStatus').textContent = '';
    toast('去字幕预览失败：' + (e.message || e), 12000);
  }
}
async function runSubtitleRemove() {
  const n = subNode;
  if (!n || subBusy) return;
  const p = subParams();
  if (p.mode === 'cloud') {
    const price = p.cloudModel === 'ltx' ? '¥0.05/秒（5–20秒，14秒约¥0.70）' : '按源视频秒数计费（高精度更贵），提交前预估、实扣以 usage 为准';
    if (!(await askConfirm(`云端去字幕（${SUB_CLOUD_LABEL[p.cloudModel]}）要收费：${price}。原片会上传到真真，失败退款。确认提交？`))) return;
  }
  subBusy = true;
  $('#subRun').disabled = true;
  $('#subStatus').textContent = `处理中（${SUB_MODE_LABEL[p.mode]}，本机 ffmpeg）…`;
  taskStart(n, '本地去字幕');
  try {
    const r = p.mode === 'cloud'
      ? await window.api.subtitleCloud({ rel: n.rel, projectId: proj.id, title: n.title, nodeId: n.id, cloudModel: p.cloudModel })
      : await window.api.subtitleRemove({ rel: n.rel, projectId: proj.id, title: n.title, ...p });
    if (p.mode === 'cloud') recordLedger(n, 'success', r.usage, r.taskId, '', { model: 'zzai-subtitle-' + p.cloudModel, estimate: r.estimate ? r.estimate.amount : 0, nodeTitle: n.title + '（云端去字幕）' });
    addHistory(n, r.rel, { label: '去字幕·' + (p.mode === 'cloud' ? SUB_CLOUD_LABEL[p.cloudModel] : SUB_MODE_LABEL[p.mode]) });
    n.fileName = r.fileName || n.fileName;
    save(); await render();
    taskFinish(n, true, `去字幕完成 第${n.history[n.history.length - 1].ver}版`);
    $('#subtitlePanel').classList.add('hidden');
    toast(`去字幕完成（${SUB_MODE_LABEL[p.mode]}${r.usage && r.usage.amount != null ? '，实扣 ¥' + r.usage.amount : ''}），已存为第 ${n.history[n.history.length - 1].ver} 版并切为当前版，原片在历史里可对比回退`, 9000);
  } catch (e) {
    if (p.mode === 'cloud') recordLedger(n, 'failed', null, '', e.message, { model: 'zzai-subtitle-' + p.cloudModel, estimate: 0, nodeTitle: n.title + '（云端去字幕）' });
    taskFinish(n, false, '去字幕失败');
    toast('本地去字幕失败：' + (e.message || e), 12000);
  } finally {
    subBusy = false;
    $('#subRun').disabled = false;
    $('#subStatus').textContent = '';
  }
}
(function wireSubtitlePanel() {
  const close = () => { if (!subBusy) $('#subtitlePanel').classList.add('hidden'); };
  $('#subClose').addEventListener('click', close);
  $('#subCancel').addEventListener('click', close);
  $('#subRun').addEventListener('click', runSubtitleRemove);
  document.querySelectorAll('input[name="subMode"]').forEach(r => r.addEventListener('change', renderSubBox));
  ['subCropRatio', 'subX', 'subY', 'subW', 'subH'].forEach(id =>
    document.getElementById(id).addEventListener('input', renderSubBox));
  $('#subtitlePanel').addEventListener('pointerdown', (e) => { if (e.target.id === 'subtitlePanel') close(); });
})();

// ---- v1.25 方案1布局：底部分段条 / 左侧统计 / 右侧标题 / 顶栏下拉与搜索 ----
function renderChromePanels(n) {
  const segs = $('#bottomSegs'), stats = $('#sideStats'), title = $('#inspTitle');
  if (!proj) return;
  const vids = proj.nodes.filter(x => x.kind === 'video');
  if (segs) {
    segs.innerHTML = vids.map(v =>
      `<button class="segChip${v.rel ? ' done' : ''}${selId === v.id ? ' sel' : ''}" data-seg="${v.id}">${esc(v.title)}${v.rel ? ' ✓' : ''}</button>`).join('')
      || '<span style="color:#6b7280;font-size:12.5px">还没有视频段，导入全套包自动建段</span>';
    segs.querySelectorAll('[data-seg]').forEach(b => b.onclick = () => { const v = nodeById(b.dataset.seg); if (v) focusNode(v); });
  }
  if (stats) {
    const done = vids.filter(v => v.rel).length;
    stats.innerHTML = `<b>${esc(proj.name || '当前画布')}</b><br>节点 <span class="amber">${proj.nodes.length}</span> · 视频段 <span class="amber">${vids.length}</span><br>已生成 <span class="amber">${done}/${vids.length}</span> 段`;
  }
  if (title && n) title.innerHTML = `${esc(n.title)}<small>${KIND_LABEL[n.kind]}节点${n.kind === 'video' ? ' · ' + (modelOf(n).label) + ' · ' + (n.seconds || 14) + '秒' : ''}</small>`;
}
(function wireChrome125() {
  document.querySelectorAll('.ddBtn').forEach(btn => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const dd = btn.parentElement, was = dd.classList.contains('open');
    document.querySelectorAll('.dd.open').forEach(d => d.classList.remove('open'));
    if (!was) dd.classList.add('open');
  }));
  document.addEventListener('click', () => document.querySelectorAll('.dd.open').forEach(d => d.classList.remove('open')));
  document.querySelectorAll('.proxy').forEach(b => b.addEventListener('click', () => {
    const t = document.getElementById(b.dataset.target); if (t) t.click();
  }));
  const search = $('#nodeSearch');
  if (search) search.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !proj) return;
    const q = search.value.trim().toLowerCase(); if (!q) return;
    const hit = proj.nodes.find(n => (n.title || '').toLowerCase().includes(q));
    if (hit) focusNode(hit); else toast('没找到节点：' + search.value.trim());
  });
})();
