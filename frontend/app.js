// 开发/测试钩子：URL 追加 ?api=http://host:port 可显式指定后端基址（如独立冒烟沙箱）；缺省走原逻辑
const _apiOverride = new URLSearchParams(location.search).get('api');
// API 基址推导（2026-11-20 修复远程部署 Failed to fetch）：
// - 本机开发（localhost）→ http://localhost:8000（原行为不变）
// - 后端与前端同源（如经 8000 端口直接打开页面）→ 相对路径（原行为不变）
// - 远程访问（如 http://10.49.32.253:8123）→ 同主机 :8000。
//   原逻辑恒指 localhost:8000，远端浏览器会在【用户自己电脑】上找后端 → 连接拒绝 → Failed to fetch。
const API_BASE = _apiOverride
  || ((location.hostname === 'localhost' && location.port === '8000') ? ''
      : (location.hostname === 'localhost'
          ? 'http://localhost:8000'
          : `${location.protocol}//${location.hostname}:8000`));
const $ = id => document.getElementById(id);
let state = {
  ontologies: [], candidates: [], graphTab: 'schema',
  graphDataAll: null, graphExpanded: null, graphFilter: { kinds: null, origin: '', objectType: '' },
  currentOntology: null, editingId: null, filter: 'all', editorMode: 'form', formObjects: [],
  projects: [], currentProject: null,
  actions: [], currentAction: null, actionToken: null,
  logs: [], logSource: 'server',
  selectedIngestObject: null,
  instances: [], selectedInstance: null,
  ingestTab: 'object', allInstanceQ: '', allInstanceObjectFilter: '', instanceEditMode: false,
  expandedTreeNodes: new Set(['__root__']),
  llmSettings: {}, healthDetails: null,
  graphRefit: null, // 当前图谱视图的"适应画布"回调（drawGraph/drawTree 绘制时挂载，(animate)=>…）
  notifPage: 1, // V3.0 站内信列表页当前页（每页 30 条，2026-12-19）
};

const CLIENT_LOG_KEY = 'op_client_logs';
const LOG_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;

function clientLog(level, message, extra) {
  const entry = {
    ts: new Date().toISOString(),
    level: level.toUpperCase(),
    src: 'frontend',
    msg: message,
    url: location.href,
    ...(extra || {}),
  };
  let logs = JSON.parse(localStorage.getItem(CLIENT_LOG_KEY) || '[]');
  logs.unshift(entry);
  const cutoff = Date.now() - LOG_RETENTION_MS;
  logs = logs.filter(l => new Date(l.ts).getTime() > cutoff);
  localStorage.setItem(CLIENT_LOG_KEY, JSON.stringify(logs.slice(0, 2000)));
  if (level === 'error' || level === 'warning') {
    // 静默上报后端，不阻塞
    try {
      api('/api/client-logs', {
        method: 'POST',
        body: JSON.stringify({
          level: entry.level,
          message: entry.msg,
          stack: extra?.stack,
          url: entry.url,
          user_agent: navigator.userAgent,
        }),
        projectId: null,
      }).catch(() => {});
    } catch (e) { /* ignore */ }
  }
}

function getClientLogs() {
  const cutoff = Date.now() - LOG_RETENTION_MS;
  return JSON.parse(localStorage.getItem(CLIENT_LOG_KEY) || '[]')
    .filter(l => new Date(l.ts).getTime() > cutoff);
}

function clearClientLogs() {
  localStorage.removeItem(CLIENT_LOG_KEY);
  state.logs = [];
  renderLogs();
}

async function loadServerLogs() {
  state.logSource = 'server';
  $('logPanelTitle').textContent = '后端日志';
  try {
    const j = await api('/api/logs?days=2&limit=2000', { projectId: null, namespace: null });
    state.logs = j.data.items || [];
    renderLogs();
  } catch (e) { toast('加载后端日志失败: ' + e.message, 'err'); }
}

function loadClientLogs() {
  state.logSource = 'client';
  $('logPanelTitle').textContent = '本地日志';
  state.logs = getClientLogs();
  renderLogs();
}

function renderLogs() {
  const filter = ($('logFilter').value || '').toLowerCase();
  const level = $('logLevel').value;
  let items = state.logs || [];
  if (level !== 'ALL') items = items.filter(l => (l.level || '').toUpperCase() === level);
  if (filter) items = items.filter(l =>
    (l.msg || '').toLowerCase().includes(filter) ||
    (l.src || '').toLowerCase().includes(filter) ||
    (l.level || '').toLowerCase().includes(filter)
  );
  $('logCount').textContent = `共 ${items.length} 条`;
  if (!items.length) { $('logList').innerHTML = '<div class="text-slate-500">暂无日志</div>'; return; }
  $('logList').innerHTML = items.slice(0, 500).map(l => {
    const color = ({ ERROR: 'text-red-400', WARNING: 'text-amber-400', INFO: 'text-slate-300', DEBUG: 'text-slate-500' })[l.level] || 'text-slate-300';
    const ts = l.ts ? new Date(l.ts).toLocaleString() : '';
    const detail = JSON.stringify({ ...l, ts: undefined, msg: undefined }, null, 0).slice(1, -1);
    return `<div class="border-b border-slate-800 pb-1"><span class="text-slate-500">${esc(ts)}</span> <span class="${color} font-bold">${esc(l.level || '')}</span> <span class="text-slate-400">[${esc(l.src || '')}]</span> ${esc(l.msg || '')}<div class="text-slate-600 pl-4">${esc(detail)}</div></div>`;
  }).join('');
}

function _currentProjectId() {
  return state.currentProject?.id || localStorage.getItem('op_currentProject') || 'default';
}

async function api(path, opts = {}) {
  const start = performance.now();
  const isForm = opts.body instanceof FormData;
  const headers = isForm ? {} : { 'Content-Type': 'application/json' };
  const sep = path.includes('?') ? '&' : '?';
  const projectId = opts.projectId ?? _currentProjectId();
  // 默认作用域 = 项目级（不注入 namespace）；如需项目内空间过滤由调用方显式传 namespace
  const namespace = opts.namespace ?? null;
  let url = API_BASE + path + sep + 'project_id=' + encodeURIComponent(projectId);
  if (namespace) url += '&namespace=' + encodeURIComponent(namespace);
  clientLog('info', `API ${opts.method || 'GET'} ${path}`, { project_id: projectId, namespace });
  try {
    // V2-05：httpOnly Cookie 会话（跨域须 credentials:include）；Bearer 由后端兼容 API 客户端
    const r = await fetch(url, { headers, credentials: 'include', ...opts });
    const j = await r.json().catch(() => ({}));
    const elapsed = Math.round(performance.now() - start);
    if (!r.ok) {
      clientLog('error', `API ${opts.method || 'GET'} ${path} failed`, { status: r.status, message: j.error?.message, elapsed_ms: elapsed });
      if (r.status === 401 && !opts.skipAuthRedirect) showLogin('登录状态已失效，请重新登录');
      const err = new Error(j.error?.message || `HTTP ${r.status}`);
      err.status = r.status;
      err.code = j.error?.code || null;
      err.details = j.error?.details || null; // 2.2：保留后端 details（如 violations 明细）
      // GAP-02：后端返回通俗解释＋修复建议时替换 e.message（各调用点
      // toast('...: ' + e.message) 零侵入受益）；原文保留在 err.rawMessage。
      if (j.error?.message_zh) {
        err.rawMessage = j.error.message || null;
        err.message_zh = j.error.message_zh;
        err.suggestion = j.error.suggestion || null;
        const parts = [j.error.message_zh];
        if (err.suggestion) parts.push('建议：' + err.suggestion);
        if (j.error.message) parts.push('（原始信息）' + j.error.message);
        err.message = parts.join('\n');
      }
      throw err;
    }
    clientLog('info', `API ${opts.method || 'GET'} ${path} ok`, { status: r.status, elapsed_ms: elapsed });
    return j;
  } catch (e) {
    clientLog('error', `API ${opts.method || 'GET'} ${path} exception`, { message: e.message, stack: e.stack });
    throw e;
  }
}

async function checkHealth() {
  try {
    const h = await api('/health', { projectId: null, namespace: null });
    const ok = h.data?.status === 'ok';
    $('healthDot').className = 'w-2 h-2 rounded-full ' + (ok ? 'bg-emerald-400' : 'bg-amber-400');
    $('healthText').textContent = ok ? '后端健康' : '降级运行';
    $('ver').textContent = 'v' + (h.data?.version || '?');
    state.healthDetails = h.data || {};
    renderHealthDetails();
    if (!ok) clientLog('info', 'health degraded: optional dependencies unavailable', state.healthDetails.dependencies);
  } catch (e) {
    $('healthDot').className = 'w-2 h-2 rounded-full bg-red-500';
    $('healthText').textContent = '后端不可达';
    state.healthDetails = null;
    clientLog('error', 'health check failed', { message: e.message });
  }
}

function renderHealthDetails() {
  const box = $('healthDetails');
  if (!box) return;
  if (!state.healthDetails) {
    box.innerHTML = '<div class="text-red-400">后端不可达</div>';
    return;
  }
  const deps = state.healthDetails.dependencies || {};
  const rows = Object.entries(deps).map(([k, v]) => {
    const color = v === 'healthy' ? 'text-emerald-400' : 'text-amber-400';
    return '<div class="flex justify-between"><span>' + k + '</span><span class="' + color + '">' + v + '</span></div>';
  }).join('');
  box.innerHTML = '<div class="font-medium mb-2">可选依赖状态</div>' + rows +
    '<div class="mt-2 text-slate-500">Jena/Neo4j/Postgres 未启动时，后端会自动降级到本地 JSONL/文件存储，核心功能仍可运行。</div>';
}

function toggleHealthDetails() {
  const box = $('healthDetails');
  if (!box) return;
  box.classList.toggle('hidden');
  if (!box.classList.contains('hidden')) renderHealthDetails();
}

// ---- 所属部门（顶层隔离维度：项目归属部门，顶栏按部门筛选项目空间） ----
const DEPARTMENT_DEFAULT = '默认部门';

function departmentOf(p) {
  return (p && p.department && String(p.department).trim()) || DEPARTMENT_DEFAULT;
}

function _currentDepartment() {
  return localStorage.getItem('op_currentDepartment') || '';  // 空 = 全部部门
}

function filteredProjects() {
  const dept = _currentDepartment();
  const list = state.projects || [];
  return dept ? list.filter(p => departmentOf(p) === dept) : list;
}

function allDepartments() {
  const set = new Set([DEPARTMENT_DEFAULT]);
  (state.projects || []).forEach(p => set.add(departmentOf(p)));
  (homeProjects || []).forEach(p => set.add(departmentOf(p)));  // 含归档项目
  const arr = [...set];
  arr.sort((a, b) => (a === DEPARTMENT_DEFAULT ? -1 : b === DEPARTMENT_DEFAULT ? 1 : a.localeCompare(b, 'zh')));
  return arr;
}

function renderDepartmentSelector() {
  const sel = $('departmentSelect');
  if (!sel) return;
  // HF-15：部门是服务端隔离边界（非 admin 仅见本部门项目）。前端同口径收口：
  // 非 admin 且有部门的用户不再提供「全部部门」选项（防止误以为能跨部门切换；
  // 服务端列表本就只返回本部门项目，跨部门项目即使选中也是空集）。
  const me = _meUser();
  const isAdminUser = !me || me.role === 'admin';
  const myDept = (me?.department || '').trim();
  const lockedToDept = !isAdminUser && myDept;
  if (lockedToDept && _currentDepartment() !== myDept) {
    localStorage.setItem('op_currentDepartment', myDept);
  }
  const current = _currentDepartment();
  const opts = [];
  if (!lockedToDept) opts.push('<option value="">全部部门</option>');
  opts.push(...allDepartments().map(d =>
    '<option value="' + esc(d) + '" ' + (d === current ? 'selected' : '') + '>' + esc(d) + '</option>'));
  sel.innerHTML = opts.join('');
}

// 部门筛选生效：当前项目不属于所选部门时自动切到该部门第一个项目
async function applyDepartmentFilter() {
  const dept = _currentDepartment();
  const list = filteredProjects();
  if (dept && list.length) {
    const currentId = state.currentProject ? state.currentProject.id : null;
    if (!currentId || !list.some(p => p.id === currentId)) {
      await setProject(list[0].id);
      return;
    }
  }
  renderProjectSelector();
}

async function setDepartment(dept) {
  localStorage.setItem('op_currentDepartment', dept || '');
  renderDepartmentSelector();
  await applyDepartmentFilter();
  renderContextLabel();
  // 首页可见时同步刷新总览（项目表/统计按部门过滤）
  const homeEl = $('home');
  if (homeEl && !homeEl.classList.contains('hidden')) await loadHome();
}

async function loadProjects() {
  try {
    const j = await api('/api/projects?page=1&pageSize=100', { namespace: null });
    // 归档项目不进顶部选择器（首页管理区可恢复/删除）
    state.projects = (j.data.items || []).filter(p => (p.status || 'active') !== 'archived');
    const savedId = localStorage.getItem('op_currentProject');
    if (!state.currentProject && state.projects.length) {
      // GAP-07：本地无记录时优先服务端「当前身份最近使用的项目」（新设备续接上下文），再退回第一个项目
      const serverDef = (j.data && j.data.default_project) || '';
      state.currentProject = state.projects.find(p => p.id === savedId)
        || (serverDef ? state.projects.find(p => p.id === serverDef) : null)
        || state.projects[0];
      localStorage.setItem('op_currentProject', state.currentProject.id);
    }
    applyProjectRoleGate(); // V2 P2-3：boot 路径设置 currentProject 后应用项目角色门控
    renderDepartmentSelector();
    await applyDepartmentFilter();
  } catch (e) { toast('加载项目失败: ' + e.message, 'err'); }
}

function renderProjectSelector() {
  const sel = $('projectSelect');
  if (!sel) return;
  const current = _currentProjectId();
  const items = filteredProjects();
  sel.innerHTML = '<option value="">选择项目</option>' +
    items.map(p => '<option value="' + p.id + '" ' + (p.id === current ? 'selected' : '') + '>' + esc(p.name) + '</option>').join('');
  renderContextLabel();
}

function renderContextLabel() {
  const label = $('currentProjectLabel');
  if (!label) return;
  const current = _currentProjectId();
  const p = state.projects.find(x => x.id === current);
  const projectName = p ? p.name : (current === 'default' ? '默认项目' : current);
  const dept = _currentDepartment();
  label.textContent = (dept ? dept + ' / ' : '') + projectName;
  label.title = (dept ? '部门: ' + dept + '\n' : '') + '项目: ' + projectName;
}

async function setProject(id) {
  if (!id) return;
  const p = state.projects.find(x => x.id === id);
  if (!p) return;
  state.currentProject = p;
  localStorage.setItem('op_currentProject', id);
  renderProjectSelector();
  applyProjectRoleGate(); // V2 P2-3：项目内角色门控随切项目生效
  state.currentOntology = null;
  // 清空 ontology 选择器，避免旧项目选中的本体 ID 残留到新项目
  ['ingestOntology', 'graphOntology', 'inferOntology'].forEach(selId => {
    const sel = $(selId);
    if (sel) sel.innerHTML = '';
  });
  // 清空推理页两行下拉的残留选择（实例/属性属于旧项目数据）
  if (impactInstanceLS) impactInstanceLS.setValue('');
  if (impactAttributeLS) impactAttributeLS.setValue('');
  impactInstances = [];
  await loadOntologies();
  await loadActions();
  await refreshActiveTabAfterScopeChange();
  taskPanelReset(); // GAP-11：任务面板跟随项目作用域
  toast('已切换到项目：' + p.name, 'ok');
}

// 切换项目/部门后，按当前活动页签同步刷新数据，
// 避免顶栏作用域已变、页面内容仍是旧项目数据（如实例列表/图谱/统计）
async function refreshActiveTabAfterScopeChange() {
  const tab = _lastTab || 'home';
  try {
    if (tab === 'ingest') {
      renderIngestTarget();
      await Promise.all([loadInstances(), loadCandidates()]);
    } else if (tab === 'graph') {
      await loadGraph();
    } else if (tab === 'inference') {
      loadInferenceEngine();
      loadShaclEngine();
      await loadInference();
    } else if (tab === 'home') {
      await loadHome();
    } else if (tab === 'orchestration') {
      await loadOrchestration();
    } else if (tab === 'alignment') {
      await Promise.all([alignLoadDecls(), alignDetect()]);
    }
    // modeling 已由 setProject 内的 loadOntologies() 刷新
  } catch (e) {
    // 各 loader 自身已有 toast 报错；这里兜底防止切换流程中断
  }
}

async function createProject(name) {
  const n = name || prompt('请输入项目名称');
  if (!n?.trim()) return;
  try {
    const j = await api('/api/projects', { method: 'POST', body: JSON.stringify({ name: n.trim() }) });
    state.currentProject = j.data;
    localStorage.setItem('op_currentProject', j.data.id);
    await loadProjects();
    if (!name) toast('项目已创建', 'ok');
  } catch (e) { if (!name) toast('创建项目失败: ' + e.message, 'err'); throw e; }
}

// ---- GAP-13 示例项目一条龙：一键创建含示例本体＋示例实例的项目 ----
async function createSeedProject() {
  const name = '示例项目-' + new Date().toISOString().slice(5, 16).replace(/[T:]/g, '');
  try {
    await createProject(name); // 建项目并设为当前项目
    const j = await api('/api/projects/' + state.currentProject.id + '/seed-example', { method: 'POST', projectId: null, namespace: null });
    toast('示例项目已创建：本体「' + (j.data.ontology_name || '') + '」＋ ' + j.data.instances + ' 条示例实例（草稿，可在建模页确认后发布）', 'ok');
    await loadHome();
    await loadOntologies();
    const o = state.ontologies.find(x => x.id === j.data.ontology_id);
    if (o) selectOntology(o);
    switchTab('modeling');
  } catch (e) { toast('创建示例项目失败: ' + e.message, 'err'); }
}

async function seedProjectExample(id) {
  try {
    const j = await api('/api/projects/' + id + '/seed-example', { method: 'POST', projectId: null, namespace: null });
    toast('已填充示例：本体「' + (j.data.ontology_name || '') + '」＋ ' + j.data.instances + ' 条示例实例', 'ok');
    await loadHome();
    if (state.currentProject && state.currentProject.id === id) await loadOntologies();
  } catch (e) { toast('填充示例失败: ' + e.message, 'err'); }
}

// ---- 首页：项目总览与项目管理 ----
let homeProjects = [];

function escAttr(s) { return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"); }

function fmtSize(n) {
  if (n == null) return '-';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

async function loadHome() {
  try {
    const dept = _currentDepartment();
    const qs = dept ? '&department=' + encodeURIComponent(dept) : '';
    const j = await api('/api/projects?with_stats=true&pageSize=100' + qs, { projectId: null, namespace: null });
    homeProjects = j.data.items || [];
    renderHomeStats();
    renderProjects();
  } catch (e) { toast('加载项目列表失败: ' + e.message, 'err'); }
}

async function saveProjectDepartment(id, value) {
  const dept = (value || '').trim() || DEPARTMENT_DEFAULT;
  try {
    await api('/api/projects/' + id, { method: 'PUT', body: JSON.stringify({ department: dept }), projectId: null, namespace: null });
    toast('项目部门已更新为「' + dept + '」', 'ok');
    await loadProjects();   // 内部按当前部门筛选，必要时自动切换项目
    await loadHome();
  } catch (e) {
    toast('更新部门失败: ' + e.message, 'err');
    await loadHome();
  }
}

function renderHomeStats() {
  const active = homeProjects.filter(p => (p.status || 'active') !== 'archived');
  const archived = homeProjects.length - active.length;
  $('homeStatProjects').textContent = homeProjects.length;
  $('homeStatProjectsSub').textContent = active.length + ' 进行中 · ' + archived + ' 已归档';
  // 项目级统计（已按部门筛选）：汇总所选部门范围内各项目
  $('homeStatOntologies').textContent = homeProjects.reduce((s, p) => s + ((p.stats && p.stats.ontology_count) || 0), 0);
  $('homeStatInstances').textContent = homeProjects.reduce((s, p) => s + ((p.stats && p.stats.instance_count) || 0), 0);
  $('homeStatMcp').textContent = homeProjects.filter(p => p.mcp_published).length;
  const ontoSub = $('homeStatOntologiesSub');
  const instSub = $('homeStatInstancesSub');
  if (ontoSub) ontoSub.textContent = '项目内本体模型数量';
  if (instSub) instSub.textContent = '归化入库后的实例';
  renderOnboardingWizard();
}

// ---- GAP-08：ITBP 五步新手引导（首次进入展示；每步可跳转；进度按当前项目实况） ----
const ONBOARD_KEY = 'op_wizard_seen';
function _wzCurrentStats() {
  const id = _currentProjectId();
  const p = homeProjects.find(x => x.id === id) || state.projects.find(x => x.id === id) || {};
  const st = p.stats || {};
  return { onto: st.ontology_count || 0, inst: st.instance_count || 0, mcp: !!p.mcp_published };
}
const ONBOARD_STEPS = [
  { title: '选定项目', desc: '顶部栏或下方项目管理中创建/选择要开展业务的项目', tab: 'home', done: () => !!_currentProjectId() },
  { title: '建模或用模板', desc: '建模页从 AI 文档/文本生成本体，或选用本地模板起步', tab: 'modeling', done: () => _wzCurrentStats().onto > 0 },
  { title: '导入数据', desc: '实例导入页上传表格（CSV/Excel）或粘贴数据，归化入库', tab: 'ingest', done: () => _wzCurrentStats().inst > 0 },
  { title: '发布 MCP', desc: 'MCP 页将本体发布为 MCP 服务，生成可调用端点', tab: 'mcp', done: () => _wzCurrentStats().mcp },
  { title: 'AI 平台调用', desc: '把 MCP 连接配置复制到 AI 平台（如 CodeBuddy）自然语言查询', tab: 'mcp', done: () => _wzCurrentStats().mcp },
];
function renderOnboardingWizard() {
  const box = $('onboardingWizard');
  if (!box) return;
  const stepsBox = $('wzSteps');
  if (stepsBox) {
    stepsBox.innerHTML = ONBOARD_STEPS.map((s, i) => {
      let ok = false;
      try { ok = !!s.done(); } catch (e) {}
      return '<div class="rounded-lg border p-3 ' + (ok ? 'border-emerald-500/40 bg-emerald-500/10' : 'border-slate-700/60 bg-slate-900/40') + '">' +
        '<div class="flex items-center gap-2 mb-1">' +
        '<span class="w-5 h-5 rounded-full flex items-center justify-center text-xs font-semibold ' + (ok ? 'bg-emerald-500 text-slate-950' : 'bg-slate-700 text-slate-300') + '">' + (ok ? '✓' : (i + 1)) + '</span>' +
        '<span class="text-sm font-medium">' + esc(s.title) + '</span>' +
        '</div>' +
        '<div class="text-xs text-slate-400 leading-relaxed mb-2">' + esc(s.desc) + '</div>' +
        '<button class="btn secondary" style="padding:2px 8px;font-size:12px" type="button" onclick="wzGoTo(' + (i + 1) + ')">前往 →</button>' +
        '</div>';
    }).join('');
  }
  const doneCount = ONBOARD_STEPS.filter(s => { try { return !!s.done(); } catch (e) { return false; } }).length;
  const pt = $('wzProgressText');
  if (pt) pt.textContent = '进度 ' + doneCount + ' / ' + ONBOARD_STEPS.length;
}
function showOnboardingWizard(force) {
  const box = $('onboardingWizard');
  if (!box) return;
  if (!force) { try { if (localStorage.getItem(ONBOARD_KEY)) return; } catch (e) {} }
  box.classList.remove('hidden');
  renderOnboardingWizard();
}
function closeOnboardingWizard() {
  try { localStorage.setItem(ONBOARD_KEY, '1'); } catch (e) {}
  const box = $('onboardingWizard');
  if (box) box.classList.add('hidden');
}
function wzGoTo(n) {
  const s = ONBOARD_STEPS[n - 1];
  if (!s) return;
  if (s.tab === 'home') {
    const sel = $('projectSelect');
    if (sel) { sel.scrollIntoView({ behavior: 'smooth', block: 'center' }); sel.focus(); }
    return;
  }
  switchTab(s.tab);
}

function renderProjects() {
  const filter = $('projectFilter') ? $('projectFilter').value : 'all';
  const items = homeProjects.filter(p => {
    const st = p.status || 'active';
    if (filter === 'active') return st !== 'archived';
    if (filter === 'archived') return st === 'archived';
    return true;
  });
  const tb = $('projectTableBody');
  if (!tb) return;
  if (!items.length) {
    // GAP-08：空态给新手引导入口
    tb.innerHTML = '<tr><td colspan="11" class="p-3 text-center text-slate-500">暂无项目 — <button class="btn secondary" style="padding:2px 8px;font-size:12px" type="button" onclick="showOnboardingWizard(true)">查看新手引导</button> 或点上方「＋ 新建项目」，也可 <button class="btn secondary" style="padding:2px 8px;font-size:12px" type="button" onclick="createSeedProject()">一键创建示例项目</button></td></tr>';
    return;
  }
  tb.innerHTML = items.map(p => {
    const st = p.status || 'active';
    const archived = st === 'archived';
    const stats = p.stats || {};
    const badge = archived ? '<span class="badge draft">已归档</span>' : '<span class="badge active">进行中</span>';
    const isDefault = p.id === 'default' || p.id === '_shared';
    // V2 my_role 按钮矩阵：viewer=只读进入 / editor=可建模（填充示例）/ project_admin=全权（归档/恢复/删除/成员管理）
    const rank = ({ viewer: 1, editor: 2, project_admin: 3 }[p.my_role] || 0);
    const isAdmin = !isDefault && rank >= 3;
    const isEditor = !isDefault && rank >= 2;
    const btn = (cls, label, onclick) => '<button class="btn ' + cls + '" style="padding:2px 8px;font-size:12px" onclick="' + onclick + '">' + label + '</button>';
    const acts = [btn('secondary', '进入', "enterProject('" + p.id + "')")];
    if (isEditor && !archived && !(stats.ontology_count > 0)) acts.push(btn('secondary', '填充示例', "seedProjectExample('" + p.id + "')"));
    if (isAdmin) {
      if (archived) acts.push(btn('secondary', '恢复', "restoreProject('" + p.id + "', '" + escAttr(p.name) + "')"));
      else acts.push(btn('secondary', '归档', "archiveProject('" + p.id + "', '" + escAttr(p.name) + "')"));
      if (!archived) acts.push(btn('secondary', '管理', "toggleProjectManage('" + p.id + "')"));
      acts.push(btn('danger', '删除', "deleteProjectRow('" + p.id + "', '" + escAttr(p.name) + "')"));
    }
    return '<tr class="border-b border-slate-700/40 hover:bg-slate-800/30">' +
      '<td class="p-2">' + esc(p.name) + (p.description ? '<div class="text-xs text-slate-500">' + esc(p.description) + '</div>' : '') + '</td>' +
      '<td class="p-2 font-mono text-xs text-slate-500 whitespace-nowrap">' + esc(p.id.slice(0, 8)) + '…' + copyIcon(p.id, '项目ID') + '</td>' +
      '<td class="p-2"><input class="bg-transparent border border-slate-700/60 rounded px-1 py-0.5 text-xs text-slate-300 w-24 focus:border-blue-500/60 focus:outline-none" value="' + esc(departmentOf(p)) + '" title="所属部门（点击修改）" onchange="saveProjectDepartment(\'' + p.id + '\', this.value)" /></td>' +
      '<td class="p-2">' + badge + '</td>' +
      '<td class="p-2">' + projectVisBadge(p) + '</td>' +
      '<td class="p-2">' + (stats.ontology_count != null ? stats.ontology_count : '-') + '</td>' +
      '<td class="p-2">' + (stats.instance_count != null ? stats.instance_count : '-') + '</td>' +
      '<td class="p-2">' + (p.mcp_published ? '<span class="text-emerald-400">● 在线</span>' : '<span class="text-slate-500">未发布</span>') + '</td>' +
      '<td class="p-2 text-xs text-slate-400">' + fmtSize(stats.data_size) + (stats.size_kind === 'archive' ? '（压缩）' : '') + '</td>' +
      '<td class="p-2 text-xs text-slate-400 whitespace-nowrap">' + (p.created_at ? new Date(p.created_at).toLocaleDateString() : '-') + '</td>' +
      '<td class="p-2 whitespace-nowrap">' + acts.join(' ') + '</td>' +
      '</tr>' + (isAdmin ? renderProjectManageRow(p) : '');
  }).join('');
}

// —— V2 项目可见性 / 成员管理（方案 §P2 前端：可见性表单 + 成员面板 + my_role 按钮矩阵）——
const PROJECT_VIS_LABELS = { private: '私有', department: '部门', company: '全员' };
const PROJECT_ROLE_LABELS = { project_admin: '管理员', editor: '编辑', viewer: '查看' };

function projectVisBadge(p) {
  const vis = p.visibility || 'legacy';
  if (!p.visibility_confirmed) {
    return '<span class="badge draft" title="旧项目未确认可见性，按部门口径双跑">旧项目(未确认)</span>';
  }
  const cls = vis === 'company' ? 'active' : (vis === 'department' ? 'shared' : 'draft');
  const tip = { private: '仅成员可见（owner=管理员）', department: '本部门全员可见，读写按项目内角色', company: '全平台全员只读' }[vis] || '';
  return '<span class="badge ' + cls + '" title="' + esc(tip) + '">' + esc(PROJECT_VIS_LABELS[vis] || vis) + '</span>';
}

function renderProjectManageRow(p) {
  const id = p.id;
  const vis = p.visibility || 'private';
  const isPrivate = p.visibility_confirmed && vis === 'private';
  const members = p.members || [];
  const owner = p.owner || p.created_by || '';
  const btn2 = (cls, label, onclick) => '<button class="btn ' + cls + '" style="padding:2px 8px;font-size:12px" onclick="' + onclick + '">' + label + '</button>';
  const memberRows = members.map(m => {
    const u = (typeof m === 'string') ? m : (m.user || '');
    const r = (typeof m === 'object' && m) ? (m.role || 'viewer') : 'viewer';
    const by = (typeof m === 'object' && m) ? (m.added_by || '') : '';
    const at = (typeof m === 'object' && m) ? (m.added_at || '') : '';
    const meta = [by, at ? new Date(at).toLocaleDateString() : ''].filter(Boolean).join(' · ');
    return '<div class="flex items-center gap-2">' +
      '<span class="font-mono text-slate-200">' + esc(u) +
      (u === owner ? ' <span class="text-amber-300">★owner</span>' : '') + '</span>' +
      '<span class="badge draft">' + esc(PROJECT_ROLE_LABELS[r] || r) + '</span>' +
      (meta ? '<span class="text-slate-500 text-xs">' + esc(meta) + '</span>' : '') +
      (u !== owner ? btn2('danger', '移除', "removeProjectMember('" + id + "','" + escAttr(u) + "')") : '') + '</div>';
  }).join('');
  const deptVal = (p.department && p.department !== DEPARTMENT_DEFAULT) ? escAttr(p.department) : '';
  return '<tr id="manageRow_' + id + '" class="hidden">' +
    '<td colspan="11" class="p-2 bg-slate-900/50 border-b border-slate-700/40">' +
    '<div class="text-xs text-slate-300 font-medium mb-2">项目管理 · ' + esc(p.name) +
    ' <span class="text-slate-500 font-normal">（我的角色：' + esc(PROJECT_ROLE_LABELS[p.my_role] || p.my_role || '—') + '）</span></div>' +
    '<div class="flex items-center gap-2 flex-wrap mb-2"><span class="text-slate-400">可见性</span>' +
    '<select id="pmVis_' + id + '" class="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs">' +
    '<option value="private"' + (vis === 'private' ? ' selected' : '') + '>私有（仅成员）</option>' +
    '<option value="department"' + (vis === 'department' ? ' selected' : '') + '>部门</option>' +
    '<option value="company"' + (vis === 'company' ? ' selected' : '') + '>全员（只读）</option></select>' +
    '<input id="pmDept_' + id + '" class="w-40 bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs" placeholder="部门（部门级必填且非默认）" value="' + deptVal + '" />' +
    btn2('secondary', '保存可见性', "saveProjectVisibility('" + id + "')") + '</div>' +
    (isPrivate ? (
      '<div class="text-slate-400 mb-1">成员名单（仅私有项目可显式指派）</div>' +
      '<div class="space-y-1 mb-2 max-h-40 overflow-auto pr-1">' + (memberRows || '<div class="text-slate-600">暂无成员（owner 外）</div>') + '</div>' +
      '<div class="flex items-center gap-2 flex-wrap mb-2">' +
      '<input id="pmNewUser_' + id + '" class="w-36 bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs" placeholder="用户名" />' +
      '<select id="pmNewRole_' + id + '" class="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs">' +
      '<option value="viewer">查看</option><option value="editor" selected>编辑</option><option value="project_admin">管理员</option></select>' +
      btn2('secondary', '添加成员', "addProjectMember('" + id + "')") + '</div>' +
      '<div class="flex items-center gap-2 flex-wrap"><span class="text-slate-400">移交 Owner</span>' +
      '<input id="pmNewOwner_' + id + '" class="w-36 bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs" placeholder="目标用户名（须已存在）" />' +
      btn2('secondary', '移交（原 owner 降为编辑）', "transferProjectOwner('" + id + "')") + '</div>'
    ) : '<div class="text-slate-500">创建者（管理员）：' + esc(owner || '—') + '；' +
      (vis === 'company'
        ? '全员级=全平台用户自动只读，无添加/移除入口。'
        : (vis === 'department'
          ? '部门级=本部门用户可见（读写按项目内角色），范围外用户只读，无添加/移除入口。'
          : '旧项目未确认可见性，按部门口径双跑中，无添加/移除入口。')) +
      '需显式成员名单请改回「私有」。</div>') +
    '</td></tr>';
}

function toggleProjectManage(id) {
  const row = $('manageRow_' + id);
  if (row) row.classList.toggle('hidden');
}

async function saveProjectVisibility(id) {
  const vis = ($('pmVis_' + id) && $('pmVis_' + id).value) || 'private';
  const deptRaw = ($('pmDept_' + id) && $('pmDept_' + id).value || '').trim();
  if (vis === 'department' && (!deptRaw || deptRaw === DEPARTMENT_DEFAULT)) { toast('部门级项目必须指定非默认部门', 'err'); return; }
  const body = { visibility: vis };
  if (vis === 'department' && deptRaw) body.department = deptRaw;
  try {
    const j = await api('/api/projects/' + id, { method: 'PATCH', body: JSON.stringify(body), projectId: null, namespace: null });
    if (j && j.ok === false) { toast(j.error || '保存失败', 'err'); return; }
    toast('可见性已保存为「' + PROJECT_VIS_LABELS[vis] + '」', 'ok');
    await afterProjectStateChange();
  } catch (e) { toast('保存失败: ' + e.message, 'err'); }
}

async function addProjectMember(id) {
  const username = (($('pmNewUser_' + id) && $('pmNewUser_' + id).value) || '').trim();
  const role = ($('pmNewRole_' + id) && $('pmNewRole_' + id).value) || 'viewer';
  if (!username) { toast('请填写用户名', 'err'); return; }
  try {
    const j = await api('/api/projects/' + id + '/members', { method: 'POST', body: JSON.stringify({ username, role }), projectId: null, namespace: null });
    if (j && j.ok === false) { toast(j.error || '添加失败', 'err'); return; }
    toast('已添加 ' + username + '（' + PROJECT_ROLE_LABELS[role] + '）', 'ok');
    await afterProjectStateChange();
  } catch (e) { toast('添加失败: ' + e.message, 'err'); }
}

async function removeProjectMember(id, username) {
  if (!confirm('确认将 ' + username + ' 移出项目？')) return;
  try {
    const j = await api('/api/projects/' + id + '/members/' + encodeURIComponent(username), { method: 'DELETE', projectId: null, namespace: null });
    if (j && j.ok === false) { toast(j.error || '移除失败', 'err'); return; }
    toast('已移除 ' + username, 'ok');
    await afterProjectStateChange();
  } catch (e) { toast('移除失败: ' + e.message, 'err'); }
}

async function transferProjectOwner(id) {
  const username = (($('pmNewOwner_' + id) && $('pmNewOwner_' + id).value) || '').trim();
  if (!username) { toast('请填写目标用户名', 'err'); return; }
  if (!confirm('确认将项目 Owner 移交给 ' + username + '？（原 owner 降为编辑）')) return;
  try {
    const j = await api('/api/projects/' + id + '/owner', { method: 'PATCH', body: JSON.stringify({ username }), projectId: null, namespace: null });
    if (j && j.ok === false) { toast(j.error || '移交失败', 'err'); return; }
    toast('Owner 已移交给 ' + username, 'ok');
    await afterProjectStateChange();
  } catch (e) { toast('移交失败: ' + e.message, 'err'); }
}

function toggleProjectForm(show) {
  const box = $('projectForm');
  const willShow = show != null ? show : box.classList.contains('hidden');
  box.classList.toggle('hidden', !willShow);
  if (willShow) $('newProjectName').focus();
}

async function submitNewProject() {
  const name = $('newProjectName').value.trim();
  if (!name) { toast('项目名称不能为空', 'err'); return; }
  const desc = $('newProjectDesc').value.trim();
  const dept = ($('newProjectDepartment') ? $('newProjectDepartment').value : '').trim();
  const vis = ($('newProjectVisibility') && $('newProjectVisibility').value) || 'private';
  if (vis === 'department' && (!dept || dept === DEPARTMENT_DEFAULT)) {
    toast('部门级项目必须填写非默认部门', 'err');
    return;
  }
  try {
    const j = await api('/api/projects', { method: 'POST', body: JSON.stringify({ name, description: desc, department: dept || undefined, visibility: vis }), projectId: null, namespace: null });
    $('newProjectName').value = '';
    $('newProjectDesc').value = '';
    if ($('newProjectDepartment')) $('newProjectDepartment').value = '';
    if ($('newProjectVisibility')) $('newProjectVisibility').value = 'private';
    toggleProjectForm(false);
    toast('项目「' + name + '」已创建', 'ok');
    // 若新项目部门与当前筛选不一致，同步筛选器，避免新项目在下拉中“消失”
    if (departmentOf(j.data) !== DEPARTMENT_DEFAULT && _currentDepartment() !== departmentOf(j.data)) {
      localStorage.setItem('op_currentDepartment', departmentOf(j.data));
      renderDepartmentSelector();
    }
    await loadProjects();
    await setProject(j.data.id);
    await loadHome();
  } catch (e) { toast('创建失败: ' + e.message, 'err'); }
}

async function enterProject(id) {
  const p = homeProjects.find(x => x.id === id);
  if (!p) return;
  if ((p.status || 'active') === 'archived') { toast('该项目已归档，请先「恢复」后再进入', 'err'); return; }
  if (!state.projects.some(x => x.id === id)) await loadProjects();
  if (!state.projects.some(x => x.id === id)) { toast('项目不在进行中列表中', 'err'); return; }
  await setProject(id);
  switchTab('modeling');
}

async function archiveProject(id, name) {
  const ok = confirm('归档项目「' + name + '」？\n\n归档后：\n· 项目只保留索引（本体清单与计数），仍显示在首页\n· 本体定义、实例等重数据压缩为归档包，释放磁盘空间\n· 从顶部项目选择器移除，MCP 发布状态自动下线\n\n可随时「恢复」，数据完整还原。');
  if (!ok) return;
  try {
    const j = await api('/api/projects/' + id + '/archive', { method: 'POST', body: '{}', projectId: null, namespace: null });
    const info = (j.data && j.data.archive_info) || {};
    let msg = '项目已归档';
    if (info.original_size) {
      const saved = Math.max(0, Math.round(100 - info.archive_size / info.original_size * 100));
      msg += '：' + fmtSize(info.original_size) + ' → ' + fmtSize(info.archive_size) + '（节省约 ' + saved + '% 空间）';
    }
    toast(msg, 'ok', 6000);
    await afterProjectStateChange();
  } catch (e) { toast('归档失败: ' + e.message, 'err'); }
}

async function restoreProject(id, name) {
  try {
    await api('/api/projects/' + id + '/restore', { method: 'POST', body: '{}', projectId: null, namespace: null });
    toast('项目「' + name + '」已恢复', 'ok');
    await afterProjectStateChange();
  } catch (e) { toast('恢复失败: ' + e.message, 'err'); }
}

async function deleteProjectRow(id, name) {
  const ok = confirm('删除项目「' + name + '」？\n\n此操作不可恢复，将级联清理：\n· 该项目全部本体模型、实例、候选、动作记录\n· MCP 发布状态（自动下线）\n· 压缩归档包（若已归档）\n\n如只想释放空间，建议「归档」而非「删除」。');
  if (!ok) return;
  try {
    await api('/api/projects/' + id, { method: 'DELETE', projectId: null, namespace: null });
    toast('项目已删除', 'ok');
    await afterProjectStateChange();
  } catch (e) { toast('删除失败: ' + e.message, 'err'); }
}

// 项目状态变化（新建/归档/恢复/删除）后的统一刷新：
// 首页重渲染；若当前项目已不可用则自动切到第一个进行中项目
async function afterProjectStateChange() {
  await loadHome();
  const curId = state.currentProject ? state.currentProject.id : localStorage.getItem('op_currentProject');
  const cur = homeProjects.find(p => p.id === curId);
  if (!cur || (cur.status || 'active') === 'archived') {
    const first = homeProjects.find(p => (p.status || 'active') !== 'archived');
    if (first) {
      await loadProjects();
      await setProject(first.id);
      return;
    }
    state.currentProject = null;
    localStorage.removeItem('op_currentProject');
    renderProjectSelector();
    return;
  }
  await loadProjects();
}

// ---- 外部 MCP 数据源连接（入）：对接业务系统 MCP Server ----
let connList = [];
let connEditId = null;      // null = 新建
let connEditAuth = { type: 'none' };
let connEditMaps = {};

async function loadConnections() {
  try {
    const j = await api('/api/mcp/connections');
    connList = j.data.items || [];
    renderConnections();
  } catch (e) { console.warn('loadConnections', e); }
}

function connHealthHtml(c) {
  // V2-11：schema 检查健康摘要（上次检查/探测失败/超阈值/停更/待处理漂移数）
  const sh = c.schema_health || {};
  let html;
  if (!sh.last_schema_check_at) {
    html = '<span class="text-slate-500">未检查</span>';
  } else if (sh.last_schema_check_ok === false) {
    html = '<span class="text-rose-400">探测失败</span><div class="text-slate-500 max-w-[160px] break-all" title="' + esc(sh.last_schema_check_error || '') + '">' + esc((sh.last_schema_check_error || '').slice(0, 60)) + '</div>';
  } else if (sh.stale) {
    html = '<span class="text-amber-300">超阈值未检查</span><div class="text-slate-500">' + esc(String(sh.last_schema_check_at).slice(0, 19)) + '</div>';
  } else {
    html = '<span class="text-emerald-400">正常</span><div class="text-slate-500">' + esc(String(sh.last_schema_check_at).slice(0, 19)) + '</div>';
  }
  if (sh.snapshot_auto_update === 'stopped') {
    html += '<div class="text-rose-400 font-medium">快照自动更新已停止</div>';
  } else if (sh.open_drifts > 0) {
    html += '<div class="text-amber-300">漂移 ' + sh.open_drifts + ' 条待处理</div>';
  }
  return html;
}

const CDC_STATUS_LABELS = {
  running: ['text-emerald-400', '运行中'],
  not_supported: ['text-slate-400', 'CDC 未支持'],
  disabled: ['text-slate-500', '未启用'],
  stopped_drift: ['text-rose-400', '漂移停更'],
  circuit_open: ['text-rose-400', '熔断中'],
};
function connCdcHtml(c) {
  // V2-12：CDC 状态摘要（运行中/未支持/未启用/漂移停更/熔断中 + 通道 + 最近事件）
  const st = (c.schema_health || {}).cdc_status || (c.cdc_status) || 'disabled';
  const cdc = (c.schema_health || {}).cdc || {};
  const [cls, label] = CDC_STATUS_LABELS[st] || ['text-slate-500', st];
  let html = '<span class="' + cls + '">' + label + '</span>';
  if (cdc.channel) html += ' · ' + esc(cdc.channel);
  if (st === 'not_supported') html += '<div class="text-slate-500">降级：周期拉取＋联邦读</div>';
  if (st === 'circuit_open') html += '<div class="text-rose-400">冷却后自动半开探测</div>';
  if (cdc.last_event_at) html += '<div class="text-slate-500">事件 ' + esc(String(cdc.last_event_at).slice(5, 16)) + ' · lsn ' + esc(String(cdc.last_event_lsn ?? 0)) + '</div>';
  return html;
}

function renderConnections() {
  const tb = $('connTableBody');
  if (!tb) return;
  const banner = $('connDriftBanner');
  if (banner) {
    // V2-11：键属性漂移停更 → 顶部告警横幅（含明细连接名）
    const stopped = connList.filter(c => (c.schema_health || {}).snapshot_auto_update === 'stopped' || c.snapshot_auto_update === 'stopped');
    if (stopped.length) {
      banner.innerHTML = '<b>Schema 漂移告警（键属性）</b>：' + stopped.map(c => esc(c.display_name)).join('、') +
        ' 的快照自动更新已停止（读取→候选/CDC 被拒）。请修正源端或映射后，点该连接「漂移」→「人工确认恢复」。';
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
      banner.innerHTML = '';
    }
  }
  if (!connList.length) {
    tb.innerHTML = '<tr><td colspan="9" class="p-3 text-center text-slate-500">暂无连接。点右上「＋ 新建连接」配置业务系统 MCP Server。</td></tr>';
    return;
  }
  tb.innerHTML = connList.map(c => {
    const maps = c.maps_to_ontology || {};
    const auth = c.auth || {};
    let authLabel = auth.type === 'none' ? '无' : esc(auth.type);
    const ref = auth.bearer_token_ref || auth.api_key_ref || auth.client_id_ref;
    if (auth.type !== 'none' && ref) authLabel += ' · ' + esc(ref);
    const allow = (c.tool_allowlist || []).join(', ');
    return '<tr class="border-b border-slate-700/40 hover:bg-slate-800/30 align-top">' +
      '<td class="p-1.5">' + esc(c.display_name) + '<div class="text-slate-500 font-mono text-[11px]">' + esc((c.connection_id || '').slice(0, 14)) + '</div></td>' +
      '<td class="p-1.5 text-xs whitespace-nowrap">' + esc(c.transport) + '</td>' +
      '<td class="p-1.5 font-mono text-xs text-slate-400 break-all max-w-[220px]">' + esc(c.endpoint || '-') + '</td>' +
      '<td class="p-1.5 text-xs">' + authLabel + '</td>' +
      '<td class="p-1.5 text-xs">' + esc(maps.ontology_id || '-') + (maps.object_type ? '<div class="text-slate-500">' + esc(maps.object_type) + ' · ' + Object.keys(maps.field_map || {}).length + ' 字段映射</div>' : '') + '</td>' +
      '<td class="p-1.5 text-xs">' + connHealthHtml(c) + '</td>' +
      '<td class="p-1.5 text-xs">' + connCdcHtml(c) + '</td>' +
      '<td class="p-1.5 font-mono text-xs text-slate-400">' + esc(allow || '（全部）') + '</td>' +
      '<td class="p-1.5">' +
        '<button class="btn secondary" style="padding:2px 8px;font-size:12px" onclick="testConnection(\'' + c.connection_id + '\')">测试</button> ' +
        '<button class="btn secondary" style="padding:2px 8px;font-size:12px" onclick="readConnection(\'' + c.connection_id + '\')">读取→候选</button> ' +
        '<button class="btn secondary" style="padding:2px 8px;font-size:12px" onclick="schemaCheckConn(\'' + c.connection_id + '\')">检查schema</button> ' +
        '<button class="btn secondary" style="padding:2px 8px;font-size:12px" onclick="openConnHealth(\'' + c.connection_id + '\')">健康</button> ' +
        '<button class="btn secondary" style="padding:2px 8px;font-size:12px" onclick="openDriftPanel(\'' + c.connection_id + '\')">漂移</button> ' +
        '<button class="btn secondary" style="padding:2px 8px;font-size:12px" onclick="openConnEditor(\'' + c.connection_id + '\')">编辑</button> ' +
        '<button class="btn danger" style="padding:2px 8px;font-size:12px" onclick="deleteConnection(\'' + c.connection_id + '\')">删除</button>' +
      '</td></tr>';
  }).join('');
}

async function openConnEditor(id) {
  connEditId = id || null;
  const box = $('connEditor');
  box.classList.remove('hidden');
  box.innerHTML = '<div class="text-xs text-slate-500">加载本体选项…</div>';
  try { await loadOntologies(); } catch (e) { console.warn(e); }
  const c = connList.find(x => x.connection_id === id) || null;
  connEditAuth = (c && c.auth) ? { type: 'none', ...c.auth } : { type: 'none' };
  connEditMaps = (c && c.maps_to_ontology) || {};
  const transport = (c && c.transport) || 'streamable_http';
  box.innerHTML =
    '<div class="grid grid-cols-12 gap-2 text-sm">' +
      '<div class="col-span-4"><label class="text-xs text-slate-400">名称 *</label><input id="connName" class="w-full" value="' + esc((c && c.display_name) || '') + '" placeholder="如：CRM 系统"></div>' +
      '<div class="col-span-3"><label class="text-xs text-slate-400">传输方式</label><select id="connTransport" class="w-full">' +
        '<option value="streamable_http"' + (transport === 'streamable_http' ? ' selected' : '') + '>streamable_http</option>' +
        '<option value="stdio"' + (transport === 'stdio' ? ' selected' : '') + '>stdio（MVP 仅测可达性，读取未实现）</option>' +
      '</select></div>' +
      '<div class="col-span-5"><label class="text-xs text-slate-400">端点</label><input id="connEndpoint" class="w-full font-mono text-xs" value="' + esc((c && c.endpoint) || '') + '" placeholder="http://业务系统:端口/mcp 或 stdio 启动命令"></div>' +
      '<div class="col-span-3"><label class="text-xs text-slate-400">鉴权类型</label><select id="connAuthType" class="w-full" onchange="renderConnAuthFields()">' +
        ['none', 'bearer_token', 'api_key', 'oauth2_client_credentials'].map(t => '<option value="' + t + '"' + (connEditAuth.type === t ? ' selected' : '') + '>' + t + '</option>').join('') +
      '</select></div>' +
      '<div id="connAuthFields" class="col-span-9 grid grid-cols-2 gap-2"></div>' +
      '<div class="col-span-4"><label class="text-xs text-slate-400">目标本体 *</label><select id="connOntologyId" class="w-full" onchange="renderConnObjectOptions()">' +
        '<option value="">-- 选择 --</option>' + (state.ontologies || []).map(o => '<option value="' + o.id + '"' + (connEditMaps.ontology_id === o.id ? ' selected' : '') + '>' + esc(o.name) + '</option>').join('') +
      '</select></div>' +
      '<div class="col-span-4"><label class="text-xs text-slate-400">对象类型 *</label><select id="connObjectType" class="w-full" onchange="renderConnAttrOptions()"></select></div>' +
      '<div class="col-span-4"><label class="text-xs text-slate-400">缺省读取工具</label><input id="connReadTool" class="w-full" value="' + esc(connEditMaps.read_tool || '') + '" placeholder="如 query_accounts；「读取→候选」未显式指定工具时用此值"></div>' +
      '<div class="col-span-12" id="connFieldMapBox"></div>' +
      '<div class="col-span-6"><label class="text-xs text-slate-400">工具白名单（逗号分隔；留空=该连接工具全部可用）</label><input id="connAllowlist" class="w-full" value="' + esc(((c && c.tool_allowlist) || []).join(', ')) + '" placeholder="query_accounts, query_orders"></div>' +
      '<div class="col-span-12 border-t border-slate-700/50 pt-2 grid grid-cols-12 gap-2">' +
      '<div class="col-span-4 flex items-end gap-2"><label class="flex items-center gap-1.5 text-xs text-slate-400"><input id="connCdcEnabled" type="checkbox"' + ((c && c.cdc && c.cdc.enabled) ? ' checked' : '') + '> 启用 CDC（流式变更 → 关系快照）</label></div>' +
      '<div class="col-span-4"><label class="text-xs text-slate-400">变更通道</label><select id="connCdcChannel" class="w-full">' +
        ['auto', 'binlog', 'mq', 'cursor', 'none'].map(ch => '<option value="' + ch + '"' + (((c && c.cdc && c.cdc.channel) || 'auto') === ch ? ' selected' : '') + '>' + ch + (ch === 'auto' ? '（自动探测源端支持）' : ch === 'none' ? '（无变更通道 → 周期拉取＋联邦读）' : '') + '</option>').join('') +
      '</select></div>' +
      '<div class="col-span-4 self-end text-xs text-slate-500 pb-1.5">CDC 为数据面独立通道（不经 MCP 协议）；只更新关系快照（键/关系边），不同步内容值。</div>' +
      '</div>' +
      '<div class="col-span-6 flex items-end gap-2">' +
        '<button class="btn" type="button" onclick="saveConnection()">保存</button>' +
        '<button class="btn secondary" type="button" onclick="closeConnEditor()">取消</button>' +
      '</div>' +
    '</div>';
  renderConnAuthFields();
  renderConnObjectOptions();
}

function closeConnEditor() {
  connEditId = null;
  $('connEditor').classList.add('hidden');
  $('connEditor').innerHTML = '';
}

function connAuthRef(name) { return (connEditAuth && connEditAuth[name]) || ''; }

function renderConnAuthFields() {
  const t = $('connAuthType').value;
  const box = $('connAuthFields');
  if (!box) return;
  const inp = (id, label, val, ph) =>
    '<div><label class="text-xs text-slate-400">' + label + '</label><input id="' + id + '" class="w-full font-mono text-xs" value="' + esc(val) + '" placeholder="' + (ph || '') + '"></div>';
  if (t === 'none') { box.innerHTML = '<div class="col-span-2 text-xs text-slate-500 self-end pb-2">无需鉴权。</div>'; return; }
  if (t === 'bearer_token') { box.innerHTML = inp('connBearerRef', 'Bearer Token 环境变量引用', connAuthRef('bearer_token_ref'), '${CRM_TOKEN}（只存引用，不落明文）'); return; }
  if (t === 'api_key') { box.innerHTML = inp('connApiKeyRef', 'API Key 环境变量引用', connAuthRef('api_key_ref'), '${CRM_API_KEY}'); return; }
  box.innerHTML = inp('connTokenUrl', 'token_url', connAuthRef('token_url'), 'https://auth.example.com/oauth/token') +
    inp('connClientIdRef', 'client_id 环境变量引用', connAuthRef('client_id_ref'), '${CRM_CLIENT_ID}') +
    inp('connClientSecretRef', 'client_secret 环境变量引用', connAuthRef('client_secret_ref'), '${CRM_CLIENT_SECRET}') +
    inp('connScopes', 'scopes（逗号分隔）', (connEditAuth.scopes || []).join(', '), 'openid profile');
}

function _connCurrentObject() {
  const ontId = $('connOntologyId') ? $('connOntologyId').value : '';
  const ont = (state.ontologies || []).find(o => o.id === ontId);
  const objId = $('connObjectType') ? $('connObjectType').value : '';
  return { ont, obj: (ont && (ont.objects || []).find(o => o.id === objId)) || null };
}

function renderConnObjectOptions() {
  const sel = $('connObjectType');
  if (!sel) return;
  const { ont } = _connCurrentObject();
  const prev = sel.value;
  if (!ont) { sel.innerHTML = '<option value="">-- 先选本体 --</option>'; renderConnAttrOptions(); return; }
  sel.innerHTML = (ont.objects || []).map(o => '<option value="' + o.id + '">' + esc(o.name) + ' (' + o.id + ')</option>').join('');
  if ((ont.objects || []).some(o => o.id === prev)) sel.value = prev;
  renderConnAttrOptions();
}

function connFmRowHtml(ext, attrId) {
  const { obj } = _connCurrentObject();
  const opts = (obj && (obj.attributes || []).map(x => '<option value="' + x.id + '"' + (x.id === attrId ? ' selected' : '') + '>' + esc(x.name) + ' (' + x.id + ')</option>').join('')) || '';
  return '<div class="connFmRow flex gap-1 items-center max-w-2xl">' +
    '<input class="connFmK flex-1 font-mono text-xs" placeholder="外部字段名" value="' + esc(ext) + '">' +
    '<span class="text-slate-500 text-xs">→</span>' +
    '<select class="connFmV flex-1 text-xs"><option value="">-- 不映射 --</option>' + opts + '</select></div>';
}

function renderConnAttrOptions() {
  const box = $('connFieldMapBox');
  if (!box) return;
  const { obj } = _connCurrentObject();
  if (!obj || !(obj.attributes || []).length) {
    box.innerHTML = '<div class="text-xs text-slate-500">选择对象类型后可配置字段映射（外部字段 → 本体属性）。</div>';
    return;
  }
  const existing = connEditMaps.field_map || {};
  const rows = (obj.attributes || []).map(a => {
    const ext = Object.keys(existing).find(k => existing[k] === a.id) || '';
    return connFmRowHtml(ext, a.id);
  }).join('');
  box.innerHTML = '<label class="text-xs text-slate-400">字段映射（外部字段 → 本体属性；外部字段名留空=忽略该行）</label>' +
    '<div id="connFmRows" class="flex flex-col gap-1 mt-1">' + rows + '</div>' +
    '<button class="btn secondary mt-2" type="button" style="font-size:12px;padding:2px 10px" onclick="addConnFmRow()">＋ 添加映射行</button>';
}

function addConnFmRow() {
  const rows = $('connFmRows');
  if (!rows) return;
  const div = document.createElement('div');
  div.innerHTML = connFmRowHtml('', '');
  rows.appendChild(div.firstElementChild);
}

async function saveConnection() {
  const name = $('connName').value.trim();
  if (!name) { toast('连接名称不能为空', 'err'); return; }
  const ontId = $('connOntologyId').value;
  const objId = $('connObjectType').value;
  if (!ontId) { toast('请选择目标本体', 'err'); return; }
  if (!objId) { toast('请选择对象类型', 'err'); return; }
  const fieldMap = {};
  document.querySelectorAll('#connFmRows .connFmRow').forEach(row => {
    const k = row.querySelector('.connFmK').value.trim();
    const v = row.querySelector('.connFmV').value;
    if (k && v) fieldMap[k] = v;
  });
  const t = $('connAuthType').value;
  const auth = { type: t };
  if (t === 'bearer_token') auth.bearer_token_ref = $('connBearerRef').value.trim() || null;
  if (t === 'api_key') auth.api_key_ref = $('connApiKeyRef').value.trim() || null;
  if (t === 'oauth2_client_credentials') {
    auth.token_url = $('connTokenUrl').value.trim() || null;
    auth.client_id_ref = $('connClientIdRef').value.trim() || null;
    auth.client_secret_ref = $('connClientSecretRef').value.trim() || null;
    auth.scopes = $('connScopes').value.split(',').map(s => s.trim()).filter(Boolean);
  }
  const body = {
    display_name: name,
    transport: $('connTransport').value,
    endpoint: $('connEndpoint').value.trim() || null,
    auth,
    tool_allowlist: $('connAllowlist').value.split(',').map(s => s.trim()).filter(Boolean),
    maps_to_ontology: {
      ontology_id: ontId,
      read_tool: $('connReadTool').value.trim() || null,
      object_type: objId,
      field_map: fieldMap,
    },
    read_schedule: 'manual',
  };
  let savedId = connEditId;
  try {
    if (connEditId) {
      await api('/api/mcp/connections/' + connEditId, { method: 'PUT', body: JSON.stringify(body) });
    } else {
      const cj = await api('/api/mcp/connections', { method: 'POST', body: JSON.stringify(body) });
      savedId = (cj.data && (cj.data.connection_id || cj.data.id)) || null;
    }
    // V2-12（M3-D）：CDC 通道配置（独立端点，配置后 supported 重新探测）
    if (savedId) {
      const cdcOn = $('connCdcEnabled') ? $('connCdcEnabled').checked : false;
      const cdcCh = $('connCdcChannel') ? $('connCdcChannel').value : 'auto';
      await api('/api/cdc/channels/' + savedId + '/config',
        { method: 'POST', body: JSON.stringify({ enabled: cdcOn, channel: cdcCh }) });
    }
    closeConnEditor();
    toast(connEditId ? '连接已更新' : '连接已创建', 'ok');
    await loadConnections();
  } catch (e) { toast('保存失败: ' + e.message, 'err'); }
}

async function testConnection(id) {
  toast('测试连通性与鉴权…', 'info');
  try {
    const j = await api('/api/mcp/connections/' + id + '/test', { method: 'POST', body: '{}' });
    const r = j.data || {};
    if (r.reachable && r.auth_ok) toast('连接成功：鉴权通过' + (r.latency_ms != null ? '（' + r.latency_ms + 'ms）' : ''), 'ok', 5000);
    else if (r.reachable) toast('网络可达但鉴权失败：' + (r.error || ''), 'err', 6000);
    else toast('连接失败：' + (r.error || '不可达'), 'err', 6000);
  } catch (e) { toast('测试失败: ' + e.message, 'err'); }
}

async function readConnection(id) {
  const ok = confirm('从该连接读取数据并生成候选实例？\n\n读取结果进入「实例导入」的待审列表，需人工审批后才真正入库。');
  if (!ok) return;
  try {
    const j = await api('/api/mcp/connections/' + id + '/read', { method: 'POST', body: '{}' });
    const d = j.data || {};
    if (d.candidate_id) toast('已生成候选实例（覆盖 ' + d.record_count + ' 条记录），请到「实例导入」审批', 'ok', 6000);
    else toast(d.message || '读取完成（无记录）', 'info', 5000);
  } catch (e) { toast('读取失败: ' + e.message, 'err', 6000); }
}

async function deleteConnection(id) {
  if (!confirm('删除该连接？删除后不影响已入库的候选/实例。')) return;
  try {
    await api('/api/mcp/connections/' + id, { method: 'DELETE' });
    toast('连接已删除', 'ok');
    await loadConnections();
    closeDriftPanel();
  } catch (e) { toast('删除失败: ' + e.message, 'err'); }
}

// ---- V2-11（M3-A）：schema 漂移检查 + 漂移面板 ----
async function schemaCheckConn(id) {
  toast('正在检查 schema（只拉字段结构，不拉数据值）…', 'info');
  try {
    const j = await api('/api/mcp/connections/' + id + '/schema-check', { method: 'POST', body: '{}' });
    const d = j.data || {};
    if (d.status === 'probe_failed') toast('schema 探测失败（不判定漂移，源不可达/鉴权失败）：' + (d.error || ''), 'err', 8000);
    else if (d.severity === 'key') toast('检测到键属性漂移（' + (d.items || []).length + ' 项）：该连接快照自动更新已停止，请修正后在「漂移」面板人工确认恢复', 'err', 10000);
    else if (d.severity === 'attribute') toast('检测到非键属性漂移（' + (d.items || []).length + ' 项）：联邦读将显式标记该字段，快照更新可继续', 'info', 8000);
    else if (d.severity === 'unmapped') toast('发现未映射新字段 ' + (d.items || []).length + ' 个（仅提示补映射，不阻断）', 'info', 8000);
    else toast('schema 检查通过，无漂移', 'ok');
    await loadConnections();
    if (driftConnId === id) await openDriftPanel(id);
  } catch (e) { toast('schema 检查失败: ' + e.message, 'err', 6000); }
}

let driftConnId = null;
const DRIFT_KIND_LABELS = {
  key_missing: '键字段缺失', key_type_changed: '键字段类型变化',
  attr_missing: '属性字段缺失', attr_type_changed: '属性字段类型变化',
  new_unmapped: '未映射新字段',
};

async function openDriftPanel(id) {
  driftConnId = id;
  const box = $('connDriftPanel');
  if (!box) return;
  box.classList.remove('hidden');
  box.innerHTML = '<div class="text-xs text-slate-500">加载漂移记录…</div>';
  try {
    const j = await api('/api/mcp/connections/' + id + '/drifts?status=all');
    renderDriftPanel(j.data || {});
  } catch (e) {
    box.innerHTML = '<div class="text-xs text-rose-400">加载失败: ' + esc(e.message) + '</div>';
  }
}

function renderDriftPanel(d) {
  const box = $('connDriftPanel');
  if (!box) return;
  const recs = d.items || [];
  const connName = (connList.find(c => c.connection_id === driftConnId) || {}).display_name || driftConnId;
  if (!recs.length) {
    box.innerHTML = '<div class="text-xs text-slate-400 mb-2">连接「' + esc(connName) + '」暂无 schema 漂移记录。' +
      '可点「检查schema」手动触发一次探测（与周期探测同一管道）。</div>' +
      '<button class="btn secondary" type="button" style="padding:2px 10px;font-size:12px" onclick="closeDriftPanel()">关闭</button>';
    return;
  }
  box.innerHTML = '<div class="text-xs text-slate-400 mb-2">连接「' + esc(connName) + '」的 schema 漂移记录（恢复仅允许人工确认，不允许自动恢复）</div>' +
    recs.map(r => {
      const rows = (r.items || []).map(i =>
        '<tr class="border-b border-slate-700/40">' +
        '<td class="p-1 font-mono">' + esc(i.field || '-') + '</td>' +
        '<td class="p-1 font-mono">' + esc(i.property || '-') + '</td>' +
        '<td class="p-1">' + esc(DRIFT_KIND_LABELS[i.kind] || i.kind) +
          (i.severity === 'key' ? ' <span class="text-rose-400">（键）</span>' : '') + '</td>' +
        '<td class="p-1 text-slate-400">' + esc(i.expected || '-') + ' → ' + esc(i.actual || '-') + '</td></tr>').join('');
      const head = r.status === 'open'
        ? '<span class="text-rose-400 font-medium">待处理</span>' +
          '<button class="btn" type="button" style="padding:2px 10px;font-size:12px;margin-left:auto" onclick="resolveDrift(\'' + esc(r.connection_id) + '\',\'' + esc(r.id) + '\')">人工确认恢复</button>'
        : '<span class="text-emerald-400">已确认</span><span class="text-slate-500" style="margin-left:auto">确认人 ' + esc(r.resolved_by || '-') + ' · ' + esc((r.resolved_at || '').slice(0, 19)) + '</span>';
      return '<div class="mb-2 p-2 rounded border border-slate-700/60">' +
        '<div class="flex items-center gap-2 mb-1 text-xs">' +
        '<span class="text-slate-500">检测于 ' + esc((r.detected_at || '').slice(0, 19)) + '（通道 ' + esc(r.last_detected_source || r.source || '-') + '）</span>' +
        head + '</div>' +
        '<table class="w-full text-xs border-collapse"><thead><tr class="text-slate-500">' +
        '<th class="border-b border-slate-700 p-1 text-left">源字段</th><th class="border-b border-slate-700 p-1 text-left">本体属性</th>' +
        '<th class="border-b border-slate-700 p-1 text-left">漂移类型</th><th class="border-b border-slate-700 p-1 text-left">期望 → 实际</th></tr></thead><tbody>' +
        rows + '</tbody></table></div>';
    }).join('') +
    '<button class="btn secondary mt-1" type="button" style="padding:2px 10px;font-size:12px" onclick="closeDriftPanel()">关闭</button>';
}

async function resolveDrift(connId, driftId) {
  if (!confirm('人工确认该漂移已处理（源端已恢复/映射已修正）？\n确认后清除漂移标记；若该连接已无其他待处理漂移，快照自动更新将恢复。')) return;
  try {
    const j = await api('/api/mcp/connections/' + connId + '/drifts/' + driftId + '/resolve', { method: 'POST', body: '{}' });
    const d = j.data || {};
    toast(d.resumed_snapshot_auto_update
      ? '漂移已人工确认，快照自动更新已恢复'
      : '漂移已人工确认（该连接仍有其他待处理漂移，快照更新保持停止）', 'ok', 6000);
    await loadConnections();
    await openDriftPanel(connId);
  } catch (e) { toast('确认恢复失败: ' + e.message, 'err', 6000); }
}

function closeDriftPanel() {
  driftConnId = null;
  const box = $('connDriftPanel');
  if (!box) return;
  box.classList.add('hidden');
  box.innerHTML = '';
}

// ---- V2-12（M3-D）：连接健康视图（schema 检查 + CDC + 三类调用统计） ----
let connHealthId = null;
async function openConnHealth(id) {
  connHealthId = id;
  const box = $('connHealthPanel');
  box.classList.remove('hidden');
  box.innerHTML = '<div class="text-xs text-slate-500">加载连接健康视图…</div>';
  try {
    const j = await api('/api/mcp/connections/' + id + '/health');
    renderConnHealth(j.data || {});
  } catch (e) {
    box.innerHTML = '<div class="text-xs text-rose-400">加载失败: ' + esc(e.message) + '</div>';
  }
}

function _statLine(label, s) {
  if (!s || (!s.calls && s.calls !== 0)) return label + '：-';
  const rate = s.success_rate == null ? '-' : (Math.round(s.success_rate * 100) + '%');
  const ms = s.last_ms == null ? '-' : s.last_ms + 'ms';
  const at = s.last_at ? String(s.last_at).slice(5, 16) : '-';
  return label + '：' + rate + '（最近 ' + s.window_calls + ' 次）· 时延 ' + ms + ' · 最近 ' + at;
}

function renderConnHealth(d) {
  const box = $('connHealthPanel');
  if (!box || connHealthId === null) return;
  const cdc = d.cdc || {};
  const cdcSt = d.cdc_status || 'disabled';
  const [cls, label] = CDC_STATUS_LABELS[cdcSt] || ['text-slate-500', cdcSt];
  const circuit = cdc.circuit || {};
  const cdcBlock =
    '<div class="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">' +
    '<div>CDC 状态：<span class="' + cls + ' font-medium">' + label + '</span>' +
      (cdc.channel ? ' · 通道 <b>' + esc(cdc.channel) + '</b>' : '') + '</div>' +
    '<div>最近成功消费：' + (cdc.last_success_at ? esc(String(cdc.last_success_at).slice(0, 19)) : '无') +
      (cdc.last_success_at ? '（' + _humanAgeLocal(cdc.last_success_at) + '）' : '') + '</div>' +
    '<div>最近事件：' + (cdc.last_event_at ? esc(String(cdc.last_event_at).slice(5, 16)) + ' · lsn ' + esc(String(cdc.last_event_lsn ?? 0)) : '无') + '</div>' +
    '<div>游标 last_lsn：' + esc(String(cdc.last_lsn ?? 0)) + ' · 累计应用 ' + esc(String(cdc.applied_total ?? 0)) +
      ' · 去重跳过 ' + esc(String((cdc.skipped_dup_total ?? 0) + (cdc.skipped_stale_total ?? 0))) +
      ' · 转人工 ' + esc(String(cdc.review_total ?? 0)) + '</div>' +
    '<div>熔断：<span class="' + (circuit.state === 'open' ? 'text-rose-400' : circuit.state === 'half_open' ? 'text-amber-300' : 'text-emerald-400') + '">' + esc(circuit.state || 'closed') + '</span>' +
      ' · 连续失败 ' + esc(String(circuit.fail_count ?? 0)) + (circuit.cooldown_seconds ? ' · 冷却 ' + circuit.cooldown_seconds + 's' : '') + '</div>' +
    (cdc.last_fallback_pull_at ? '<div>降级周期拉取：' + esc(String(cdc.last_fallback_pull_at).slice(5, 16)) + '（CDC 未支持 → 周期拉取＋联邦读）</div>' : '') +
    '</div>';
  const alerts = (cdc.alerts || []).slice(-5).reverse();
  const alertHtml = alerts.length
    ? '<div class="text-xs text-slate-400 mt-1">' + alerts.map(a =>
        '<span class="text-amber-300">' + esc(a.type) + '</span> ' + esc(a.detail) + ' <span class="text-slate-500">' + esc(String(a.ts).slice(5, 16)) + '</span>').join('<br>') + '</div>'
    : '<div class="text-xs text-slate-500 mt-1">无最近告警</div>';
  const statsBlock = '<div class="text-xs space-y-0.5 mt-1">' +
    '<div>' + _statLine('手工拉取/读取', (d.stats || {}).read) + '</div>' +
    '<div>' + _statLine('CDC 消费', (d.stats || {}).cdc) + '</div>' +
    '<div>' + _statLine('联邦查询', (d.stats || {}).federation) + '</div>' +
    '</div>';
  box.innerHTML =
    '<div class="flex justify-between items-center mb-2">' +
    '<b class="text-sm">连接健康视图</b>' +
    '<div>' +
    '<button class="btn secondary" style="padding:2px 8px;font-size:12px" onclick="schemaCheckConn(\'' + esc(connHealthId) + '\'); openConnHealth(\'' + esc(connHealthId) + '\')">手动 schema 检查</button> ' +
    '<button class="btn secondary" style="padding:2px 8px;font-size:12px" onclick="api(\'/api/cdc/channels/' + esc(connHealthId) + '/poll\', {method:\'POST\', body:\'{}\'}).then(j => { toast(\'poll: \' + (j.data.status) + \' applied=\' + (j.data.applied ?? 0), \'info\', 5000); openConnHealth(\'' + esc(connHealthId) + '\'); }).catch(e => toast(\'poll 失败: \' + e.message, \'err\'))">手动 poll</button> ' +
    '<button class="btn secondary" style="padding:2px 8px;font-size:12px" onclick="closeConnHealth()">关闭</button></div></div>' +
    '<div class="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">' +
    '<div>最近 schema 检查：' + (d.last_schema_check_at ? esc(String(d.last_schema_check_at).slice(0, 19)) : '未检查') +
      (d.last_schema_check_at ? '（距上次 ' + esc(d.schema_check_age_human || '-') + '）' : '') +
      (d.last_schema_check_ok === false ? ' · <span class="text-rose-400">探测失败</span>' : '') +
      (d.stale ? ' · <span class="text-amber-300">超阈值未检查</span>' : '') + '</div>' +
    '<div>快照自动更新：' + (d.snapshot_auto_update === 'stopped' ? '<span class="text-rose-400 font-medium">已停止（键漂移）</span>' : 'active') +
      ' · 待处理漂移 ' + esc(String(d.open_drifts ?? 0)) + ' 条</div>' +
    '</div>' +
    '<div class="mt-2 p-2 rounded border border-slate-700/60 bg-slate-950/30">' + cdcBlock + alertHtml + '</div>' +
    '<div class="mt-2 p-2 rounded border border-slate-700/60 bg-slate-950/30">' + statsBlock + '</div>';
}

function _humanAgeLocal(isoStr) {
  const t = Date.parse(isoStr);
  if (isNaN(t)) return '';
  let s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  const h = Math.floor(s / 3600); s %= 3600;
  const m = Math.floor(s / 60); s %= 60;
  return h + '小时' + m + '分' + s + '秒';
}

function closeConnHealth() {
  connHealthId = null;
  const box = $('connHealthPanel');
  if (!box) return;
  box.classList.add('hidden');
  box.innerHTML = '';
}

let _lastTab = '';

function switchTab(name) {
  // GAP-10：被权限禁用的 tab 点击时给出原因（不止 title 提示）
  const tabEl = document.querySelector('.tab[data-tab="' + name + '"]');
  if (tabEl && tabEl.classList.contains('tab-disabled')) {
    return toast(tabEl.title || '无权限访问该功能', 'info');
  }
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tab-content').forEach(s => s.classList.add('hidden'));
  $(name).classList.remove('hidden');
  clientLog('info', 'switch tab', { tab: name });
  if (name === 'home') loadHome();
  if (name === 'notifications') renderNotificationsPage();
  if (name === 'usage') loadUsageDashboard(); // 内部联动 loadSlaReport（同口径）
  if (name === 'credentials') loadCredentials();
  if (name === 'mcp') { loadConnections(); }
  if (name === 'modeling') loadOntologies();
  if (name === 'ingest') {
    const fromGraph = _lastTab === 'graph';
    loadOntologies().then(() => {
      renderOntologySelects();
      // 从图谱页切回时跟随正在查看的本体，避免两页选择不同本体导致“图谱有实例、本页计数为 0”的困惑
      if (fromGraph && state.currentOntology) {
        const sel = $('ingestOntology');
        if (sel && Array.from(sel.options).some(op => op.value === state.currentOntology.id)) {
          sel.value = state.currentOntology.id;
        }
      }
      renderIngestTarget();
      loadInstances();
    });
    loadCandidates();
  }
  if (name === 'graph') { loadOntologies().then(() => { renderOntologySelects(); loadGraph(); }); }
  if (name === 'query') { loadOntologies().then(() => { renderOntologySelects(); qyOntologyChanged(); }); }
  if (name === 'inference') { loadInferenceEngine(); loadShaclEngine(); loadOntologies().then(() => { renderOntologySelects(); loadInference(); }); }
  if (name === 'action') { loadActions(); }
  if (name === 'orchestration') { loadOrchestration(); }
  if (name === 'dictionary') { loadDictionary(); }
  if (name === 'capability') { loadOntologies().then(() => { renderOntologySelects(); loadCapabilities(); }); }
  if (name === 'quality') {
    loadOntologies().then(() => {
      renderQualityOntologySelect();
      loadQuality();
      loadQualityTrend();
    });
  }
  if (name === 'alignment') { alignLoadDecls(); alignDetect(); fuLoad(); }
  if (name === 'mcp') { loadMcpOntologies(1); loadMcpTools(); loadMcpToken(); loadMcpToolConfig(); }
  if (name === 'logs') { loadServerLogs(); }
  if (name === 'settings') { loadLLMSettings(); }
  if (name === 'users') { loadAuthUsers(); loadAuthAudit(); }
  if (name === 'approvals') loadChangesets();
  if (name === 'audit') loadAuditLog();
  if (name === 'tutorial') loadTutorial();
  if (name === 'resources') loadResources();
  _lastTab = name;
}

function switchSettingTab(name) {
  document.querySelectorAll('#settings .subtab').forEach(t => t.classList.toggle('active', t.id === 'settingTab' + name.toUpperCase()));
  // V3.0：面板显隐（llm/project/mcptoken/smtp）
  const panels = { llm: 'settingsLlm', project: 'settingsProject', mcptoken: 'settingsMcpToken', smtp: 'settingsSmtp' };
  Object.entries(panels).forEach(([key, id]) => {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('hidden', key !== name);
  });
  if (name === 'mcptoken') loadMcpTokens();
  if (name === 'smtp') loadSmtpConfig();
}

// ---- V3.0：设置页「MCP Token」面板（用户级 token 签发/列表/吊销，教程 §1.1 对应 UI） ----
async function loadMcpTokens() {
  const el = document.getElementById('mcpTokList');
  if (!el) return;
  try {
    const j = await api('/api/auth/mcp-tokens');
    const items = (j.data && j.data.items) || [];
    if (!items.length) {
      el.innerHTML = '<div class="text-slate-500 text-xs">尚无 token——签发一个用于 MCP 接入。</div>';
      return;
    }
    el.innerHTML = '<table class="w-full text-xs"><thead><tr class="text-slate-400 text-left">'
      + '<th class="py-1">签发时间</th><th>有效期至</th><th>备注</th><th>状态</th><th></th></tr></thead><tbody>'
      + items.map(it => {
        const st = it.revoked ? '<span class="text-red-400">已吊销</span>'
          : (it.expires_at && it.expires_at * 1000 < Date.now()
            ? '<span class="text-amber-400">已过期</span>' : '<span class="text-emerald-400">有效</span>');
        return '<tr class="border-t border-slate-800">'
          + '<td class="py-1">' + new Date((it.issued_at || 0) * 1000).toLocaleString() + '</td>'
          + '<td>' + (it.expires_at ? new Date(it.expires_at * 1000).toLocaleDateString() : '永久') + '</td>'
          + '<td>' + esc(it.note || '-') + '</td>'
          + '<td>' + st + '</td>'
          + '<td>' + (it.revoked ? '' :
            '<button class="text-red-400" onclick="revokeMcpToken(this)" data-tid="' + it.token_id + '">吊销</button>')
          + '</td></tr>';
      }).join('') + '</tbody></table>';
  } catch (e) {
    el.innerHTML = '<div class="text-red-400 text-xs">加载失败: ' + esc(e.message) + '</div>';
  }
}

async function issueMcpToken() {
  const ttlRaw = ($('mcpTokTtl') || {}).value;
  const ttl = ttlRaw ? parseInt(ttlRaw, 10) * 86400 : null;
  const note = ($('mcpTokNote') || {}).value || '';
  try {
    const j = await api('/api/auth/mcp-token', {
      method: 'POST', body: JSON.stringify({ ttl_seconds: ttl, note }),
    });
    const d = j.data || {};
    $('mcpTokIssued').classList.remove('hidden');
    $('mcpTokPlain').innerHTML = esc(d.token || '') + (d.token ? copyIcon(d.token, 'MCP token（完整值）') : '');
    // V3.0 主通道：用户级 token 明文暂存内存（不落 localStorage），MCP 接入页的
    // 配置片段生成器优先嵌入它；页面刷新后失效需重新签发
    state.mcpUserTokenPlain = d.token || null;
    toast('已签发——请立即复制明文（仅此一次）', 'warn', 8000);
    loadMcpTokens();
  } catch (e) {
    toast('签发失败: ' + _formatApiError(e), 'err', 6000);
  }
}

async function revokeMcpToken(btn) {
  if (!confirm('吊销后该 token 立即失效（所有 MCP 调用 401），确认？')) return;
  try {
    await api('/api/auth/mcp-token/' + btn.dataset.tid, { method: 'DELETE' });
    toast('已吊销', 'ok');
    loadMcpTokens();
  } catch (e) {
    toast('吊销失败: ' + esc(e.message), 'err');
  }
}

// ---- V3.0 后续：系统邮箱（SMTP）面板——仅 admin（后端 403 兜底） ----
async function loadSmtpConfig() {
  const statusEl = $('smtpStatus');
  const resEl = $('smtpTestResult');
  if (resEl) resEl.classList.add('hidden');
  if (!statusEl) return;
  statusEl.textContent = '加载中…';
  try {
    const j = await api('/api/system/smtp', { projectId: null });
    const d = j.data || {};
    $('smtpHost').value = d.host || '';
    $('smtpPort').value = d.port || '';
    $('smtpUser').value = d.user || '';
    $('smtpFrom').value = d.from || '';
    $('smtpTls').checked = !!d.tls;
    $('smtpPassword').value = '';
    const pwBadge = $('smtpPwStatus');
    if (pwBadge) {
      pwBadge.textContent = d.password_configured ? '已配置' : '未配置';
      pwBadge.className = 'badge ' + (d.password_configured ? 'success' : 'draft');
    }
    const src = { system: '系统设置', env: '环境变量', none: '未配置' }[d.source] || d.source;
    statusEl.innerHTML = '当前来源：<b>' + esc(src) + '</b>'
      + (d.configured ? ' · SMTP 已配置' : ' · SMTP 尚未配置');
  } catch (e) {
    statusEl.innerHTML = '<span class="text-red-400">加载失败: ' + esc(e.message) + '</span>';
  }
}

async function saveSmtpConfig() {
  const pw = ($('smtpPassword') || {}).value;
  const body = {
    host: ($('smtpHost') || {}).value.trim(),
    port: parseInt(($('smtpPort') || {}).value, 10) || null,
    user: ($('smtpUser') || {}).value.trim(),
    from_addr: ($('smtpFrom') || {}).value.trim(),
    tls: !!(($('smtpTls') || {}).checked),
    clear_password: _smtpClearPw,
  };
  if (pw) body.password = pw;
  try {
    const j = await api('/api/system/smtp', {
      method: 'PUT', body: JSON.stringify(body), projectId: null,
    });
    _smtpClearPw = false;
    toast('系统邮箱配置已保存', 'ok');
    await loadSmtpConfig();
    // 保存后清掉本地密码输入，避免误留
    if ($('smtpPassword')) $('smtpPassword').value = '';
    void j;
  } catch (e) {
    toast('保存失败: ' + _formatApiError(e), 'err', 6000);
  }
}

let _smtpClearPw = false;
function clearSmtpPassword() {
  if (!confirm('清除已保存的 SMTP 密码？清除后将无法登录该发信账号。')) return;
  _smtpClearPw = true;
  if ($('smtpPassword')) $('smtpPassword').value = '';
  saveSmtpConfig();
}

async function testSmtpConfig() {
  const resEl = $('smtpTestResult');
  if (!resEl) return;
  resEl.classList.remove('hidden');
  resEl.textContent = '正在发送测试邮件（收件人=你的登录邮箱）…';
  resEl.className = 'text-xs';
  try {
    const j = await api('/api/system/smtp/test', { method: 'POST', body: '{}', projectId: null });
    const d = j.data || {};
    if (d.sent) {
      resEl.textContent = '✅ 测试邮件已发送至 ' + (d.to || '') + '，请查收（注意垃圾箱）。';
      toast('测试邮件已发送', 'ok');
    } else {
      resEl.textContent = '❌ 发送失败：SMTP 未配置或连接/认证失败，请检查主机/端口/TLS/账号/密码。';
      toast('测试邮件发送失败', 'err', 6000);
    }
  } catch (e) {
    resEl.textContent = '❌ ' + esc(e.message);
    toast('测试邮件失败: ' + _formatApiError(e), 'err', 6000);
  }
}


function _fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

// 资源下载中心：加载可下载资源清单（资源为公开分享物，无需登录）
async function loadResources() {
  const list = $('resourcesList');
  const empty = $('resourcesEmpty');
  if (!list) return;
  // 上传按钮仅管理员可见（与后端 _require_admin 一致：dev/未启用鉴权不限制）
  const upBtn = $('uploadResourceBtn');
  if (upBtn) upBtn.classList.toggle('hidden', !_isAdminUser());
  let items = [];
  try {
    const j = await api('/api/resources', { projectId: null });
    items = j.data?.items || [];
  } catch (e) {
    clientLog('error', 'load resources failed', { message: e.message });
    items = [];
  }
  if (!items.length) {
    list.innerHTML = '';
    if (empty) empty.classList.remove('hidden');
    return;
  }
  if (empty) empty.classList.add('hidden');
  list.innerHTML = items.map(function (r) {
    const typeLabel = r.type === 'skill' ? 'Skill' : (r.type || '资源');
    return '<div class="border border-slate-700 rounded-lg p-4 flex flex-col">'
      + '<div class="flex items-center justify-between mb-1">'
      + '<span class="text-sm font-semibold">' + esc(r.name || r.id) + '</span>'
      + '<span class="text-[10px] px-2 py-0.5 rounded bg-slate-700/40 text-slate-300 shrink-0 ml-2">' + esc(typeLabel) + '</span>'
      + '</div>'
      + '<div class="text-xs text-slate-400 leading-relaxed mb-2">' + (r.description ? esc(r.description) : '') + '</div>'
      + (r.usage ? '<div class="text-xs text-slate-500 leading-relaxed mb-2"><span class="text-slate-400">用法：</span>' + esc(r.usage) + '</div>' : '')
      + '<div class="text-[10px] text-slate-500 mb-3">大小：' + _fmtBytes(r.size) + ' ｜ 更新：' + esc(r.updated || '—') + '</div>'
      + '<button class="mt-auto px-3 py-1.5 rounded text-sm bg-[#4f8cff] hover:bg-[#3d78e6] text-white self-start" onclick="downloadResource(\'' + escAttr(r.id) + '\')">下载</button>'
      + '</div>';
  }).join('');
}

// 下载资源：fetch 拿 blob 后触发浏览器下载（跨域下 download 属性更可靠）
async function downloadResource(id) {
  if (!id) return;
  try {
    const url = API_BASE + '/api/resources/' + encodeURIComponent(id) + '/download';
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) { toast('下载失败：HTTP ' + r.status, 'err', 6000); return; }
    const blob = await r.blob();
    const cd = r.headers.get('content-disposition') || '';
    const m = /filename="?([^";]+)"?/.exec(cd);
    const name = (m && m[1]) ? m[1] : (id + '.zip');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
    toast('开始下载：' + name, 'ok', 3000);
  } catch (e) {
    toast('下载失败：' + (e.message || e), 'err', 6000);
  }
}

// 上传资源弹窗（仅管理员可达；按钮显隐由 _isAdminUser 控制）
function showUploadResourceModal() {
  if (!_isAdminUser()) { toast('上传资源需要平台管理员权限', 'err', 4000); return; }
  const body = ''
    + '<div class="space-y-3">'
    + '<div><label class="text-xs text-slate-400">资源包（zip，必填）</label>'
    + '<input type="file" id="resUploadFile" accept=".zip,application/zip" class="mt-1 w-full text-xs text-slate-300 file:mr-2 file:px-3 file:py-1.5 file:rounded file:border-0 file:bg-slate-700/60 file:text-slate-200 file:text-xs file:font-medium hover:file:bg-slate-600/60"></div>'
    + '<div><label class="text-xs text-slate-400">资源名称（必填）</label>'
    + '<input id="resUploadName" class="mt-1 w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200" placeholder="如：本体建模方案向导 (Skill)" /></div>'
    + '<div><label class="text-xs text-slate-400">资源 id（可选，留空自动从文件名推导；仅小写字母/数字/短横线/下划线）</label>'
    + '<input id="resUploadId" class="mt-1 w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200" placeholder="如：ontology-modeling-wizard" /></div>'
    + '<div><label class="text-xs text-slate-400">资源描述</label>'
    + '<textarea id="resUploadDesc" rows="3" class="mt-1 w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200" placeholder="用途说明，将展示在资源卡片上"></textarea></div>'
    + '<div><label class="text-xs text-slate-400">用法</label>'
    + '<textarea id="resUploadUsage" rows="2" class="mt-1 w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200" placeholder="下载后如何使用"></textarea></div>'
    + '<div class="flex justify-end gap-2 pt-1">'
    + '<button class="px-3 py-1.5 rounded text-sm bg-slate-700 hover:bg-slate-600" onclick="closeModal()">取消</button>'
    + '<button class="px-3 py-1.5 rounded text-sm bg-[#4f8cff] hover:bg-[#3d78e6] text-white" onclick="uploadResource()">上传</button>'
    + '</div></div>';
  showModal('上传资源', body);
}

// 提交上传资源
async function uploadResource() {
  if (!_isAdminUser()) { toast('上传资源需要平台管理员权限', 'err', 4000); return; }
  const fileInput = $('resUploadFile');
  const name = ($('resUploadName')?.value || '').trim();
  const id = ($('resUploadId')?.value || '').trim();
  const description = ($('resUploadDesc')?.value || '').trim();
  const usage = ($('resUploadUsage')?.value || '').trim();
  if (!fileInput.files || !fileInput.files[0]) return toast('请选择 zip 资源包', 'info');
  if (!name) return toast('请填写资源名称', 'info');
  const formData = new FormData();
  formData.append('file', fileInput.files[0]);
  formData.append('name', name);
  if (id) formData.append('id', id);
  formData.append('description', description);
  formData.append('usage', usage);
  try {
    await api('/api/resources', { method: 'POST', body: formData, projectId: null });
    closeModal();
    toast('资源上传成功', 'ok', 3000);
    loadResources();
  } catch (e) {
    toast('上传失败：' + (e.message || e), 'err', 6000);
  }
}

function toast(message, type = 'info', duration = 4000) {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  const title = type === 'ok' ? '成功' : type === 'err' ? '错误' : '提示';
  // GAP-02：错误文案可能多行（通俗解释/建议/原始信息），换行渲染为 <br>
  el.innerHTML = '<div class="font-medium mb-1">' + title + '</div><div>'
    + String(message).replace(/\n/g, '<br>') + '</div>';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), duration);
}

// GAP-02：能力执行运行时错误码 → [通俗解释, 修复建议]
// （与 backend/capabilities/expr_parser.py 的 E_* 常量对应）
const RUNTIME_ERROR_ZH = {
  SYNTAX_ERROR: ['表达式语法不正确', '检查括号配对与函数写法；可用「校验」按钮先自检'],
  UNKNOWN_FUNCTION: ['使用了白名单之外的函数', '查看能力公式支持的函数列表，换用受支持的函数'],
  UNKNOWN_IDENTIFIER: ['表达式引用了不存在的字段/标识符', '检查字段名拼写，确认该字段在本体对象中存在'],
  ARG_COUNT_ERROR: ['函数参数个数不对', '对照函数签名修正参数个数'],
  CONSTANT_DIV_ZERO: ['常量折叠阶段除数为 0', '修正表达式中的常量除数'],
  REF_BAD_ARGUMENT: ['引用(ref)参数不合法', '检查 ref() 的被引用能力名与参数'],
  TYPE_ERROR: ['运算两侧类型不匹配', '用 num()/str() 等转换函数统一类型'],
  DIV_ZERO: ['执行时除数为 0', '给分母加守卫（如 if_null(denom, 0) 后判零分支）'],
  LOOKUP_NOT_FOUND: ['lookup 未找到匹配记录', '确认被查找数据集存在该键值；数据未导入时先在实例导入页补数据'],
  LOOKUP_AMBIGUOUS: ['lookup 命中多条记录（歧义）', '用更精确的查找键（复合键）定位唯一记录'],
  MISSING_INPUT_ATTR: ['实例缺少表达式引用的必填输入属性', '在实例数据中补齐缺失字段；可选字段用 if_null()/has_attr() 守卫或内联到 if() 条件'],
  REF_NOT_RESOLVED: ['引用的能力/属性无法解析', '确认被引用能力已发布且引用 id/版本正确（下游引用上游必须先发布上游）'],
};
function capErrZh(code) {
  if (!code) return null;
  return RUNTIME_ERROR_ZH[code] || null;
}
function capErrFriendlyHtml(code, message) {
  // 返回「通俗解释＋建议」HTML 片段（含原始码/信息的小字行）
  const hit = capErrZh(code);
  if (!hit) return message ? '<div class="text-slate-600 text-[11px]">' + esc(message) + '</div>' : '';
  return '<div class="text-[11px]">'
    + '<span class="text-amber-300">' + esc(hit[0]) + '</span>'
    + '<div class="text-slate-500">建议：' + esc(hit[1]) + '</div>'
    + '<div class="text-slate-600">' + esc(code) + (message ? ' — ' + esc(message) : '') + '</div>'
    + '</div>';
}

async function loadOntologies() {
  const j = await api('/api/ontologies?page=1&pageSize=100');
  state.ontologies = j.data.items || [];
  renderOntologyList();
  renderOntologySelects();
  refreshDocTargetOptions();
}

function setFilter(f) {
  state.filter = f;
  ['filterAll', 'filterActive', 'filterDraft'].forEach(id => $(id).classList.toggle('active', id === 'filter' + (f[0].toUpperCase() + f.slice(1))));
  renderOntologyList();
}

function renderOntologyList() {
  const el = $('ontologyList');
  let items = state.ontologies;
  if (state.filter !== 'all') items = items.filter(o => (o.status || 'active') === state.filter);
  if (!items.length) { el.innerHTML = '<div class="text-sm text-slate-500">暂无本体</div>'; return; }
  el.innerHTML = items.map(o => {
    const status = o.status || 'active';
    return '<div class="group p-2 rounded-lg hover:bg-slate-800/60 cursor-pointer border border-transparent hover:border-slate-700 ' + (state.currentOntology?.id === o.id ? 'bg-slate-800 border-slate-700' : '') + '" onclick="selectOntology(' + JSON.stringify(o).replace(/"/g, '&quot;') + ')">' +
      '<div class="flex justify-between items-center"><span class="font-medium text-sm">' + esc(o.name) + '</span><span class="flex gap-1">' + (o.generation_mode === 'fallback' ? '<span class="badge draft" title="LLM 不可用，结果为确定性关键词抽取兜底，非 AI 产出">模板兜底</span>' : '') + '<span class="badge ' + status + '">' + (status === 'draft' ? '草稿' : '已发布') + '</span></span></div>' +
      '<div class="text-xs text-slate-500">' + o.id + ' · ' + (o.objects?.length || 0) + ' 对象</div>' +
      '<div class="mt-1 flex gap-3 text-xs opacity-0 group-hover:opacity-100 hover:opacity-100">' +
        '<span class="text-sky-400" onclick="event.stopPropagation(); editListOntology(&quot;' + o.id + '&quot;)">编辑</span>' +
        '<span class="text-red-400" onclick="event.stopPropagation(); deleteListOntology(&quot;' + o.id + '&quot;)">删除</span>' +
      '</div>' +
    '</div>';
  }).join('');
}

function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function renderOntologySelects() {
  const active = state.ontologies.filter(o => (o.status || 'active') === 'active');
  const opts = active.map(o => '<option value="' + o.id + '">' + esc(o.name) + '</option>').join('');
  ['ingestOntology', 'graphOntology', 'inferOntology', 'qyOntology', 'capOntology'].forEach(id => {
    const sel = $(id);
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = opts;
    // 若旧值仍存在于新选项中则保留，否则重置
    if (prev && active.find(o => o.id === prev)) {
      sel.value = prev;
    }
  });
}

// ---------------------------------------------------------------- V2-15 开放查询（M4-B）
let qyTab = 'sparql';
let qyObjects = [];
const QY_TAB_IDS = { sparql: 'qyTabSparql', rest: 'qyTabRest', graphql: 'qyTabGql' };
const QY_PANE_IDS = { sparql: 'qyPaneSparql', rest: 'qyPaneRest', graphql: 'qyPaneGql' };

function switchQyTab(t) {
  qyTab = t;
  Object.entries(QY_PANE_IDS).forEach(([k, id]) => $(id).classList.toggle('hidden', k !== t));
  Object.entries(QY_TAB_IDS).forEach(([k, id]) => $(id).classList.toggle('active', k === t));
}

async function qyOntologyChanged() {
  const sel = $('qyOntology');
  const oid = sel && sel.value;
  const status = $('qyStatus');
  if (!oid) { status.textContent = ''; qyObjects = []; return; }
  try {
    status.textContent = '加载对象类型…';
    const j = await api('/api/ontologies/' + oid);
    qyObjects = (j.data && j.data.objects) || [];
    $('qyRestType').innerHTML = '<option value="">全部对象类型</option>' +
      qyObjects.map(o => '<option value="' + esc(o.id) + '">' + esc(o.name) + ' (' + esc(o.id) + ')</option>').join('');
    status.textContent = qyObjects.length + ' 个对象类型 · 命名图 urn:ontology:' + oid;
  } catch (e) {
    status.textContent = '加载失败: ' + (e && e.message || e);
  }
}

function qyQs() {
  // project_id 由 api() 自动注入，此处只带 ontology_id
  return 'ontology_id=' + encodeURIComponent($('qyOntology').value || '');
}

async function qyRun(kind) {
  const oid = $('qyOntology').value;
  const status = $('qyStatus');
  if (!oid) { toast('err', '请先选择本体'); return; }
  let url, opt, outId;
  if (kind === 'sparql') {
    url = '/api/query/sparql?' + qyQs();
    opt = { method: 'POST', body: JSON.stringify({ ontology_id: oid, query: $('qySparql').value }) };
    outId = 'qySparqlResult';
  } else if (kind === 'rest') {
    url = '/api/query/instances?' + qyQs() +
      '&page=' + (parseInt($('qyRestPage').value) || 1) +
      '&pageSize=' + (Math.min(parseInt($('qyRestPageSize').value) || 20, 200));
    const ot = $('qyRestType').value;
    if (ot) url += '&object_type=' + encodeURIComponent(ot);
    const f = $('qyRestFilter').value.trim();
    if (f) url += '&filter=' + encodeURIComponent(f);
    opt = undefined; outId = 'qyRestResult';
  } else {
    url = '/api/query/graphql?' + qyQs();
    opt = { method: 'POST', body: JSON.stringify({ ontology_id: oid, query: $('qyGql').value }) };
    outId = 'qyGqlResult';
  }
  try {
    status.textContent = '执行中…';
    const j = await api(url, opt);
    $(outId).textContent = JSON.stringify(j, null, 2);
    status.textContent = '完成 ' + new Date().toLocaleTimeString();
  } catch (e) {
    $(outId).textContent = String(e && e.message || e);
    status.textContent = '失败';
  }
}

function selectOntology(o) {
  try { _recordEditBase(o); } catch (e) { /* 基线记录失败不阻断 */ }
  state.currentOntology = o;
  renderOntologyList();
  $('detailPanel').classList.remove('hidden');
  $('editorCard').classList.add('hidden');
  $('detailTitle').textContent = o.name;
  const status = o.status || 'active';
  $('detailBadge').textContent = status === 'draft' ? '草稿' : '已发布';
  $('detailBadge').className = 'badge ' + status;
  const genMode = o.generation_mode === 'fallback' ? ' · 模板兜底(非AI)' : '';
  $('detailMeta').textContent = o.id + ' · ' + (o.modeling_type || 'manual') + genMode + ' · ' + (o.objects?.length || 0) + ' 对象 · v' + o.version;
  $('detailBody').textContent = JSON.stringify(o, null, 2);
  $('validateResult').classList.add('hidden');
  $('btnPublish').classList.toggle('hidden', status !== 'draft');
  renderOntologySharing(o); // V2-06：共享等级（M2-C）
}

// ---- V2-06 / M2-C：本体共享等级（schema 只读共享，实例永不共享）----
const SHARING_LABELS = { private: '私有（仅本人）', project: '项目组共享', department: '部门共享', public: '公开' };

function _meUser() {
  return state.session?.user || null;
}

function _parseVer(v) {
  const m = String(v || '1.0').split('.');
  return { major: parseInt(m[0] || '1', 10) || 1, minor: parseInt(m[1] || '0', 10) || 0 };
}

function _nextMajorVersion(o) {
  const p = _parseVer(o?.published_version || o?.version);
  return (p.major + 1) + '.0';
}

function _isOntologyOwner(o) {
  const me = _meUser();
  if (!me) return true; // dev/未启用鉴权：不限制
  return me.role === 'admin' || (o.owner || '') === me.username || !o.owner;
}

function renderOntologySharing(o) {
  const el = $('detailSharing');
  if (!el) return;
  const sharing = o.sharing || 'department';
  const me = _meUser();
  const canManage = !me || me.role === 'admin' || (o.owner || '') === me.username || !o.owner;
  const members = (o.shared_with || []).join(', ');
  let html = '<div class="flex items-center gap-2 flex-wrap text-xs">'
    + '<span class="text-slate-400">共享等级：</span>'
    + '<span class="badge">' + esc(SHARING_LABELS[sharing] || sharing) + '</span>';
  if (sharing === 'project' && members) html += '<span class="text-slate-500">成员：' + esc(members) + '</span>';
  if (o.owner) html += '<span class="text-slate-500">建模人：' + esc(o.owner) + '</span>';
  if (o.status === 'active') {
    html += '<span class="text-slate-500">已发布版本：' + esc(o.published_version || o.version || '-') + '</span>';
  }
  html += '<span class="text-slate-600" title="共享仅授 schema 只读；实例永不共享（INV-2）；上传型实例内容默认仅上传者可读">仅 schema 只读</span>';
  if (canManage) {
    html += '<button class="btn secondary text-xs" onclick="showSharingEditor()">调整</button>';
  }
  if (canManage && o.status === 'active') {
    // V2-07：进入表单编辑；已发布本体直编被后端 409 拦截，修改经表单内「提交变更」走变更提案
    html += '<button class="btn secondary text-xs" onclick="editCurrentOntology()">提交变更（V2-07）</button>';
  }
  html += '</div>';
  html += '<div id="sharingEditor" class="hidden mt-2 p-2 rounded border border-slate-700 bg-slate-900/60 space-y-2">'
    + '<div class="flex items-center gap-2 text-xs"><span class="text-slate-400">等级</span>'
    + '<select id="sharingLevel" class="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs" onchange="onSharingLevelChange()">'
    + Object.keys(SHARING_LABELS).map(k => '<option value="' + k + '">' + SHARING_LABELS[k] + '</option>').join('')
    + '</select></div>'
    + '<div id="sharingMembersRow" class="flex items-center gap-2 text-xs hidden"><span class="text-slate-400">成员</span>'
    + '<input id="sharingMembers" class="flex-1 bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs" placeholder="用户名，逗号分隔（可跨部门）" /></div>'
    + '<div class="flex gap-2"><button class="btn text-xs" onclick="saveOntologySharing()">保存</button>'
    + '<button class="btn secondary text-xs" onclick="hideSharingEditor()">取消</button></div>'
    + '<p class="text-[11px] text-slate-500">私有=仅本人可见；项目组=指定成员（可跨部门）；部门=本部门全员；公开=全部用户。变更即时生效并留审计。</p>'
    + '</div>';
  html += '<div id="changesetEditor" class="hidden mt-2 p-2 rounded border border-slate-700 bg-slate-900/60 space-y-2">'
    + '<p class="text-[11px] text-slate-400">将当前加载的模型提交为变更提案（V2-07）：兼容变更（新增可选属性/放宽取值范围/新增对象等）自动直接升小版本发布；不兼容变更（删属性/改类型/主键变化/收窄范围/删对象等）须填写目标大版本并进入审批，通过前对外仍是旧版本。</p>'
    + '<div class="flex items-center gap-2 text-xs"><span class="text-slate-400">目标版本</span>'
    + '<input id="csTargetVersion" class="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs" placeholder="不兼容变更必填，如 ' + esc(_nextMajorVersion(o)) + '" />'
    + '<span class="text-slate-500">当前版本 ' + esc(o.version || '-') + '</span></div>'
    + '<div class="flex items-center gap-2 text-xs"><span class="text-slate-400">备注</span>'
    + '<input id="csNote" class="flex-1 bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs" placeholder="变更说明（可选）" /></div>'
    + '<div class="flex gap-2"><button class="btn text-xs" onclick="submitChangeset()">提交</button>'
    + '<button class="btn secondary text-xs" onclick="showChangesetEditor()">取消</button></div>'
    + '</div>';
  el.innerHTML = html;
  $('sharingLevel').value = sharing;
  if (members) $('sharingMembers').value = members;
  onSharingLevelChange();
}

function showSharingEditor() { $('sharingEditor').classList.remove('hidden'); }
function hideSharingEditor() { $('sharingEditor').classList.add('hidden'); }
function onSharingLevelChange() {
  const row = $('sharingMembersRow');
  if (row) row.classList.toggle('hidden', $('sharingLevel').value !== 'project');
}

async function saveOntologySharing() {
  const o = state.currentOntology;
  if (!o) return;
  const sharing = $('sharingLevel').value;
  const body = { sharing };
  if (sharing === 'project') {
    body.shared_with = ($('sharingMembers').value || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);
    if (!body.shared_with.length) { toast('项目组共享必须指定至少一个成员', 'warn'); return; }
  }
  try {
    await api('/api/ontologies/' + o.id + '/sharing', { method: 'PATCH', body: JSON.stringify(body) });
    const j = await api('/api/ontologies/' + o.id);
    state.currentOntology = j.data;
    const idx = state.ontologies.findIndex(x => x.id === o.id);
    if (idx >= 0) state.ontologies[idx] = j.data;
    renderOntologyList();
    selectOntology(j.data);
    toast('共享等级已更新：' + (SHARING_LABELS[sharing] || sharing), 'ok');
  } catch (e) {
    const inv = e.details?.invalid_users;
    toast('共享调整失败: ' + e.message + (inv ? '（无效账号: ' + inv.join(', ') + '）' : ''), 'err', 6000);
  }
}

// ---- V2-07 / M2-E：变更审批（changeset）----
const CS_STATUS_LABELS = { pending: '待审批', approved: '已通过', rejected: '已拒绝', withdrawn: '已撤回', abandoned: '已放弃', archived: '已归档' };
const CS_KIND_LABELS = {
  object_added: '新增对象', object_removed: '删除对象', stable_key_changed: '主键(stable_key)变化',
  parent_changed: '父对象变化', attribute_added: '新增属性', attribute_removed: '删除属性',
  attribute_type_changed: '属性类型变化', attribute_required_changed: '必填性变化',
  constraint_widened: '取值范围放宽', constraint_narrowed: '取值范围收窄',
  relation_added: '新增关系', relation_removed: '删除关系', relation_changed: '关系变化',
  constraint_added: '新增业务约束', constraint_removed: '删除业务约束', constraint_modified: '业务约束修改',
  function_added: '新增函数', function_removed: '删除函数',
};

function _csKindLabel(kind) { return CS_KIND_LABELS[kind] || kind; }

async function loadChangesets() {
  const el = $('csList');
  if (!el) return;
  const status = $('csFilterStatus') ? $('csFilterStatus').value : '';
  try {
    const j = await api('/api/changesets' + (status ? '?status=' + encodeURIComponent(status) : ''));
    const items = (j.data && j.data.items) || [];
    $('csDetail').classList.add('hidden');
    if (!items.length) { el.innerHTML = '<p class="text-xs text-slate-500">暂无变更审批记录</p>'; return; }
    let html = '<table class="w-full text-xs"><thead><tr class="text-slate-400 border-b border-slate-800">'
      + '<th class="text-left py-1 pr-2">ID</th><th class="text-left pr-2">本体</th><th class="text-left pr-2">目标版本</th>'
      + '<th class="text-left pr-2">兼容性</th><th class="text-left pr-2">状态</th><th class="text-left pr-2">提交人</th>'
      + '<th class="text-left pr-2">提交时间</th><th class="text-left pr-2">处理人</th><th class="text-left pr-2">备注/拒绝原因</th><th></th></tr></thead><tbody>';
    for (const c of items) {
      const verdict = c.diff?.compatible ? '<span class="text-emerald-400">兼容</span>' : '<span class="text-rose-400">不兼容</span>';
      const who = c.status === 'approved' ? (c.approved_by || '-') : c.status === 'rejected' ? (c.rejected_by || '-') : '-';
      const why = c.reject_reason ? '<span class="text-rose-300">' + esc(c.reject_reason) + '</span>' : esc(c.note || '');
      html += '<tr class="border-b border-slate-800/60 hover:bg-slate-900/40">'
        + '<td class="py-1 pr-2 font-mono">' + esc(c.id) + '</td>'
        + '<td class="pr-2">' + esc(c.ontology_name || c.ontology_id) + '</td>'
        + '<td class="pr-2">' + esc(c.target_version || '-') + '</td>'
        + '<td class="pr-2">' + verdict + '（' + (c.diff?.changes?.length || 0) + ' 项变更）</td>'
        + '<td class="pr-2"><span class="badge">' + esc(CS_STATUS_LABELS[c.status] || c.status) + '</span></td>'
        + '<td class="pr-2">' + esc(c.submitted_by) + '</td>'
        + '<td class="pr-2">' + esc(c.submitted_at || '') + '</td>'
        + '<td class="pr-2">' + esc(who) + '</td>'
        + '<td class="pr-2 max-w-[220px] truncate" title="' + esc(c.reject_reason || c.note || '') + '">' + why + '</td>'
        + '<td class="whitespace-nowrap"><button class="btn secondary text-[11px]" onclick="showChangeset(\'' + c.id + '\')">详情</button></td>'
        + '</tr>';
    }
    el.innerHTML = html + '</tbody></table>';
  } catch (e) {
    toast('加载变更审批失败: ' + e.message, 'err');
  }
}

let _csOpenId = null;

async function showChangeset(cid) {
  const box = $('csDetail');
  if (!box) return;
  _csOpenId = cid;
  box.classList.remove('hidden');
  box.innerHTML = '<p class="text-xs text-slate-500">加载中…</p>';
  let c;
  try {
    const j = await api('/api/changesets/' + cid);
    c = j.data;
  } catch (e) { box.innerHTML = '<p class="text-xs text-rose-400">' + esc(e.message) + '</p>'; return; }
  const ch = (c.diff?.changes || []);
  let rows = '';
  for (const x of ch) {
    const cls = x.compatible ? 'text-emerald-400' : 'text-rose-400';
    rows += '<tr class="border-b border-slate-800/60"><td class="py-1 pr-2"><span class="' + cls + '">'
      + (x.compatible ? '兼容' : '不兼容') + '</span></td><td class="pr-2">' + esc(_csKindLabel(x.kind)) + '</td>'
      + '<td class="pr-2 font-mono">' + esc(x.object_id || '') + '</td><td class="pr-2 font-mono">' + esc(x.attribute_id || '') + '</td>'
      + '<td class="pr-2 text-slate-400">' + esc(x.detail || '') + '</td></tr>';
  }
  const me = _meUser() || {};
  const canReview = me.role === 'admin' || me.role === 'reviewer';
  const isSubmitter = me.username === c.submitted_by;
  let acts = '';
  if (c.status === 'pending') {
    if (canReview && me.username !== c.submitted_by) {
      acts += '<button class="btn text-xs" onclick="csAct(\'' + c.id + '\',\'approve\')">通过</button> '
        + '<button class="btn secondary text-xs" onclick="csAskReject(\'' + c.id + '\')">拒绝（须理由）</button>';
    }
    if (isSubmitter) {
      acts += ' <button class="btn secondary text-xs" onclick="csAct(\'' + c.id + '\',\'withdraw\')">撤回</button> '
        + '<button class="btn secondary text-xs" onclick="csAct(\'' + c.id + '\',\'abandon\')">放弃</button>';
    }
  }
  const proc = c.status === 'approved' ? ('审批通过：' + (c.approved_by || '-') + ' @ ' + (c.approved_at || '-'))
    : c.status === 'rejected' ? ('审批拒绝：' + (c.rejected_by || '-') + ' @ ' + (c.rejected_at || '-') + '，理由：' + (c.reject_reason || '-'))
    : c.status === 'archived' ? ('已归档：' + (c.archived_reason || '')) : '';
  box.innerHTML = '<div class="p-3 rounded border border-slate-700 bg-slate-900/60 text-xs space-y-2">'
    + '<div class="flex items-center gap-2 flex-wrap"><span class="badge">' + esc(CS_STATUS_LABELS[c.status] || c.status) + '</span>'
    + '<span>本体：<b>' + esc(c.ontology_name || c.ontology_id) + '</b></span>'
    + '<span>基线版本：' + esc(c.base_version || '-') + ' → 目标版本：<b>' + esc(c.target_version || '-') + '</b></span>'
    + '<span>提交：' + esc(c.submitted_by) + ' @ ' + esc(c.submitted_at || '') + '</span>'
    + (proc ? '<span>' + esc(proc) + '</span>' : '')
    + (c.note ? '<span>备注：' + esc(c.note) + '</span>' : '')
    + '</div>'
    + '<div class="overflow-x-auto"><table class="w-full text-xs"><thead><tr class="text-slate-400 border-b border-slate-800">'
    + '<th class="text-left py-1 pr-2">兼容性</th><th class="text-left pr-2">变更</th><th class="text-left pr-2">对象</th><th class="text-left pr-2">属性</th><th class="text-left pr-2">说明</th></tr></thead><tbody>'
    + (rows || '<tr><td colspan="5" class="py-1 text-slate-500">无变更项</td></tr>') + '</tbody></table></div>'
    + (acts ? '<div class="flex gap-2 pt-1">' + acts + '</div>' : '')
    + '</div>';
}

function csAskReject(cid) {
  const reason = prompt('拒绝理由（必填，TC-07-02）：');
  if (reason === null) return;
  csAct(cid, 'reject', reason.trim());
}

async function csAct(cid, act, reason) {
  try {
    const body = {};
    if (act === 'reject') body.reason = reason;
    await api('/api/changesets/' + cid + '/' + act, { method: 'POST', body: JSON.stringify(body) });
    toast(act === 'approve' ? '审批通过，已发布大版本' : act === 'reject' ? '已拒绝（整组驳回）' : act === 'withdraw' ? '已撤回' : '已放弃', 'ok');
    await loadChangesets();
    if (_csOpenId === cid) showChangeset(cid).catch(() => {});
  } catch (e) {
    toast('操作失败: ' + e.message, 'err', 6000);
  }
}

// 建模页：提交变更（V2-07）——以当前加载的本体模型为提案
function showChangesetEditor() {
  const el = $('changesetEditor');
  if (!el) return;
  el.classList.toggle('hidden');
}
// 表单内打开变更提案编辑器（editCurrentOntology 对已发布本体已把编辑器移入表单卡片；
// 提案模型由 submitChangeset 从表单编辑收集，而非已加载模型）
function openChangesetFromForm() {
  const el = $('changesetEditor');
  if (!el) return;
  el.classList.remove('hidden');
  el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function submitChangeset() {
  const o = state.currentOntology;
  if (!o) return;
  const note = ($('csNote') || {}).value ? $('csNote').value.trim() : '';
  const targetVersion = ($('csTargetVersion') || {}).value ? $('csTargetVersion').value.trim() : '';
  let model;
  if (!$('editorCard').classList.contains('hidden')) {
    // V2-07：表单内提交（已发布本体直编被 409 拦截，唯一修改通道）——
    // 提案模型取表单编辑结果；否则不兼容变更永远无法进入变更单（TCE2E-06 联测缺口修复）
    model = Object.assign(collectFormOntology(), { functions: o.functions || [] });
  } else {
    model = {
      name: o.name, description: o.description || '',
      objects: o.objects || [], constraints: o.constraints || [], functions: o.functions || [],
    };
  }
  try {
    const j = await api('/api/ontologies/' + o.id + '/changesets', {
      method: 'POST', body: JSON.stringify({ model, note, target_version: targetVersion || null }),
    });
    const r = j.data || {};
    if (r.status === 'published') {
      toast('兼容变更已直接发布：v' + r.version + '（' + (r.diff?.changes?.length || 0) + ' 项变更）', 'ok', 6000);
      const fresh = await api('/api/ontologies/' + o.id);
      state.currentOntology = fresh.data;
      const idx = state.ontologies.findIndex(x => x.id === o.id);
      if (idx >= 0) state.ontologies[idx] = fresh.data;
      renderOntologyList();
      selectOntology(fresh.data);
    } else {
      toast('不兼容变更：已提交 v' + (r.target_version || '?') + ' 大版本审批（' + (r.diff?.changes?.length || 0) + ' 项变更），通过前对外仍是旧版本', 'warn', 8000);
      if (!$('editorCard').classList.contains('hidden')) {
        // 表单内提交后回到详情面板：展示当前对外仍是旧版本，变更单待审批
        $('changesetEditor').classList.add('hidden');
        closeEditor();
        const idx = state.ontologies.findIndex(x => x.id === o.id);
        if (idx >= 0) selectOntology(state.ontologies[idx]);
      }
    }
  } catch (e) {
    const d = e.details || {};
    const br = (d.breaking_changes || []).map(x => _csKindLabel(x.kind) + (x.attribute_id ? ':' + x.attribute_id : '')).join('，');
    toast('提交失败: ' + e.message + (br ? '（不兼容项：' + br + '）' : ''), 'err', 8000);
  }
}

// ---- V2-09 / M2-D：审计日志页（admin）----
let auditPage = 1;
let auditPageSize = 30;

function _auditQuery(withPage) {
  const q = new URLSearchParams();
  const g = id => { const el = $(id); return el ? el.value.trim() : ''; };
  const actor = g('auditActor'); if (actor) q.set('actor', actor);
  const action = g('auditAction'); if (action) q.set('action', action);
  const target = g('auditTarget'); if (target) q.set('target', target);
  const start = g('auditStart'); if (start) q.set('start', start + 'T00:00:00');
  const end = g('auditEnd'); if (end) q.set('end', end + 'T23:59:59');
  if (withPage) { q.set('page', String(auditPage)); q.set('page_size', String(auditPageSize)); }
  return q;
}

async function loadAuditLog(page) {
  if (page) auditPage = page;
  const table = $('auditTable');
  if (!table) return;
  try {
    const j = await api('/api/audit?' + _auditQuery(true).toString());
    const d = j.data || {};
    const items = d.items || [];
    $('auditSummary').textContent = '共 ' + (d.total || 0) + ' 条（第 ' + (d.page || 1) + ' 页）· 点击行查看前值/后值';
    if (!items.length) { table.innerHTML = '<p class="text-xs text-slate-500">无匹配记录</p>'; $('auditPager').innerHTML = ''; $('auditDetail').classList.add('hidden'); return; }
    let html = '<table class="w-full text-xs"><thead><tr class="text-slate-400 border-b border-slate-800">'
      + '<th class="text-left py-1 pr-2">时间</th><th class="text-left pr-2">操作者</th><th class="text-left pr-2">角色</th>'
      + '<th class="text-left pr-2">动作</th><th class="text-left pr-2">对象</th><th class="text-left pr-2">项目</th><th class="text-left pr-2">前值/后值</th></tr></thead><tbody>';
    for (const r of items) {
      const hasBA = (r.before !== null && r.before !== undefined) || (r.after !== null && r.after !== undefined);
      html += '<tr class="border-b border-slate-800/60 hover:bg-slate-900/40 cursor-pointer" onclick="showAuditRow(\'' + r.id + '\')">'
        + '<td class="py-1 pr-2 whitespace-nowrap">' + esc(r.ts || '') + '</td>'
        + '<td class="pr-2">' + esc(r.actor) + '</td>'
        + '<td class="pr-2">' + esc(r.actor_role || '-') + '</td>'
        + '<td class="pr-2 font-mono">' + esc(r.action) + '</td>'
        + '<td class="pr-2">' + esc(r.target_type ? r.target_type + '/' : '') + esc(r.target_id || r.target_name || '') + '</td>'
        + '<td class="pr-2">' + esc(r.project_id || '-') + '</td>'
        + '<td class="pr-2">' + (hasBA ? '<span class="text-sky-400">查看 diff</span>' : '-') + '</td>'
        + '</tr>';
    }
    table.innerHTML = html + '</tbody></table>';
    _auditItemsCache = items;
    const pages = Math.max(1, Math.ceil((d.total || 0) / auditPageSize));
    let pg = '';
    if (pages > 1) {
      pg += '<button class="btn secondary text-[11px]" ' + (auditPage <= 1 ? 'disabled' : '') + ' onclick="loadAuditLog(' + (auditPage - 1) + ')">上一页</button>';
      pg += '<span>第 ' + auditPage + ' / ' + pages + ' 页</span>';
      pg += '<button class="btn secondary text-[11px]" ' + (auditPage >= pages ? 'disabled' : '') + ' onclick="loadAuditLog(' + (auditPage + 1) + ')">下一页</button>';
    }
    $('auditPager').innerHTML = pg;
  } catch (e) {
    table.innerHTML = '<p class="text-xs text-rose-400">加载审计日志失败: ' + esc(e.message) + '</p>';
  }
}

let _auditItemsCache = [];

async function showAuditRow(id) {
  const box = $('auditDetail');
  if (!box) return;
  let r = (_auditItemsCache || []).find(x => x.id === id);
  if (!r) {
    try {
      const j = await api('/api/audit?target_id=' + encodeURIComponent(id) + '&page_size=1');
      r = ((j.data && j.data.items) || [])[0];
    } catch (e) { /* ignore */ }
  }
  if (!r) { box.innerHTML = '<p class="text-xs text-rose-400">未找到该记录</p>'; return; }
  box.classList.remove('hidden');
  const pre = v => v === null || v === undefined ? '<i class="text-slate-600">（空）</i>'
    : '<pre class="text-[11px] overflow-x-auto p-2 rounded bg-slate-950/70 max-h-64 overflow-y-auto">' + esc(JSON.stringify(v, null, 2)) + '</pre>';
  box.innerHTML = '<div class="p-3 rounded border border-slate-700 bg-slate-900/60 text-xs space-y-2">'
    + '<div class="flex items-center gap-3 flex-wrap text-slate-400">'
    + '<span>' + esc(r.ts) + '</span><span>操作者：<b class="text-slate-200">' + esc(r.actor) + '</b>（' + esc(r.actor_role || '-') + '）</span>'
    + '<span>动作：<span class="font-mono text-sky-300">' + esc(r.action) + '</span></span>'
    + '<span>对象：' + esc(r.target_type || '-') + '/' + esc(r.target_id || r.target_name || '') + '</span>'
    + '<span>项目：' + esc(r.project_id || '-') + '</span>'
    + (r.tenant_id ? '<span>租户：' + esc(r.tenant_id) + '</span>' : '')
    + '</div>'
    + '<div class="grid grid-cols-2 gap-2"><div><div class="text-slate-400 mb-1">前值（before）</div>' + pre(r.before) + '</div>'
    + '<div><div class="text-slate-400 mb-1">后值（after）</div>' + pre(r.after) + '</div></div>'
    + (r.detail && Object.keys(r.detail).length ? '<div class="text-slate-400 mb-1">detail</div>' + pre(r.detail) : '')
    + '</div>';
}

async function exportAudit(fmt) {
  try {
    const url = API_BASE + '/api/audit/export?' + _auditQuery(false).toString() + '&format=' + fmt;
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw new Error(j.error?.message || ('HTTP ' + r.status));
    }
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'audit-export.' + (fmt === 'jsonl' ? 'jsonl' : 'csv');
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast('已导出 ' + (fmt === 'jsonl' ? 'JSONL' : 'CSV') + '（与检索页同条件）', 'ok');
  } catch (e) {
    toast('导出失败: ' + e.message, 'err');
  }
}

function startCreate() {
  state.currentOntology = null;
  state.editingId = null;
  $('editorCard').classList.remove('hidden');
  $('detailPanel').classList.add('hidden');
  $('editorTitle').textContent = '新建本体';
  $('formName').value = '';
  $('formVersion').value = '1';
  $('formModelingType').value = 'manual';
  $('formDesc').value = '';
  state.formObjects = [{
    id: 'obj_customer', name: '客户', description: '', parent: null,
    attributes: [{ id: 'attr_name', name: '名称', data_type: 'string', required: true, constraints: {} }],
    relations: []
  }];
  globalConstraintRows = [];
  setEditorMode('form');
  renderObjectForms();
  resetTemplatePanel();
}

function resetTemplatePanel() {
  const url = $('tplUrl');
  if (url) url.value = '';
  const err = $('tplError');
  if (err) { err.classList.add('hidden'); err.textContent = ''; }
  const pv = $('tplPreview');
  if (pv) pv.classList.add('hidden');
  const sis = $('tplName');
  if (sis) sis.value = '';
  const tn = $('tblName');
  if (tn) tn.value = '';
  const tf = $('tblFile');
  if (tf) tf.value = '';
  state.externalTpl = null;
  loadLocalTemplates();
}

// GAP-04：本地模板库（内置示例含约束示范＋用户自建模板），一键实例化为可编辑本体草稿
async function loadLocalTemplates() {
  const box = $('localTplList');
  if (!box) return;
  try {
    const j = await api('/api/templates?page_size=50');
    const items = (j.data && j.data.items) || [];
    if (!items.length) {
      box.innerHTML = '<div class="text-xs text-slate-500">暂无模板，可先用「表单建模」建好后到模板管理保存为模板</div>';
      return;
    }
    box.innerHTML = items.map(t => {
      const model = t.model || {};
      const nObj = (model.objects || []).length;
      const nCon = (model.objects || []).reduce((s, o) => s + (o.attributes || []).filter(a => a.constraints && Object.keys(a.constraints).length).length, 0);
      return '<div class="card p-3 border border-slate-700 flex items-center justify-between gap-3">' +
        '<div class="min-w-0">' +
          '<div class="text-sm font-medium truncate">' + esc(t.name || t.id) +
            (t.industry ? ' <span class="badge slate">' + esc(t.industry) + '</span>' : '') +
            (nCon ? ' <span class="badge green" title="模板内含约束示例">约束×' + nCon + '</span>' : '') +
          '</div>' +
          '<div class="text-xs text-slate-500 truncate">' + esc(t.description || '') + ' · ' + nObj + ' 个对象</div>' +
        '</div>' +
        '<button class="btn" onclick="instantiateLocalTemplate(\'' + esc(t.id) + '\')">实例化</button>' +
      '</div>';
    }).join('');
  } catch (e) {
    box.innerHTML = '<div class="text-xs text-red-400">本地模板库加载失败: ' + esc(e.message) + '</div>';
  }
}

async function instantiateLocalTemplate(templateId) {
  try {
    const j = await api('/api/templates/' + encodeURIComponent(templateId) + '/instantiate', { method: 'POST' });
    const ov = j.data;
    toast('已从模板实例化本体草稿: ' + (ov.name || ov.id), 'ok');
    selectOntology(ov);
  } catch (e) {
    toast('模板实例化失败: ' + e.message, 'err');
  }
}

async function previewExternalTemplate() {
  const url = ($('tplUrl').value || '').trim();
  if (!url) { _tplError('请填写模板 URL'); return; }
  const err = $('tplError');
  err.classList.add('hidden');
  try {
    const j = await api('/api/templates/preview-external', { method: 'POST', body: JSON.stringify({ url }) });
    state.externalTpl = j.data;
    _renderTplPreview(j.data);
  } catch (e) {
    _tplError(e.message || '模板加载失败');
  }
}

function _tplError(msg) {
  const err = $('tplError');
  err.textContent = msg;
  err.classList.remove('hidden');
  $('tplPreview').classList.add('hidden');
}

function _renderTplPreview(pv) {
  const summary = $('tplSummary');
  summary.textContent = (pv.name || '（未命名模板）') + ' · ' + pv.object_count + ' 个对象';
  const cont = $('tplObjects');
  cont.innerHTML = (pv.objects || []).map(o =>
    '<div class="card p-3 border border-slate-700">' +
      '<div class="flex justify-between items-center mb-1"><span class="font-medium text-sm">' + esc(o.name) + '</span><span class="text-xs text-slate-500">' + o.id + '</span></div>' +
      (o.business_definition ? '<div class="text-xs text-slate-400 mb-2">' + esc(o.business_definition) + '</div>' : '') +
      '<div class="text-xs text-slate-400">稳定键：' + (o.stable_key || '—') + '</div>' +
      '<div class="mt-2 flex flex-wrap gap-1">' + (o.attributes || []).map(a =>
        '<span class="badge slate" title="' + esc(a.name) + '">' + esc(a.name) + ':' + esc(a.data_type) + (a.required ? '*' : '') + '</span>').join('') + '</div>' +
      ((o.relations || []).length ? '<div class="mt-2 text-xs text-slate-400">关系：' + (o.relations || []).map(r => esc(r.name) + '→' + esc(r.target_object)).join('、') + '</div>' : '') +
    '</div>'
  ).join('');
  $('tplPreview').classList.remove('hidden');
}

async function instantiateExternalTemplate() {
  const url = ($('tplUrl').value || '').trim();
  if (!url) { _tplError('请填写模板 URL'); return; }
  const name = ($('tplName').value || '').trim();
  try {
    $('btnTplInst').disabled = true;
    const j = await api('/api/templates/instantiate-external', { method: 'POST', body: JSON.stringify({ url, name: name || null }) });
    const ov = j.data;
    toast('已从外部模板实例化本体草稿: ' + (ov.name || ov.id), 'ok');
    selectOntology(ov);
  } catch (e) {
    _tplError(e.message || '实例化失败');
  } finally {
    $('btnTplInst').disabled = false;
  }
}

function closeEditor() { $('editorCard').classList.add('hidden'); state.editingId = null; }

function setEditorMode(mode) {
  state.editorMode = mode;
  ['form', 'ai', 'doc', 'table', 'template'].forEach(m => {
    const pan = $('mode' + m[0].toUpperCase() + m.slice(1));
    const tab = $('subtab' + m[0].toUpperCase() + m.slice(1));
    if (pan) pan.classList.toggle('hidden', m !== mode);
    if (tab) tab.classList.toggle('active', m === mode);
  });
  if (mode === 'template') loadLocalTemplates();
}

function renderObjectForms() {
  const container = $('objectForms');
  if (!state.formObjects.length) { container.innerHTML = '<div class="text-sm text-slate-500">点击上方按钮添加对象</div>'; return; }
  const total = state.formObjects.length;
  container.innerHTML = state.formObjects.map((obj, idx) => {
    const attrs = obj.attributes || [];
    const attrHtml = attrs.map((a, aidx) => {
      const hasC = a.constraints && Object.keys(a.constraints).length > 0;
      const op = '<div class="col-span-2 flex gap-1 items-center justify-end">' +
        '<button class="pk-move" title="上移" onclick="moveAttr(' + idx + ',' + aidx + ',-1)"' + (aidx === 0 ? ' disabled' : '') + '>↑</button>' +
        '<button class="pk-move" title="下移" onclick="moveAttr(' + idx + ',' + aidx + ',1)"' + (aidx === attrs.length - 1 ? ' disabled' : '') + '>↓</button>' +
        '<span class="remove-btn" onclick="removeAttr(' + idx + ',' + aidx + ')">删除</span>' +
      '</div>';
      return '<div class="attr-row">' +
        '<div class="grid grid-cols-12 gap-2 items-end">' +
          '<div class="col-span-3 flex items-center gap-1"><span class="pk-badge shrink-0" data-pkbadge="' + idx + ':' + aidx + '" style="display:none" title="该属性将自动设为业务主键 stable_key">🔑 主键</span><input class="w-full attr-id" data-oidx="' + idx + '" data-aidx="' + aidx + '" value="' + esc(a.id) + '" placeholder="attr_name" list="attrIdList" /></div>' +
          '<div class="col-span-3"><input class="w-full attr-name" data-oidx="' + idx + '" data-aidx="' + aidx + '" value="' + esc(a.name) + '" placeholder="名称" list="attrNameList" /></div>' +
          '<div class="col-span-2">' + typeSelect('attr-type', idx, aidx, a.data_type) + '</div>' +
          '<div class="col-span-1"><label class="inline-flex items-center gap-1"><input type="checkbox" class="attr-required" data-oidx="' + idx + '" data-aidx="' + aidx + '" ' + (a.required ? 'checked' : '') + '/> 必填</label></div>' +
          '<div class="col-span-1"><span class="cursor-pointer text-sky-400 text-xs hover:underline" onclick="toggleAttrConstraints(' + idx + ', ' + aidx + ')">约束' + (hasC ? ' <span class="text-amber-400">●</span>' : '') + '</span></div>' +
          op +
        '</div>' +
        attrConstraintRowHtml(a, idx, aidx) +
      '</div>';
    }).join('');
    const relHtml = (obj.relations || []).map((r, ridx) =>
      '<div class="grid grid-cols-12 gap-2 items-end">' +
        '<div class="col-span-3"><label class="text-[10px] text-slate-500">关系 ID（英文/下划线）</label><input class="w-full rel-id" data-oidx="' + idx + '" data-ridx="' + ridx + '" value="' + esc(r.id) + '" placeholder="belongs_to" list="relIdList" /></div>' +
        '<div class="col-span-3"><label class="text-[10px] text-slate-500">显示名称（中文）</label><input class="w-full rel-name" data-oidx="' + idx + '" data-ridx="' + ridx + '" value="' + esc(r.name) + '" placeholder="所属" list="relNameList" /></div>' +
        '<div class="col-span-2"><label class="text-[10px] text-slate-500">目标对象 ID（自动补全）</label><input class="w-full rel-target" data-oidx="' + idx + '" data-ridx="' + ridx + '" value="' + esc(r.target_object) + '" placeholder="obj_department" list="relTargetList" /></div>' +
        '<div class="col-span-2">' + cardSelect('rel-card', idx, ridx, r.cardinality) + '</div>' +
        '<div class="col-span-2 flex gap-1 items-center justify-end">' +
          '<button class="pk-move" title="上移" onclick="moveRel(' + idx + ',' + ridx + ',-1)"' + (ridx === 0 ? ' disabled' : '') + '>↑</button>' +
          '<button class="pk-move" title="下移" onclick="moveRel(' + idx + ',' + ridx + ',1)"' + (ridx === (obj.relations || []).length - 1 ? ' disabled' : '') + '>↓</button>' +
          '<span class="remove-btn" onclick="removeRel(' + idx + ',' + ridx + ')">删除</span>' +
        '</div>' +
      '</div>'
    ).join('');
    return '<div class="object-card" data-oidx="' + idx + '">' +
      '<div class="flex justify-between items-center mb-2"><span class="font-medium text-sm">对象 #' + (idx + 1) + '</span><span class="flex items-center gap-2">' +
        '<button class="pk-move" title="上移对象" onclick="moveObject(' + idx + ',-1)"' + (idx === 0 ? ' disabled' : '') + '>↑</button>' +
        '<button class="pk-move" title="下移对象" onclick="moveObject(' + idx + ',1)"' + (idx === total - 1 ? ' disabled' : '') + '>↓</button>' +
        '<button class="btn secondary" style="padding:2px 8px;font-size:12px" title="新建一个父级为本对象的子对象（parent 预填）" onclick="addChildObject(' + idx + ')">+ 子对象</button><span class="remove-btn" onclick="removeObject(' + idx + ')">删除对象</span></span></div>' +
      '<div class="grid grid-cols-3 gap-3 mb-3">' +
        '<div><label>对象 ID</label><input class="w-full obj-id" data-idx="' + idx + '" value="' + esc(obj.id) + '" placeholder="obj_customer" /></div>' +
        '<div><label>对象名称</label><input class="w-full obj-name" data-idx="' + idx + '" value="' + esc(obj.name) + '" placeholder="客户" /></div>' +
        '<div><label title="上级对象（父类）：编译为 RDFS.subClassOf；父对象必须在本表单内定义">上级对象（父类）</label>' + parentSelectHtml(idx, obj) + '</div>' +
      '</div>' +
      '<div class="mb-2"><label>描述</label><input class="w-full obj-desc" data-idx="' + idx + '" value="' + esc(obj.description || '') + '" /></div>' +
      '<div class="mb-2 flex items-center gap-2 text-xs text-slate-400"><label class="shrink-0" title="V2-03：可显式指定业务主键，选项仅为本对象的 string 属性">业务主键</label>' +
        '<select class="pk-select w-64" data-pkselect="' + idx + '" data-pkvalue="' + esc(obj.stable_key || '') + '" data-pkmanual="' + (obj.stable_key_explicit ? '1' : '0') + '" title="显式指定业务主键（仅 string 属性可选）"></select>' +
        '<span class="pk-origin text-[10px] text-slate-500" data-pkorigin="' + idx + '"></span></div>' +
      '<div class="form-section-title"><span>属性</span><button class="btn" onclick="addAttr(' + idx + ')">+ 属性</button></div>' +
      '<div class="pk-rule text-[10px] text-slate-500 mb-1">主键规则：未显式指定时，第一个「必填 + string」属性将自动设为业务主键（stable_key），属性顺序有意义，可用行内 ↑↓ 调整；也可在上方下拉显式指定（仅 string 属性可选）。<span class="pk-hint" data-pkhint="' + idx + '"></span></div>' +
      // 属性较多时列表底部也有新增入口（与对象列表底部「+ 添加对象」风格一致），无需回滚到区标题
      '<div class="space-y-2 mb-3">' + attrHtml + (attrs.length ? '<button class="btn secondary w-full" onclick="addAttr(' + idx + ')">+ 添加属性</button>' : '') + '</div>' +
      '<div class="form-section-title"><span>关系</span><button class="btn" onclick="addRel(' + idx + ')">+ 关系</button></div>' +
      '<div class="space-y-2">' + relHtml + ((obj.relations || []).length ? '<button class="btn secondary w-full" onclick="addRel(' + idx + ')">+ 添加关系</button>' : '') + '</div>' +
    '</div>';
  }).join('') + relTargetDatalist();
  bindObjectFormsDelegation();
  refreshFieldDatalists();
  updatePkBadgesAll();
  renderGlobalConstraints();
}

// ===== 业务主键（stable_key）实时提示 =====
// 规则与后端 _backfill_object_fields 三级回退一致：required+string → 第一个 string → 第一个属性
function pkHitIndex(attrs) {
  if (!attrs.length) return -1;
  let i = attrs.findIndex(a => a.required && (a.data_type || 'string') === 'string');
  if (i >= 0) return i;
  i = attrs.findIndex(a => (a.data_type || 'string') === 'string');
  if (i >= 0) return i;
  return 0;
}

// 从对象卡片 DOM 读当前属性定义（未 blur 的输入也算数）
function pkAttrsFromDom(card) {
  return Array.from(card.querySelectorAll('.attr-row')).map(row => ({
    id: (row.querySelector('.attr-id') || {}).value || '',
    data_type: (row.querySelector('.attr-type') || {}).value || 'string',
    required: (row.querySelector('.attr-required') || {}).checked || false,
  }));
}

// 增量更新单卡片的 🔑 徽标 / 提示行 / 业务主键下拉（不整卡重渲染，避免输入焦点丢失）
// V2-03：下拉选项只列本对象的 string 属性；未手动选择时按 pkHitIndex 自动规则回显。
function updatePkBadges(idx) {
  const card = document.querySelector('#objectForms .object-card[data-oidx="' + idx + '"]');
  if (!card) return;
  const attrs = pkAttrsFromDom(card);
  const autoHit = pkHitIndex(attrs);
  const stringAttrs = attrs.filter(a => (a.data_type || 'string') === 'string' && a.id);
  const sel = card.querySelector('.pk-select');
  let chosen = '';
  if (sel) {
    const manual = sel.dataset.pkmanual === '1';
    const prev = sel.value || sel.dataset.pkvalue || '';
    sel.innerHTML = ['<option value="">（按自动规则）</option>'].concat(
      stringAttrs.map(a => '<option value="' + esc(a.id) + '">' + esc(a.id) + '</option>')
    ).join('');
    const autoValue = autoHit >= 0 && attrs[autoHit].data_type === 'string' ? (attrs[autoHit].id || '') : '';
    const wanted = prev || (manual ? '' : autoValue);
    if (wanted && stringAttrs.some(a => a.id === wanted)) chosen = wanted;
    else if (!manual) chosen = autoValue;
    sel.value = chosen;
    sel.dataset.pkvalue = chosen;
    sel.dataset.pkmanual = manual && chosen ? '1' : '0';
    sel.disabled = !stringAttrs.length;
  }
  const manual = sel ? sel.dataset.pkmanual === '1' : false;
  const chosenIdx = chosen ? attrs.findIndex(a => a.id === chosen) : autoHit;
  card.querySelectorAll('.pk-badge').forEach(b => {
    const aidx = parseInt(String(b.dataset.pkbadge).split(':')[1], 10);
    b.style.display = aidx === chosenIdx && chosenIdx >= 0 ? 'inline-block' : 'none';
    b.title = manual ? '用户显式指定的业务主键 stable_key' : '按自动规则推断的业务主键 stable_key';
  });
  const hint = card.querySelector('.pk-hint');
  if (hint) {
    const name = chosenIdx >= 0 ? (attrs[chosenIdx].id || '（未填 ID）') : '';
    if (!attrs.length) hint.textContent = '｜当前无属性，保存时无法生成业务主键';
    else if (manual && chosen) hint.textContent = '｜显式指定主键 → ' + name;
    else if (attrs[chosenIdx] && attrs[chosenIdx].required && attrs[chosenIdx].data_type === 'string') hint.textContent = '｜当前自动主键 → ' + name;
    else if (attrs[chosenIdx] && attrs[chosenIdx].data_type === 'string') hint.textContent = '｜无「必填 + string」属性，退化为第一个 string 属性 → ' + name;
    else hint.textContent = '｜无 string 属性，建议补一个字符串主键属性';
  }
  const origin = card.querySelector('.pk-origin');
  if (origin) origin.textContent = manual && chosen ? '显式指定' : (stringAttrs.length ? '自动推断' : '无 string 属性');
}

function updatePkBadgesAll() {
  document.querySelectorAll('#objectForms .object-card').forEach(c => updatePkBadges(parseInt(c.dataset.oidx, 10)));
}

// 表单内任意输入（勾选必填/切换类型/改 ID/上下移动后）实时刷新主键标记；容器静态，只绑一次
function bindObjectFormsDelegation() {
  const of = $('objectForms');
  if (!of || of.dataset.pkBound) return;
  of.dataset.pkBound = '1';
  const handler = e => {
    // V2-03：用户主动改动主键下拉即视为显式指定；选回空项则恢复自动规则
    if (e.target && e.target.classList && e.target.classList.contains('pk-select')) {
      e.target.dataset.pkmanual = e.target.value ? '1' : '0';
    }
    const card = e.target && e.target.closest ? e.target.closest('.object-card') : null;
    if (card && card.dataset.oidx != null) updatePkBadges(parseInt(card.dataset.oidx, 10));
    refreshFieldDatalists();
  };
  of.addEventListener('input', handler);
  of.addEventListener('change', handler);
  of.addEventListener('keydown', handleTabComplete);
}

// ===== 字段联想（datalist）+ Tab 补全 =====
// 同类字段（属性 ID/名称、关系 ID/名称）联想本表单内所有对象已填的值；
// 目标对象 ID 另有 relTargetList。输入时浏览器原生下拉展示候选，
// 按 Tab 自动补全联想第一位（前缀匹配、区分大小写不敏感），随后正常移动焦点。
const FIELD_LISTS = {
  'attr-id': 'attrIdList',
  'attr-name': 'attrNameList',
  'rel-id': 'relIdList',
  'rel-name': 'relNameList',
};

// 从表单 DOM 收集各字段已填值重建 datalist（按出现顺序去重；跳过正在输入的框，避免自身占第一位）
function refreshFieldDatalists() {
  const container = $('objectForms');
  if (!container) return;
  for (const [cls, listId] of Object.entries(FIELD_LISTS)) {
    const seen = new Set();
    container.querySelectorAll('input.' + cls).forEach(inp => {
      if (inp === document.activeElement) return;
      const v = (inp.value || '').trim();
      if (v) seen.add(v);
    });
    let el = document.getElementById(listId);
    if (!el) {
      el = document.createElement('datalist');
      el.id = listId;
      container.appendChild(el);
    }
    el.innerHTML = Array.from(seen).map(v => '<option value="' + esc(v) + '"></option>').join('');
  }
}

// Tab 补全：取 datalist 中前缀匹配且不同于当前值的第一个候选回填；不阻止默认行为（焦点照常后移）
function handleTabComplete(e) {
  const t = e.target;
  if (e.key !== 'Tab' || e.shiftKey || !t.matches || !t.matches('input[list]')) return;
  const list = document.getElementById(t.getAttribute('list'));
  if (!list) return;
  const cur = (t.value || '').trim();
  if (!cur) return;
  const cands = Array.from(list.querySelectorAll('option'))
    .map(o => o.value)
    .filter(v => v && v !== t.value && v.toLowerCase().startsWith(cur.toLowerCase()));
  if (cands.length) t.value = cands[0];
}

// 属性/关系/对象上移下移：先 sync 再把 state 里交换，立即重渲染（约束值经 sync 已回写，不丢）
function moveAttr(idx, aidx, dir) {
  syncFormObjectsFromDOM();
  const list = state.formObjects[idx].attributes || [];
  const to = aidx + dir;
  if (to < 0 || to >= list.length) return;
  [list[aidx], list[to]] = [list[to], list[aidx]];
  renderObjectForms();
}
function moveRel(idx, ridx, dir) {
  syncFormObjectsFromDOM();
  const list = state.formObjects[idx].relations || [];
  const to = ridx + dir;
  if (to < 0 || to >= list.length) return;
  [list[ridx], list[to]] = [list[to], list[ridx]];
  renderObjectForms();
}
function moveObject(idx, dir) {
  syncFormObjectsFromDOM();
  const list = state.formObjects;
  const to = idx + dir;
  if (to < 0 || to >= list.length) return;
  [list[idx], list[to]] = [list[to], list[idx]];
  renderObjectForms();
}

// 上级对象（父类）下拉：列出本表单内其它已填 ID 的对象
function parentSelectHtml(oidx, obj) {
  const val = obj.parent || '';
  const opts = state.formObjects
    .filter((o, i) => i !== oidx && o.id)
    .map(o => '<option value="' + esc(o.id) + '"' + (val === o.id ? ' selected' : '') + '>' + esc(o.id) + (o.name ? '（' + esc(o.name) + '）' : '') + '</option>')
    .join('');
  return '<select class="w-full obj-parent" data-idx="' + oidx + '"><option value=""' + (!val ? ' selected' : '') + '>(无 — 根对象)</option>' + opts + '</select>';
}

// 属性约束录入行（默认折叠，输入始终在 DOM 中，切换不丢失已填值）
function attrConstraintRowHtml(a, oidx, aidx) {
  const c = a.constraints || {};
  const v = k => esc(c[k] != null ? String(c[k]) : '');
  return '<div class="attr-constraints mt-1 p-2 rounded bg-slate-900/50 border border-slate-700/40" data-oidx="' + oidx + '" data-aidx="' + aidx + '" style="display:none">' +
    '<div class="text-[10px] text-slate-500 mb-1">属性约束（可选）：长度/正则用于 string；最小/最大值用于 integer/float；枚举值须与数据类型匹配，逗号分隔</div>' +
    '<div class="grid grid-cols-12 gap-2">' +
      '<div class="col-span-2"><label class="text-[10px] text-slate-500">最小长度</label><input class="w-full c-minlen" data-oidx="' + oidx + '" data-aidx="' + aidx + '" value="' + v('min_length') + '" placeholder="如 3" /></div>' +
      '<div class="col-span-2"><label class="text-[10px] text-slate-500">最大长度</label><input class="w-full c-maxlen" data-oidx="' + oidx + '" data-aidx="' + aidx + '" value="' + v('max_length') + '" placeholder="如 20" /></div>' +
      '<div class="col-span-4"><label class="text-[10px] text-slate-500">正则 pattern</label><input class="w-full c-pattern" data-oidx="' + oidx + '" data-aidx="' + aidx + '" value="' + v('pattern') + '" placeholder="如 ^[0-9]+$" /></div>' +
      '<div class="col-span-2"><label class="text-[10px] text-slate-500">最小值</label><input class="w-full c-min" data-oidx="' + oidx + '" data-aidx="' + aidx + '" value="' + v('minimum') + '" placeholder="如 0" /></div>' +
      '<div class="col-span-2"><label class="text-[10px] text-slate-500">最大值</label><input class="w-full c-max" data-oidx="' + oidx + '" data-aidx="' + aidx + '" value="' + v('maximum') + '" placeholder="如 9999" /></div>' +
    '</div>' +
    '<div class="mt-2"><label class="text-[10px] text-slate-500">枚举值（逗号分隔）</label><input class="w-full c-enum" data-oidx="' + oidx + '" data-aidx="' + aidx + '" value="' + (c.enum ? esc(c.enum.join(', ')) : '') + '" placeholder="如 pending, paid, shipped" /></div>' +
  '</div>';
}

function toggleAttrConstraints(oidx, aidx) {
  const card = $('objectForms').children[oidx];
  if (!card) return;
  const row = card.querySelector('.attr-constraints[data-aidx="' + aidx + '"]');
  if (row) row.style.display = (row.style.display === 'none' || !row.style.display) ? 'block' : 'none';
}

// 从属性行 DOM 收集 constraints（空输入 → 空对象）
function collectAttrConstraints(card, aidx) {
  const q = cls => { const el = card.querySelector('.' + cls + '[data-aidx="' + aidx + '"]'); return el ? el.value.trim() : ''; };
  const c = {};
  const mn = parseInt(q('c-minlen'), 10); if (!isNaN(mn)) c.min_length = mn;
  const mx = parseInt(q('c-maxlen'), 10); if (!isNaN(mx)) c.max_length = mx;
  const pat = q('c-pattern'); if (pat) c.pattern = pat;
  const vmin = parseFloat(q('c-min')); if (!isNaN(vmin)) c.minimum = vmin;
  const vmax = parseFloat(q('c-max')); if (!isNaN(vmax)) c.maximum = vmax;
  const en = q('c-enum');
  if (en) {
    const dtEl = card.querySelector('.attr-type[data-aidx="' + aidx + '"]');
    const dt = dtEl ? dtEl.value : 'string';
    c.enum = en.split(/[,，]/).map(s => s.trim()).filter(Boolean).map(s =>
      (dt === 'integer' && /^-?\d+$/.test(s)) ? parseInt(s, 10) :
      (dt === 'float' && /^-?\d*\.?\d+$/.test(s)) ? parseFloat(s) : s);
  }
  return c;
}

// 2.1：关系"目标对象 ID"自动补全（本表单内全部对象）
function relTargetDatalist() {
  const opts = state.formObjects
    .filter(o => o.id)
    .map(o => '<option value="' + esc(o.id) + '">' + esc(o.name || '') + '</option>')
    .join('');
  return '<datalist id="relTargetList">' + opts + '</datalist>';
}

function typeSelect(cls, oidx, aidx, val) {
  const types = ['string', 'integer', 'float', 'boolean', 'date'];
  return '<select class="w-full ' + cls + '" data-oidx="' + oidx + '" data-aidx="' + aidx + '">' + types.map(t => '<option value="' + t + '" ' + (val === t ? 'selected' : '') + '>' + t + '</option>').join('') + '</select>';
}
function cardSelect(cls, oidx, ridx, val) {
  const cards = [['one_to_one','1:1'],['one_to_many','1:N'],['many_to_one','N:1'],['many_to_many','N:N']];
  return '<select class="w-full ' + cls + '" data-oidx="' + oidx + '" data-ridx="' + ridx + '">' + cards.map(c => '<option value="' + c[0] + '" ' + (val === c[0] ? 'selected' : '') + '>' + c[1] + '</option>').join('') + '</select>';
}

function syncFormObjectsFromDOM() {
  syncGlobalConstraintsFromDOM();
  const cards = $('objectForms').children;
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    if (!card.dataset || card.dataset.oidx == null) continue;
    const idx = parseInt(card.dataset.oidx);
    const obj = state.formObjects[idx];
    if (!obj) continue;
    obj.id = card.querySelector('.obj-id').value;
    obj.name = card.querySelector('.obj-name').value;
    obj.description = card.querySelector('.obj-desc').value;
    obj.parent = (card.querySelector('.obj-parent') || {}).value || null;
    const pkSel = card.querySelector('.pk-select');
    if (pkSel) {
      obj.stable_key = pkSel.value || null;
      obj.stable_key_explicit = pkSel.dataset.pkmanual === '1' && !!pkSel.value;
    }
    const oldAttrs = obj.attributes || [];
    obj.attributes = [];
    card.querySelectorAll('.attr-id').forEach(el => {
      const aidx = parseInt(el.dataset.aidx);
      obj.attributes.push({
        id: el.value,
        name: card.querySelector('.attr-name[data-aidx="' + aidx + '"]').value,
        data_type: card.querySelector('.attr-type[data-aidx="' + aidx + '"]').value,
        required: card.querySelector('.attr-required[data-aidx="' + aidx + '"]').checked,
        // 约束输入行始终在 DOM（折叠只是 display:none），统一读回
        constraints: collectAttrConstraints(card, aidx)
      });
    });
    obj.relations = [];
    card.querySelectorAll('.rel-id').forEach(el => {
      const ridx = parseInt(el.dataset.ridx);
      obj.relations.push({
        id: el.value,
        name: card.querySelector('.rel-name[data-ridx="' + ridx + '"]').value,
        target_object: card.querySelector('.rel-target[data-ridx="' + ridx + '"]').value,
        cardinality: card.querySelector('.rel-card[data-ridx="' + ridx + '"]').value
      });
    });
  }
}

function addObject() {
  syncFormObjectsFromDOM();
  state.formObjects.push({ id: '', name: '', description: '', parent: null, attributes: [], relations: [] });
  renderObjectForms();
  // 新增卡片滚动入视（头/尾按钮通用；nearest 避免顶部按钮场景过度滚动；容器尾部还有共享 datalist，须锁定 object-card）
  const cards = document.querySelectorAll('#objectForms .object-card');
  if (cards.length) cards[cards.length - 1].scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
// 父对象卡片「+ 子对象」：新建一个 parent 预填为该对象 id 的对象，滚动定位过去
function addChildObject(oidx) {
  syncFormObjectsFromDOM();
  const parent = state.formObjects[oidx];
  if (!parent || !parent.id) { toast('请先填写父对象的「对象 ID」', 'err'); return; }
  state.formObjects.push({ id: '', name: '', description: '', parent: parent.id, attributes: [], relations: [] });
  renderObjectForms();
  const cards = $('objectForms').children;
  const card = cards[cards.length - 1];
  if (card) {
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.style.outline = '2px solid #38bdf8';
    setTimeout(() => { card.style.outline = ''; }, 1600);
    const idInput = card.querySelector('.obj-id');
    if (idInput) idInput.focus();
  }
}
function removeObject(idx) {
  syncFormObjectsFromDOM();
  state.formObjects.splice(idx, 1);
  renderObjectForms();
}
function addAttr(idx) {
  syncFormObjectsFromDOM();
  state.formObjects[idx].attributes.push({ id: '', name: '', data_type: 'string', required: false, constraints: {} });
  renderObjectForms();
}
function removeAttr(idx, aidx) {
  syncFormObjectsFromDOM();
  state.formObjects[idx].attributes.splice(aidx, 1);
  renderObjectForms();
}
function addRel(idx) {
  syncFormObjectsFromDOM();
  state.formObjects[idx].relations.push({ id: '', name: '', target_object: '', cardinality: 'many_to_one' });
  renderObjectForms();
}
function removeRel(idx, ridx) {
  syncFormObjectsFromDOM();
  state.formObjects[idx].relations.splice(ridx, 1);
  renderObjectForms();
}

function collectFormOntology() {
  syncFormObjectsFromDOM();
  return {
    name: $('formName').value || '未命名本体',
    description: $('formDesc').value,
    modeling_type: $('formModelingType').value,
    version: $('formVersion').value || '1',
    objects: state.formObjects.map(o => ({
      id: o.id, name: o.name, description: o.description || '',
      parent: o.parent || null,
      stable_key: o.stable_key || null,
      stable_key_explicit: !!o.stable_key_explicit,
      attributes: o.attributes.map(a => ({ id: a.id, name: a.name, data_type: a.data_type, required: a.required, constraints: a.constraints || {} })),
      relations: o.relations.map(r => ({ id: r.id, name: r.name, target_object: r.target_object, cardinality: r.cardinality }))
    })),
    constraints: (globalConstraintRows || []).filter(c => c.id).map(c => ({
      id: c.id, name: c.name || c.id, scope: c.scope || null, rule: c.rule, params: c.params || {}
    }))
  };
}

// 保存前本地预检（后端仍会做权威校验）：父级存在/重复 ID/约束取值合法性
function validateFormBeforeSave() {
  const objs = state.formObjects;
  const ids = new Set(objs.map(o => o.id).filter(Boolean));
  for (const o of objs) {
    const label = o.id || o.name || '?';
    if (o.parent && !ids.has(o.parent)) return '对象 ' + label + ' 的上级对象 "' + o.parent + '" 在本表单中不存在';
    if (o.id && objs.filter(x => x.id === o.id).length > 1) return '对象 ID 重复: ' + o.id;
  }
  for (const o of objs) {
    for (const a of (o.attributes || [])) {
      const c = a.constraints || {};
      const al = a.id || a.name || '?';
      if (c.min_length != null && c.max_length != null && c.min_length > c.max_length) return '属性 ' + al + ': 最小长度大于最大长度';
      if (c.minimum != null && c.maximum != null && c.minimum > c.maximum) return '属性 ' + al + ': 最小值大于最大值';
      if (c.enum && c.enum.length) {
        if (a.data_type === 'integer' && c.enum.some(v => !/^-?\d+$/.test(v))) return '属性 ' + al + ': integer 的枚举值必须全部是整数（' + c.enum.join(', ') + '）';
        if (a.data_type === 'float' && c.enum.some(v => isNaN(Number(v)))) return '属性 ' + al + ': float 的枚举值必须全部是数字（' + c.enum.join(', ') + '）';
      }
    }
  }
  for (const c of (globalConstraintRows || [])) {
    if (!c.id) continue;
    if (c.rule === 'unique') {
      if (!c.scope) return '全局约束 ' + c.id + ': 缺少作用对象';
      if (!c.params || !c.params.attribute) return '全局约束 ' + c.id + ': 缺少目标属性（unique 规则须指定属性）';
    }
  }
  return null;
}

// ---- 本体级全局约束（unique 等）：作用对象 + 规则 + 参数（params.attribute） ----
let globalConstraintRows = [];

function renderGlobalConstraints() {
  const box = $('constraintForms');
  if (!box) return;
  if (!globalConstraintRows.length) {
    box.innerHTML = '<div class="text-xs text-slate-500">无全局约束。可为某对象的属性定义唯一性（unique）约束。</div>';
    return;
  }
  box.innerHTML = globalConstraintRows.map((c, i) => {
    const scopeObj = state.formObjects.find(o => o.id === c.scope);
    const scopeOpts = state.formObjects.filter(o => o.id)
      .map(o => '<option value="' + esc(o.id) + '"' + (c.scope === o.id ? ' selected' : '') + '>' + esc(o.id) + '</option>').join('');
    const attrOpts = (scopeObj ? (scopeObj.attributes || []) : [])
      .filter(a => a.id)
      .map(a => '<option value="' + esc(a.id) + '"' + ((c.params || {}).attribute === a.id ? ' selected' : '') + '>' + esc(a.id) + '</option>').join('');
    return '<div class="grid grid-cols-12 gap-2 items-end p-2 rounded bg-slate-900/40 border border-slate-700/40">' +
      '<div class="col-span-2"><label class="text-[10px] text-slate-500">约束 ID</label><input class="w-full gc-id" data-cidx="' + i + '" value="' + esc(c.id) + '" placeholder="cst_sku_unique" /></div>' +
      '<div class="col-span-2"><label class="text-[10px] text-slate-500">名称</label><input class="w-full gc-name" data-cidx="' + i + '" value="' + esc(c.name || '') + '" placeholder="SKU 唯一" /></div>' +
      '<div class="col-span-3"><label class="text-[10px] text-slate-500">作用对象（scope）</label><select class="w-full gc-scope" data-cidx="' + i + '" onchange="onGcScopeChange(' + i + ')"><option value="">(选择对象)</option>' + scopeOpts + '</select></div>' +
      '<div class="col-span-2"><label class="text-[10px] text-slate-500">规则</label><select class="w-full gc-rule" data-cidx="' + i + '"><option value="unique"' + (c.rule === 'unique' ? ' selected' : '') + '>unique 唯一</option></select></div>' +
      '<div class="col-span-2"><label class="text-[10px] text-slate-500">目标属性（attribute）</label><select class="w-full gc-attr" data-cidx="' + i + '"><option value="">(选择属性)</option>' + attrOpts + '</select></div>' +
      '<div class="col-span-1"><span class="remove-btn" onclick="removeGlobalConstraint(' + i + ')">删除</span></div>' +
    '</div>';
  }).join('');
}

function addGlobalConstraint() {
  syncFormObjectsFromDOM();
  const first = state.formObjects.find(o => o.id);
  globalConstraintRows.push({ id: '', name: '', scope: (first && first.id) || '', rule: 'unique', params: {} });
  renderGlobalConstraints();
}

function onGcScopeChange(i) {
  const el = $('constraintForms') && $('constraintForms').querySelector('.gc-scope[data-cidx="' + i + '"]');
  if (el) globalConstraintRows[i].scope = el.value; // 写回新作用对象，否则重渲染会弹回旧值
  globalConstraintRows[i].params = {}; // 目标属性选项随作用对象变化，重置
  renderGlobalConstraints();
}

function removeGlobalConstraint(i) {
  globalConstraintRows.splice(i, 1);
  renderGlobalConstraints();
}

function syncGlobalConstraintsFromDOM() {
  const box = $('constraintForms');
  if (!box) return;
  box.querySelectorAll('.gc-id').forEach(el => {
    const i = parseInt(el.dataset.cidx);
    const row = globalConstraintRows[i];
    if (!row) return;
    row.id = el.value;
    row.name = box.querySelector('.gc-name[data-cidx="' + i + '"]').value;
    row.scope = box.querySelector('.gc-scope[data-cidx="' + i + '"]').value;
    row.rule = box.querySelector('.gc-rule[data-cidx="' + i + '"]').value;
    const attr = box.querySelector('.gc-attr[data-cidx="' + i + '"]').value;
    row.params = (row.rule === 'unique' && attr) ? { attribute: attr } : {};
  });
}

async function saveOntology() {
  const payload = collectFormOntology();
  const preErr = validateFormBeforeSave();
  if (preErr) { toast('保存前检查: ' + preErr, 'err'); return; }
  const isEdit = !!state.editingId;
  try {
    // 编辑既有本体走 PUT（原地更新，不再重复新建）；新建走 POST
    // V3.0 FP-D01（VB17）：编辑态携带 If-Match 乐观锁头（基线=进入编辑时的 updated_at）
    const _headers = isEdit && _editBaseUpdatedAt
      ? { 'Content-Type': 'application/json', 'If-Match': _editBaseUpdatedAt } : undefined;
    const j = isEdit
      ? await api('/api/ontologies/' + state.editingId,
          { method: 'PUT', body: JSON.stringify(payload), headers: _headers })
      : await api('/api/ontologies', { method: 'POST', body: JSON.stringify(payload) });
    toast((isEdit ? '本体已更新: ' : '本体已保存: ') + j.data.name, 'ok');
    // V2-03 / EP-03-01：主键变更时明确提示存量实例影响（不静默改写）
    const pkImpact = j.data && j.data.primary_key_change;
    if (pkImpact && pkImpact.existing_instances > 0) {
      setTimeout(() => toast('主键变更影响：' + pkImpact.hint, 'info'), 400);
    }
    state.editingId = null;
    closeEditor();
    await loadOntologies();
    const target = state.ontologies.find(x => x.id === j.data.id);
    if (target) selectOntology(target);
  } catch (e) {
    // V3.0 FP-D01（VB18）：409 STALE_ONTOLOGY → 字段级 diff 合并面板
    if (e.code === 'STALE_ONTOLOGY') {
      toast('本体已被他人更新，请选择合并策略', 'warn', 5000);
      await _showStaleMergePanel(e, () => payload);
      return;
    }
    toast('保存失败: ' + _formatApiError(e), 'err', 6000);
    // GAP-02 处理入口：已发布本体禁止直改 → 引导跳转「变更审批」
    if (e.code === 'PUBLISHED_IMMUTABLE'
      && confirm('该本体已发布，不能直接编辑。跳转到「变更审批」页提交变更单？')) {
      switchTab('approvals');
    }
  }
}

// 2.2：业务层校验失败时逐条展示具体失败项
// GAP-02：e.message 已由 api() 提升为「通俗解释＋建议」；违规明细作为附加行
function _formatApiError(e) {
  const v = e.details?.violations;
  if (Array.isArray(v) && v.length) {
    const lines = v.slice(0, 10).map(x => (typeof x === 'string' ? x : (x.message || JSON.stringify(x))));
    return (e.message || '') + '\n• ' + lines.join('\n• ') + (v.length > 10 ? '\n• …（共 ' + v.length + ' 项）' : '');
  }
  return e.message;
}

async function generateFromText() {
  const text = $('aiText').value.trim();
  if (!text) return toast('请先输入业务描述', 'info');
  $('btnAiGen').disabled = true;
  toast('AI 正在生成本体…（思考型模型可能需要 1~3 分钟）', 'info', 5000);
  try {
    const j = await api('/api/ontologies/from-text', { method: 'POST', body: JSON.stringify({ text }) });
    const draft = j.data;
    if (draft.generation_mode === 'fallback') {
      toast('LLM 生成失败，已回退到确定性模板（仅关键词抽取，非 AI 产出）。请检查「设置 → LLM」后重新生成: ' + draft.name, 'err', 10000);
    } else {
      toast('已生成本体草稿: ' + draft.name, 'ok');
    }
    const prev = state.currentOntology; // GAP-09：记住原当前本体，生成后自动进入差异审核
    closeEditor();
    await loadOntologies();
    selectOntology(draft);
    if (prev && prev.id !== draft.id) openDraftDiffReview({ sourceId: draft.id, targetId: prev.id });
  } catch (e) {
    toast('生成失败: ' + e.message, 'err');
  } finally {
    $('btnAiGen').disabled = false;
  }
}

async function uploadDoc() {
  const fileInput = $('docFile');
  if (!fileInput.files.length) return toast('请先选择文件', 'info');
  const form = new FormData();
  for (const f of fileInput.files) form.append('files', f);  // 多文件：后端拼接后同一上下文一次解析
  const tgt = $('docTargetOntology');
  const tgtId = (tgt && tgt.value) || '';
  if (tgtId) form.append('ontology_id', tgtId);
  const tgtName = tgtId ? ((state.ontologies || []).find(o => o.id === tgtId) || {}).name : '';
  $('btnDocParse').disabled = true;
  toast('文档解析任务已提交' + (tgtName ? '（合并目标：' + tgtName + '）' : '') + '…', 'info', 2000);
  try {
    const j = await api('/api/ontologies/from-doc', { method: 'POST', body: form });
    // GAP-11：进入后台任务面板（进度/取消/重试/完成通知），不再单 job 死等轮询
    taskRegisterLocal({
      job_id: j.data.job_id, status: 'pending', stage: '排队中', progress: 0, kind: 'from-doc',
      file_names: Array.from(fileInput.files).map(f => (f.name || '').toLowerCase()), draft_id: null, error: null,
      merge_target_id: tgtId || null, merge_target_name: tgtName || null,
      created_at: new Date().toISOString(),
    });
  } catch (e) {
    toast('解析失败: ' + e.message, 'err');
    $('btnDocParse').disabled = false;
  }
}

// 多文档增量建模：合并目标下拉（仅草稿；本体列表变化时刷新，保留当前选择）
function refreshDocTargetOptions() {
  const sel = $('docTargetOntology');
  if (!sel) return;
  const cur = sel.value;
  const drafts = (state.ontologies || []).filter(o => o.status === 'draft');
  sel.innerHTML = '<option value="">新建草稿（独立生成）</option>' +
    drafts.map(o => '<option value="' + esc(o.id) + '">合并到：' + esc(o.name || o.id) + '</option>').join('');
  if (cur && drafts.some(o => o.id === cur)) sel.value = cur;
}

// GAP-04：宽数据表确定性导入（不走 AI）——上传 CSV/Excel → from-excel → 草稿 → 进入编辑器逐项确认
async function uploadTable() {
  const fileInput = $('tblFile');
  if (!fileInput.files || !fileInput.files.length) { toast('请选择 CSV/Excel 数据表文件', 'err'); return; }
  const form = new FormData();
  form.append('file', fileInput.files[0]);
  const name = ($('tblName').value || '').trim();
  if (name) form.append('name', name);
  $('btnTblImport').disabled = true;
  toast('表格解析中…', 'info', 1500);
  try {
    const j = await api('/api/ontologies/from-excel', { method: 'POST', body: form });
    const draft = j.data;
    await loadOntologies();
    const sel = state.ontologies.find(o => o.id === draft.id) || draft;
    toast('已生成草稿: ' + (draft.name || '') + '（类型/主键/约束为自动推断，请逐项确认）', 'ok', 6000);
    selectOntology(sel);
    fileInput.value = '';
  } catch (e) {
    toast('表格导入失败: ' + e.message, 'err');
  } finally {
    $('btnTblImport').disabled = false;
  }
}

// ===================== GAP-11：后台任务面板（进度/取消/重试/完成通知） =====================
// 任务记录与后端 JOBS 同构（job_id/status/stage/progress/kind/file_names/draft_id/error）。
// 面板在存在活跃任务（pending/running）时 2s 轮询一次列表接口（整表刷新，非逐 job）；
// 终态（done/error/cancelled）一次性通知（prev 记录去重）；本地任务在后端消失（服务重启等）→ 标记 lost。
const taskPanel = { items: [], prev: {}, timer: null, closed: false, busy: false };

function _taskDotClass(st) {
  if (st === 'done') return 'ok';
  if (st === 'error' || st === 'lost') return 'bad';
  if (st === 'cancelled') return 'dim';
  return 'run';
}
function _taskFileName(job) {
  const f = (job.file_names || [])[0];
  return f ? esc(f) : (job.kind || '任务');
}
function _taskActionHtml(job) {
  const st = job.status;
  if (st === 'pending' || st === 'running') {
    return '<button class="task-btn" title="取消任务" onclick="cancelTask(\'' + job.job_id + '\')">取消</button>';
  }
  if (st === 'error' || st === 'cancelled') {
    return '<button class="task-btn" title="用原参数重新执行" onclick="retryTask(\'' + job.job_id + '\')">重试</button>';
  }
  return '';
}
function renderTaskPanel() {
  const panel = $('taskPanel');
  if (!panel) return;
  const items = taskPanel.items;
  if (taskPanel.closed || !items.length) { panel.classList.add('hidden'); return; }
  panel.classList.remove('hidden');
  const active = items.filter(t => t.status === 'pending' || t.status === 'running').length;
  $('taskPanelTitle').innerHTML = '后台任务' + (active ? ' <span class="task-badge">' + active + ' 进行中</span>' : '');
  $('taskPanelBody').innerHTML = items.length ? items.map(t => {
    const p = Math.max(0, Math.min(100, t.progress || 0));
    const bar = (t.status === 'pending' || t.status === 'running')
      ? '<div class="task-bar"><i style="width:' + p + '%"></i></div>' : '';
    const title = (t.status === 'error' && t.error) ? ' title="' + esc(t.error) + '"' : '';
    return '<div class="task-item"><div class="task-top">'
      + '<span class="task-dot ' + _taskDotClass(t.status) + '"></span>'
      + '<span class="task-name"' + title + '>' + _taskFileName(t) + '</span>'
      + _taskActionHtml(t)
      + '<button class="task-x" title="移除（不影响任务本身）" onclick="dismissTask(\'' + t.job_id + '\')">×</button>'
      + '</div>'
      + '<div class="task-meta">' + esc(t.stage || '') + ((t.status === 'pending' || t.status === 'running') ? ' · ' + p + '%' : '') + '</div>'
      + bar
      + '</div>';
  }).join('') : '';
}
async function refreshTaskPanel(opts = {}) {
  if (taskPanel.busy) return;
  taskPanel.busy = true;
  try {
    const j = await api('/api/ontologies/jobs');
    const server = j.data.items || [];
    const map = {};
    server.forEach(s => { map[s.job_id] = s; });
    const items = server.slice();
    taskPanel.items.forEach(t => {
      if (!map[t.job_id]) {
        // 后端内存态丢失（如服务重启）：本地记录标记 lost，避免按钮永远卡死
        if (t.status === 'pending' || t.status === 'running') {
          t.status = 'lost'; t.stage = '任务记录已丢失（服务可能重启过），请重新上传';
          _taskNotify(t, taskPanel.prev[t.job_id]);
          taskPanel.prev[t.job_id] = t.status;
        }
        items.push(t);
      }
    });
    // 终态一次性通知（done/error/cancelled/lost），prev 记录去重
    items.forEach(t => {
      const prev = taskPanel.prev[t.job_id];
      if (prev !== t.status) {
        if (prev && prev !== t.status) _taskNotify(t, prev);
        taskPanel.prev[t.job_id] = t.status;
      }
    });
    taskPanel.items = items;
    renderTaskPanel();
    _taskSchedulePoll();
  } catch (e) { /* 后端不可达时不打扰（toast 已由 api() 链路处理登录态等场景） */ }
  finally { taskPanel.busy = false; }
}
function _taskNotify(job, prev) {
  const st = job.status;
  const isDoc = (job.kind || '') === 'from-doc';
  if (st === 'done' && isDoc) {
    $('btnDocParse').disabled = false;
    (async () => {
      try {
        const prevOnto = state.currentOntology; // GAP-09：记住原当前本体，生成后自动进入差异审核
        await loadOntologies();
        const draft = state.ontologies.find(o => o.id === job.draft_id);
        if (draft && draft.generation_mode === 'fallback') {
          toast('文档解析完成（LLM 不可用，使用模板兜底结果，非 AI 产出）', 'err', 10000);
        } else {
          toast('文档解析完成：' + ((job.file_names || [])[0] || ''), 'ok');
        }
        if (draft) selectOntology(draft);
        // 多文档增量建模：指定了合并目标 → 直接进「新草稿 → 目标」差异审核（同名对象已自动对齐）
        if (draft && job.merge_target_id && (state.ontologies || []).some(o => o.id === job.merge_target_id)) {
          openDraftDiffReview({ sourceId: draft.id, targetId: job.merge_target_id });
        } else if (draft && prevOnto && prevOnto.id !== draft.id) {
          openDraftDiffReview({ sourceId: draft.id, targetId: prevOnto.id });
        }
      } catch (e2) { clientLog('error', 'task done handling failed', { message: e2.message }); }
    })();
  } else if (st === 'error' && isDoc) {
    $('btnDocParse').disabled = false;
    toast('解析失败: ' + (job.error || '未知错误'), 'err');
  } else if (st === 'error') {
    toast('任务失败: ' + (job.error || '未知错误'), 'err');
  } else if (st === 'cancelled') {
    if (isDoc) $('btnDocParse').disabled = false;
    toast('任务已取消', 'info');
  } else if (st === 'lost') {
    if (isDoc) $('btnDocParse').disabled = false;
    toast('任务记录已丢失（服务可能重启过），请重新上传', 'info', 6000);
  }
}
function _taskSchedulePoll() {
  const active = taskPanel.items.some(t => t.status === 'pending' || t.status === 'running');
  if (active && !taskPanel.timer) {
    taskPanel.timer = setInterval(() => refreshTaskPanel(), 2000);
  } else if (!active && taskPanel.timer) {
    clearInterval(taskPanel.timer);
    taskPanel.timer = null;
  }
}
function taskRegisterLocal(job) {
  const i = taskPanel.items.findIndex(t => t.job_id === job.job_id);
  if (i >= 0) taskPanel.items[i] = { ...taskPanel.items[i], ...job };
  else taskPanel.items.unshift(job);
  taskPanel.closed = false;
  renderTaskPanel();
  _taskSchedulePoll();
  refreshTaskPanel();
}
async function cancelTask(jobId) {
  try {
    const j = await api('/api/ontologies/jobs/' + jobId + '/cancel', { method: 'POST' });
    const t = taskPanel.items.find(x => x.job_id === jobId);
    if (t) { t.status = j.data.status; t.stage = j.data.stage; }
    renderTaskPanel();
    toast('已发送取消请求（进行中的 LLM 调用将在下一检查点退出）', 'info', 4000);
  } catch (e) { toast('取消失败: ' + e.message, 'err'); }
}
async function retryTask(jobId) {
  const old = taskPanel.items.find(x => x.job_id === jobId);
  try {
    const j = await api('/api/ontologies/jobs/' + jobId + '/retry', { method: 'POST' });
    taskRegisterLocal({
      job_id: j.data.job_id, status: 'pending', stage: '排队中', progress: 0, kind: (old && old.kind) || 'from-doc',
      file_names: (old && old.file_names) || [], draft_id: null, error: null,
      retried_from: jobId, created_at: new Date().toISOString(),
    });
    toast('已重新提交任务', 'ok', 2500);
  } catch (e) { toast('重试失败: ' + e.message, 'err'); }
}
function dismissTask(jobId) {
  taskPanel.items = taskPanel.items.filter(t => t.job_id !== jobId);
  renderTaskPanel();
  _taskSchedulePoll();
}
function clearFinishedTasks() {
  taskPanel.items = taskPanel.items.filter(t => t.status === 'pending' || t.status === 'running');
  renderTaskPanel();
  _taskSchedulePoll();
}
function toggleTaskPanel() {
  taskPanel.closed = !taskPanel.closed;
  if (!taskPanel.closed) refreshTaskPanel();
  renderTaskPanel();
}
function taskPanelReset() {
  // GAP-11：任务按项目隔离——切换项目后旧项目任务不再属于当前作用域，清状态重拉
  if (taskPanel.timer) { clearInterval(taskPanel.timer); taskPanel.timer = null; }
  taskPanel.items = [];
  taskPanel.prev = {};
  refreshTaskPanel();
}

function editCurrentOntology() {
  if (!state.currentOntology) return;
  const o = state.currentOntology;
  state.editingId = o.id;
  // V2-07：已发布本体直编会被后端 409 PUBLISHED_IMMUTABLE 拒绝——
  // 表单内显示「提交变更」入口，并把变更提案编辑器移入表单卡片（模型取自表单编辑）
  const publishedEditing = (o.status || 'active') === 'active';
  $('btnFormChangeset').style.display = publishedEditing ? '' : 'none';
  const ce = $('changesetEditor');
  ce.classList.add('hidden');
  if (publishedEditing) {
    $('editorCard').appendChild(ce);
  } else if (ce.parentElement === $('editorCard')) {
    $('detailSharing').insertAdjacentElement('afterend', ce);
  }
  $('editorCard').classList.remove('hidden');
  $('detailPanel').classList.add('hidden');
  $('editorTitle').textContent = '编辑本体';
  $('formName').value = o.name || '';
  $('formVersion').value = o.version || '1';
  $('formModelingType').value = o.modeling_type || 'manual';
  $('formDesc').value = o.description || '';
  state.formObjects = (o.objects || []).map(x => ({
    id: x.id, name: x.name, description: x.description || '', parent: x.parent || null,
    stable_key: x.stable_key || null, stable_key_explicit: !!x.stable_key_explicit,
    attributes: (x.attributes || []).map(a => ({ id: a.id, name: a.name, data_type: a.data_type, required: !!a.required, constraints: a.constraints || {} })),
    relations: (x.relations || []).map(r => ({ id: r.id, name: r.name, target_object: r.target_object, cardinality: r.cardinality }))
  }));
  // 本体级约束回显（unique 等）
  globalConstraintRows = (o.constraints || []).map(c => ({ id: c.id, name: c.name, scope: c.scope || '', rule: c.rule, params: c.params || {} }));
  setEditorMode('form');
  renderObjectForms();
}

async function publishCurrent() {
  if (!state.currentOntology) return;
  try {
    const j = await api('/api/ontologies/' + state.currentOntology.id + '/publish', { method: 'POST', body: '{}' });
    toast('本体已发布', 'ok');
    selectOntology(j.data);
    loadOntologies();
  } catch (e) {
    toast('发布失败: ' + e.message, 'err');
  }
}

// ---- 本体删除（后端级联：MCP 自动下线 + 实例 + 待审核候选 + RDF 图）----
function editListOntology(oid) {
  const o = state.ontologies.find(x => x.id === oid);
  if (!o) return toast('本体不存在（可能已删除）', 'err');
  selectOntology(o);
  editCurrentOntology();
}

function deleteListOntology(oid) { deleteOntologyById(oid); }

function deleteCurrentOntology() {
  if (!state.currentOntology) return;
  deleteOntologyById(state.currentOntology.id);
}

async function deleteOntologyById(oid) {
  const o = state.ontologies.find(x => x.id === oid)
    || (state.currentOntology && state.currentOntology.id === oid ? state.currentOntology : null);
  const name = (o && o.name) || oid;
  if (!confirm('确认删除本体「' + name + '」？\n\n将同时清理其 MCP 发布状态与待审核导入候选；若存在实例数据会再次确认。此操作不可恢复。')) return;
  try {
    await _doDeleteOntology(oid);
  } catch (e) {
    toast('删除失败: ' + e.message, 'err');
  }
}

async function _doDeleteOntology(oid) {
  let j;
  try {
    j = await api('/api/ontologies/' + oid, { method: 'DELETE' });
  } catch (e) {
    if (e.status === 409 && e.details && e.details.instance_count) {
      const n = e.details.instance_count;
      if (!confirm('该本体下还有 ' + n + ' 条实例数据。\n\n确认删除本体及其全部实例数据？此操作不可恢复。')) return;
      j = await api('/api/ontologies/' + oid + '?force=true', { method: 'DELETE' });
    } else {
      throw e;
    }
  }
  const d = j.data || {};
  toast('本体已删除' + (d.instances_deleted ? '，清理实例 ' + d.instances_deleted + ' 条' : '')
    + (d.candidates_deleted ? '，清理候选 ' + d.candidates_deleted + ' 条' : '')
    + (d.unpublished ? '，已自动取消 MCP 发布' : ''), 'ok');
  if (state.currentOntology && state.currentOntology.id === oid) {
    state.currentOntology = null;
    state.editingId = null;
    $('detailPanel').classList.add('hidden');
    closeEditor();
  }
  const activeTab = document.querySelector('.tab-content:not(.hidden)');
  if (activeTab && activeTab.id === 'mcp') { loadMcpOntologies(mcpList.page); loadMcpToken(); }
  await loadOntologies();
}

async function validateOntology() {
  if (!state.currentOntology) return;
  try {
    const j = await api('/api/ontologies/' + state.currentOntology.id + '/validate', { method: 'POST', body: JSON.stringify({ level: 'full' }) });
    const el = $('validateResult');
    el.textContent = JSON.stringify(j.data, null, 2);
    el.classList.remove('hidden');
  } catch (e) {
    toast('校验失败: ' + e.message, 'err');
  }
}

async function exportOntology() {
  if (!state.currentOntology) return;
  try {
    const j = await api('/api/ontologies/' + state.currentOntology.id + '/export', { method: 'POST', body: JSON.stringify({ format: 'turtle' }) });
    const blob = new Blob([j.data.content], { type: 'text/turtle' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = j.data.filename || 'ontology.ttl';
    a.click();
  } catch (e) {
    toast('导出失败: ' + e.message, 'err');
  }
}

// 2026-11-23：完整模型包导出（本体 JSON 全字段 + TTL + 数据字典 + 能力 + 命名空间）。
// 配套 import-bundle 导入，可在其他实例/项目保真复现本体模型。
async function exportBundle() {
  if (!state.currentOntology) return;
  try {
    const j = await api('/api/ontologies/' + state.currentOntology.id + '/export-bundle', { method: 'POST' });
    const blob = new Blob([j.data.content], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = j.data.filename || 'ontology.modelbundle.json';
    a.click();
    toast('模型包已导出（含 TTL、数据字典、能力等，可在其他项目导入复现）', 'ok');
  } catch (e) {
    toast('导出失败: ' + e.message, 'err');
  }
}

// 2026-11-23：导入入口 —— .ttl 走互通导入（OWL/SHACL 反向解析， cardinality 等
// TTL 未编码字段按默认回退）；.json（模型包）走保真导入（含字典/能力/命名空间）。
async function onImportModelFile(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    const fd = new FormData();
    fd.append('file', file, file.name);
    const isTtl = file.name.toLowerCase().endsWith('.ttl');
    const j = await api(isTtl ? '/api/ontologies/import-ttl' : '/api/ontologies/import-bundle',
      { method: 'POST', body: fd });
    const d = j.data;
    const nObj = (d.ontology.objects || []).length;
    let msg = `导入成功：「${d.ontology.name}」（${nObj} 个对象，草稿态）`;
    if (isTtl) {
      const warns = d.warnings || [];
      if (warns.length) msg += `；解析提示 ${warns.length} 条：` + warns.slice(0, 3).join('；');
    } else {
      msg += `；字典 ${d.imported.dictionaryTerms} 条 / 能力 ${d.imported.capabilities} 个 / 命名空间 ${d.imported.namespaces} 个` +
        (d.skipped.dictionaryTerms + d.skipped.capabilities + d.skipped.namespaces > 0
          ? `（跳过已存在 ${d.skipped.dictionaryTerms + d.skipped.capabilities + d.skipped.namespaces} 项）` : '');
    }
    toast(msg, 'ok');
    await loadOntologies();
    // 列表为 div + selectOntology(obj) 模式（非 select），直接选中新导入本体并切到建模页
    const created = state.ontologies.find(x => x.id === d.ontology.id);
    if (created) { selectOntology(created); }
  } catch (e) {
    toast('导入失败: ' + e.message, 'err');
  } finally {
    input.value = '';
  }
}

function viewGraph() {
  if (!state.currentOntology) return;
  switchTab('graph');
  $('graphOntology').value = state.currentOntology.id;
  loadGraph();
}

// ---- 归化 ----
function onIngestOntologyChange() {
  state.selectedIngestObject = null;
  state.selectedInstance = null;
  state.allInstanceQ = '';
  state.allInstanceObjectFilter = '';
  const s = $('allInstanceSearch'); if (s) s.value = '';
  const sel = $('ingestOntology').value;
  const o = state.ontologies.find(x => x.id === sel);
  state.expandedTreeNodes = new Set(o ? (o.objects || []).map(x => x.id) : []);
  closeInstanceDetail();
  renderIngestTarget();
  renderIngestObjectMeta(null);
  refreshSingleImportContext();
  renderInstanceList();
  renderAllInstanceList();
  // 切本体必须重拉实例/候选：否则树计数与列表仍用旧本体的全局缓存
  // （新本体各实体显示 0，仅 object_type id 与旧数据相同的实体残留旧值）
  loadInstances();
  loadCandidates();
}

// ---- 实例导入页子标签：对象视图 / 导入与审核 / 全部实例 ----
const INGEST_TABS = { object: '对象视图', review: '导入与审核', all: '全部实例' };
function setIngestTab(tab) {
  if (!INGEST_TABS[tab]) tab = 'object';
  state.ingestTab = tab;
  Object.keys(INGEST_TABS).forEach(k => {
    const btn = $('subtab' + k.charAt(0).toUpperCase() + k.slice(1));
    const panel = $('ingestPanel' + k.charAt(0).toUpperCase() + k.slice(1));
    if (btn) btn.classList.toggle('active', k === tab);
    if (panel) { panel.classList.toggle('hidden', k !== tab); panel.classList.toggle('flex', k === tab); }
  });
  if (tab === 'object') renderInstanceList();
  if (tab === 'all') renderAllInstanceList();
}
function updateIngestTabBadges() {
  const rb = $('ingestBadgeReview');
  if (rb) {
    const pending = (state.candidates || []).filter(c => c.status === 'pending').length;
    rb.textContent = pending;
    rb.classList.toggle('hidden', pending <= 0);
  }
  const ab = $('ingestBadgeAll');
  if (ab) ab.textContent = (state.instances || []).length;
}

// ---- 1.5 左侧实体层级树：按 many_to_one 关系构建父子层级（Protege 风格） ----
// 注意：关系图可能含 many_to_one 环（A→B→A）或菱形共享父节点，直接按边递归渲染会无限爆栈，
// 故这里先把图转成真树——每个节点只挂到第一个到达它的父节点下，环形/重复边丢弃，保证每节点仅渲染一次。
function buildObjectTree(ont) {
  const objs = ont.objects || [];
  const byId = new Map(objs.map(o => [o.id, o]));
  const rawChildren = new Map();
  const hasParent = new Set();
  objs.forEach(o => (o.relations || []).forEach(r => {
    // 自环不入树（节点不能做自己的父级）
    if (r.cardinality === 'many_to_one' && r.target_object !== o.id && byId.has(r.target_object)) {
      if (!rawChildren.has(r.target_object)) rawChildren.set(r.target_object, []);
      rawChildren.get(r.target_object).push(o.id);
      hasParent.add(o.id);
    }
  }));
  const placed = new Set();
  const childrenOf = new Map();
  const walk = id => {
    (rawChildren.get(id) || []).forEach(cid => {
      if (placed.has(cid)) return;
      placed.add(cid);
      if (!childrenOf.has(id)) childrenOf.set(id, []);
      childrenOf.get(id).push(cid);
      walk(cid);
    });
  };
  const roots = [];
  const enterRoot = id => {
    if (placed.has(id)) return;
    placed.add(id);
    roots.push(id);
    walk(id);
  };
  objs.filter(o => !hasParent.has(o.id)).forEach(o => enterRoot(o.id));
  // 仅由环可达的节点（无树根可挂）提升为根节点，确保不丢失
  objs.forEach(o => { if (!placed.has(o.id)) enterRoot(o.id); });
  return { roots, childrenOf };
}

function renderIngestTarget() {
  const id = $('ingestOntology').value;
  const o = state.ontologies.find(x => x.id === id);
  const target = $('ingestTarget');
  if (!o) { target.innerHTML = ''; return; }
  const instances = state.instances || [];
  const { roots, childrenOf } = buildObjectTree(o);
  const byId = new Map((o.objects || []).map(x => [x.id, x]));
  const renderNode = objId => {
    const obj = byId.get(objId);
    if (!obj) return '';
    const objInstances = instances.filter(it => it.object_type === objId);
    const isExpanded = state.expandedTreeNodes.has(objId);
    const isSelected = state.selectedIngestObject?.id === objId;
    const hasChildren = (childrenOf.get(objId) || []).length > 0;
    const caret = (hasChildren || objInstances.length) ? (isExpanded ? '▼' : '▶') : '·';
    const headerCls = isSelected ? 'bg-slate-800 border-slate-600' : 'border-transparent hover:bg-slate-800/40 hover:border-slate-700';
    let html = '<div class="rounded-lg border ' + headerCls + '">' +
      '<div class="p-2 flex items-center gap-1 cursor-pointer" onclick="toggleObjectTree(' + JSON.stringify(obj).replace(/"/g, '&quot;') + ')">' +
        '<span class="text-slate-500 w-3">' + caret + '</span>' +
        '<div class="flex-1"><div class="flex justify-between"><span class="font-medium text-slate-200">' + esc(obj.name || objId) + '</span><span class="text-xs text-slate-500">' + objInstances.length + ' 实例</span></div></div>' +
      '</div>';
    if (isExpanded) {
      let body = '<div class="pb-1 pl-6">';
      (childrenOf.get(objId) || []).forEach(cid => { body += renderNode(cid); });
      const instRows = objInstances.map(inst => {
        const instId = esc(inst.id || inst.node_id || '');
        const active = state.selectedInstance?.id === inst.id ? 'bg-slate-800 text-slate-200' : 'text-slate-400 hover:bg-slate-800/40 hover:text-slate-200';
        return '<div class="py-1 px-2 rounded cursor-pointer ' + active + '" onclick="selectInstance(' + JSON.stringify(inst).replace(/"/g, '&quot;') + ')">' +
          '<span class="text-xs text-slate-500">' + instId.slice(0, 8) + '</span> ' + esc(_instanceLabel(inst)) + '</div>';
      }).join('');
      body += (instRows || (!hasChildren ? '<div class="py-1 px-2 text-slate-600">暂无实例</div>' : ''));
      body += '</div>';
      html += body;
    }
    html += '</div>';
    return '<div class="mb-1">' + html + '</div>';
  };
  target.innerHTML = roots.map(r => renderNode(r)).join('') || '<div class="text-xs text-slate-400">该本体尚未定义对象</div>';
}

function _instanceLabel(inst) {
  const data = inst.instance || inst.props || inst;
  if (typeof data !== 'object' || !data) return '';
  const nameKey = Object.keys(data).find(k => /^(name|title|nm)$/i.test(k));
  if (nameKey && data[nameKey]) return String(data[nameKey]).slice(0, 30);
  const candidates = Object.entries(data).filter(([k, v]) => typeof v === 'string' && v && !String(k).startsWith('_') && !['id','node_id','object_type','candidate_id','ontology_id','project_id','imported_at','tx_id'].includes(k));
  return String((candidates[0] && candidates[0][1]) || '').slice(0, 30);
}

function toggleObjectTree(obj) {
  if (state.expandedTreeNodes.has(obj.id)) {
    state.expandedTreeNodes.delete(obj.id);
  } else {
    state.expandedTreeNodes.add(obj.id);
  }
  state.selectedIngestObject = obj;
  state.selectedInstance = null;
  renderIngestTarget();
  renderIngestObjectMeta(obj);
  refreshSingleImportContext();
  renderInstanceList();
  // 选中对象即切到对象视图，保证用户看到的就是该对象的元数据 / 实例列表 / 导入入口
  setIngestTab('object');
}

// ---- 1.2 单对象导入卡片：选中对象后才出现导入操作 ----
function refreshSingleImportContext() {
  const obj = state.selectedIngestObject;
  const hint = $('singleImportHint');
  const body = $('singleImportBody');
  const badge = $('singleImportTarget');
  if (!hint || !body) return;
  if (!obj) {
    hint.classList.remove('hidden');
    body.classList.add('hidden');
    if (badge) badge.textContent = '';
    return;
  }
  hint.classList.add('hidden');
  body.classList.remove('hidden');
  if (badge) badge.textContent = obj.name || obj.id;
}

function selectInstance(inst) {
  state.selectedInstance = inst;
  renderIngestTarget();
  renderInstanceDetail(inst);
}

function selectIngestObject(obj) {
  state.selectedIngestObject = obj;
  renderIngestTarget();
  renderIngestObjectMeta(obj);
  refreshSingleImportContext();
  if (!$('ingestFieldMap').dataset.touched) {
    $('ingestFieldMap').value = suggestFieldMapForObject(obj);
  }
  if (!$('ingestRecords').dataset.touched && getIngestSourceKind() === 'field_map') {
    $('ingestRecords').value = buildExampleRecords(obj);
  }
  loadIngestTpls();
}

// ---- HF-14②：映射模板套用（导入审批通过后自动沉淀的 field_map 资产） ----
async function loadIngestTpls() {
  const sel = $('ingestTplSelect');
  if (!sel) return;
  try {
    const j = await api('/api/ingest/mapping-templates');
    state.ingestTpls = j.data.items || [];
  } catch (e) { state.ingestTpls = []; }
  const objId = state.selectedIngestObject?.id || '';
  const ontId = $('ingestOntology')?.value || '';
  // 排序：当前对象优先，其次按使用次数
  const tpls = (state.ingestTpls || []).slice().sort((a, b) => {
    const am = (a.object_type === objId && (!ontId || a.ontology_id === ontId)) ? 0 : 1;
    const bm = (b.object_type === objId && (!ontId || b.ontology_id === ontId)) ? 0 : 1;
    return am - bm || (b.use_count || 0) - (a.use_count || 0);
  });
  sel.innerHTML = '<option value="">— 不套用 —</option>' + tpls.map(t =>
    '<option value="' + esc(t.id) + '">' +
    esc((t.source_ref || t.id.slice(0, 8)) + ' → ' + (t.object_type || '-') +
        ' · ' + Object.keys(t.field_map || {}).length + ' 字段' +
        (t.use_count ? ' · 已用 ' + t.use_count + ' 次' : '')) +
    '</option>').join('');
}

function applyIngestTemplate() {
  const sel = $('ingestTplSelect');
  const tpl = (state.ingestTpls || []).find(t => t.id === (sel?.value || ''));
  if (!tpl) return;
  const input = $('ingestFieldMap');
  input.value = JSON.stringify(tpl.field_map);
  input.dataset.touched = '1';
  toast('已套用映射模板「' + (tpl.source_ref || tpl.id.slice(0, 8)) + '」（' +
        Object.keys(tpl.field_map).length + ' 个字段映射），可直接 Preview 或随文件上传生效', 'ok');
}

async function uploadIngestFile() {
  const ontologyId = $('ingestOntology').value;
  if (!ontologyId) return toast('请先选择本体', 'info');
  const objectType = state.selectedIngestObject?.id || '';
  if (!objectType) return toast('请先在左侧实体树选择目标对象', 'info');
  const fileInput = $('ingestFile');
  if (!fileInput.files || !fileInput.files[0]) return toast('请选择 Excel 或 CSV 文件', 'info');
  const formData = new FormData();
  formData.append('file', fileInput.files[0]);
  // HF-14②：套用映射模板——选中的模板 field_map 显式覆盖自动匹配（与手填 field_map 同通道）
  const tpl = (state.ingestTpls || []).find(t => t.id === ($('ingestTplSelect')?.value || ''));
  if (tpl) formData.append('field_map', JSON.stringify(tpl.field_map));
  try {
    const j = await api('/api/ingest/upload?ontology_id=' + encodeURIComponent(ontologyId) + '&object_type=' + encodeURIComponent(objectType), {
      method: 'POST',
      body: formData,
    });
    const list = j.data.candidates || [j.data];
    const total = j.data.total || list.length;
    toast('已为「' + (state.selectedIngestObject.name || objectType) + '」生成 ' + total + ' 个候选，共 ' + list.reduce((s, c) => s + (c.instances || []).length, 0) + ' 条实例' + (tpl ? '（已套用映射模板）' : '') + '，请在下方候选审核区确认后入库', 'ok');
    fileInput.value = '';
    loadCandidates();
  } catch (e) {
    toast('上传失败: ' + e.message, 'err');
    if (e.details?.model_gaps?.length) {  // GAP-05：缺字段→缺口弹层（一键补模型后自动重传）
      showModelGapsModal(e.details.model_gaps, { kind: 'upload', ontologyId: ontologyId, objectType: e.details.object_type || objectType, global: false });
    }
  }
}

// ---- 1.3 多对象批量导入（逆向建模：每个 sheet 自动匹配对象，全部命中对象生成候选） ----
async function uploadIngestFileGlobal() {
  const ontologyId = $('ingestOntology').value;
  if (!ontologyId) return toast('请先选择本体', 'info');
  const fileInput = $('ingestFileGlobal');
  const msg = $('ingestUploadMsgGlobal');
  if (!fileInput.files || !fileInput.files[0]) return toast('请选择 Excel 或 CSV 文件', 'info');
  const formData = new FormData();
  formData.append('file', fileInput.files[0]);
  if (msg) msg.textContent = '上传中…';
  try {
    const j = await api('/api/ingest/upload?ontology_id=' + encodeURIComponent(ontologyId), { method: 'POST', body: formData });
    const list = j.data.candidates || [j.data];
    const total = j.data.total || list.length;
    const cnt = list.reduce((s, c) => s + (c.instances || []).length, 0);
    toast('多对象批量导入完成：命中 ' + total + ' 个对象、共 ' + cnt + ' 条实例（均为候选）。请在下方「候选审核」逐条确认入库', 'ok');
    if (msg) msg.textContent = '已上传 ' + total + ' 组候选 / ' + cnt + ' 条';
    fileInput.value = '';
    loadCandidates();
  } catch (e) {
    toast('上传失败: ' + e.message, 'err');
    if (msg) msg.textContent = '上传失败';
    if (e.details?.model_gaps?.length) {  // GAP-05：缺字段→缺口弹层（一键补模型后自动重传）
      showModelGapsModal(e.details.model_gaps, { kind: 'upload', ontologyId: ontologyId, objectType: e.details.object_type || '', global: true });
    }
  }
}

function downloadIngestTemplate() {
  const ontologyId = $('ingestOntology').value;
  const objectType = state.selectedIngestObject?.id || '';
  if (!ontologyId || !objectType) return toast('请先选择本体和目标对象类型', 'info');
  const ontology = state.ontologies.find(o => o.id === ontologyId);
  const objDef = ontology && (ontology.objects || []).find(o => o.id === objectType);
  if (!objDef) return toast('未找到目标对象类型定义', 'err');
  const attrs = (objDef.attributes || []);
  const headers = attrs.map(a => a.id);
  const rows = [headers, attrs.map(a => {
    if (a.data_type === 'integer') return 1;
    if (a.data_type === 'float') return 1.0;
    if (a.data_type === 'boolean') return true;
    if (a.data_type === 'date') return '2024-01-01';
    return '示例' + (a.name || a.id);
  })];
  let csv = rows.map(r => r.map(v => {
    const s = String(v).replace(/"/g, '""');
    return s.includes(',') || s.includes('\n') || s.includes('"') ? '"' + s + '"' : s;
  }).join(',')).join('\n');
  csv = '\ufeff' + csv;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = objectType + '_template.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function markTouched(id) { const el = $(id); if (el) el.dataset.touched = '1'; }

// 属性约束摘要（只读视图"约束"列）：必填 + 长度/正则/取值范围/枚举
function constraintSummary(a) {
  const c = a.constraints || {};
  const parts = [];
  if (a.required) parts.push('<span class="text-red-400">必填</span>');
  if (c.min_length != null || c.max_length != null) parts.push(esc('长度 ' + (c.min_length != null ? c.min_length : '?') + '–' + (c.max_length != null ? c.max_length : '?')));
  if (c.pattern) parts.push(esc('正则 ' + c.pattern));
  if (c.minimum != null || c.maximum != null) parts.push(esc('取值 [' + (c.minimum != null ? c.minimum : '−∞') + ', ' + (c.maximum != null ? c.maximum : '+∞') + ']'));
  if (c.enum && c.enum.length) parts.push(esc('枚举 ' + c.enum.join('/')));
  return parts.length ? parts.join(' · ') : '<span class="text-slate-600">—</span>';
}

function renderIngestObjectMeta(obj) {
  setObjectMetaActions(false);
  if (!obj) { $('ingestObjectMeta').innerHTML = '<div class="text-sm text-slate-400">点击左侧任意对象查看属性、关系与约束。</div>'; return; }
  const attrs = (obj.attributes || []).map(a => '<tr><td class="border border-slate-700 p-1">' + esc(a.id) + '</td><td class="border border-slate-700 p-1">' + esc(a.name || '-') + '</td><td class="border border-slate-700 p-1">' + esc(a.data_type || 'string') + '</td><td class="border border-slate-700 p-1">' + constraintSummary(a) + '</td></tr>').join('');
  const rels = (obj.relations || []).length ? '<table class="w-full text-xs border-collapse mt-2"><thead><tr><th class="border border-slate-700 p-1 text-left">关系 ID</th><th class="border border-slate-700 p-1 text-left">名称</th><th class="border border-slate-700 p-1 text-left">目标对象</th><th class="border border-slate-700 p-1 text-left">基数</th></tr></thead><tbody>' + (obj.relations || []).map(r => '<tr><td class="border border-slate-700 p-1">' + esc(r.id) + '</td><td class="border border-slate-700 p-1">' + esc(r.name || '-') + '</td><td class="border border-slate-700 p-1">' + esc(r.target_object) + '</td><td class="border border-slate-700 p-1">' + esc(r.cardinality || 'N:1') + '</td></tr>').join('') + '</tbody></table>' : '<div class="text-xs text-slate-600 mt-2">无关系定义</div>';
  $('ingestObjectMeta').innerHTML = '<div class="mb-2"><strong class="text-slate-200">' + esc(obj.name || obj.id) + '</strong> <span class="text-slate-500">(' + esc(obj.id) + ')</span></div>' +
    '<div class="text-xs text-slate-400 mb-2">' + esc(obj.description || '暂无描述') + '</div>' +
    '<table class="w-full text-xs border-collapse"><thead><tr><th class="border border-slate-700 p-1 text-left">属性 ID</th><th class="border border-slate-700 p-1 text-left">名称</th><th class="border border-slate-700 p-1 text-left">类型</th><th class="border border-slate-700 p-1 text-left">约束</th></tr></thead><tbody>' + attrs + '</tbody></table>' + rels;
}

function setObjectMetaActions(editing) {
  const el = $('objectMetaActions');
  if (!el) return;
  if (editing) {
    el.innerHTML = '<button class="btn text-xs" onclick="saveObjectMeta()">保存</button><button class="btn secondary text-xs" onclick="cancelEditObjectMeta()">取消</button>';
  } else {
    el.innerHTML = '<button class="btn text-xs" onclick="startEditObjectMeta()">编辑</button>';
  }
}

function startEditObjectMeta() {
  if (!state.selectedIngestObject) return toast('请先选择对象', 'info');
  ingestObjectEditing = true;
  editingObjectClone = JSON.parse(JSON.stringify(state.selectedIngestObject));
  renderIngestObjectEditor(editingObjectClone);
  setObjectMetaActions(true);
}

function cancelEditObjectMeta() {
  ingestObjectEditing = false;
  editingObjectClone = null;
  if (state.selectedIngestObject) renderIngestObjectMeta(state.selectedIngestObject);
  setObjectMetaActions(false);
}

// 归化页对象编辑：属性约束录入行（折叠，输入始终在 DOM 中）
function ecConstraintRowHtml(a, i) {
  const c = a.constraints || {};
  const v = k => esc(c[k] != null ? String(c[k]) : '');
  return '<div class="ec-constraints p-1" data-eidx="' + i + '" style="display:none">' +
    '<div class="text-[10px] text-slate-500 mb-1">属性约束（可选）：长度/正则用于 string；最小/最大值用于 integer/float；枚举值须与数据类型匹配，逗号分隔</div>' +
    '<div class="grid grid-cols-12 gap-2">' +
      '<div class="col-span-2"><label class="text-[10px] text-slate-500">最小长度</label><input class="w-full ec-c-minlen" data-eidx="' + i + '" value="' + v('min_length') + '" /></div>' +
      '<div class="col-span-2"><label class="text-[10px] text-slate-500">最大长度</label><input class="w-full ec-c-maxlen" data-eidx="' + i + '" value="' + v('max_length') + '" /></div>' +
      '<div class="col-span-4"><label class="text-[10px] text-slate-500">正则 pattern</label><input class="w-full ec-c-pattern" data-eidx="' + i + '" value="' + v('pattern') + '" /></div>' +
      '<div class="col-span-2"><label class="text-[10px] text-slate-500">最小值</label><input class="w-full ec-c-min" data-eidx="' + i + '" value="' + v('minimum') + '" /></div>' +
      '<div class="col-span-2"><label class="text-[10px] text-slate-500">最大值</label><input class="w-full ec-c-max" data-eidx="' + i + '" value="' + v('maximum') + '" /></div>' +
    '</div>' +
    '<div class="mt-1"><label class="text-[10px] text-slate-500">枚举值（逗号分隔）</label><input class="w-full ec-c-enum" data-eidx="' + i + '" value="' + (c.enum ? esc(c.enum.join(', ')) : '') + '" /></div>' +
  '</div>';
}

function toggleEcConstraints(i) {
  const row = $('ingestObjectMeta').querySelector('.ec-constraints[data-eidx="' + i + '"]');
  if (row) row.style.display = (row.style.display === 'none' || !row.style.display) ? 'block' : 'none';
}

function collectEcConstraints(i) {
  const box = $('ingestObjectMeta');
  const q = cls => { const el = box.querySelector('.' + cls + '[data-eidx="' + i + '"]'); return el ? el.value.trim() : ''; };
  const c = {};
  const mn = parseInt(q('ec-c-minlen'), 10); if (!isNaN(mn)) c.min_length = mn;
  const mx = parseInt(q('ec-c-maxlen'), 10); if (!isNaN(mx)) c.max_length = mx;
  const pat = q('ec-c-pattern'); if (pat) c.pattern = pat;
  const vmin = parseFloat(q('ec-c-min')); if (!isNaN(vmin)) c.minimum = vmin;
  const vmax = parseFloat(q('ec-c-max')); if (!isNaN(vmax)) c.maximum = vmax;
  const en = q('ec-c-enum');
  if (en) {
    const dtEl = $('edit_attr_type_' + i);
    const dt = dtEl ? dtEl.value : 'string';
    c.enum = en.split(/[,，]/).map(s => s.trim()).filter(Boolean).map(s =>
      (dt === 'integer' && /^-?\d+$/.test(s)) ? parseInt(s, 10) :
      (dt === 'float' && /^-?\d*\.?\d+$/.test(s)) ? parseFloat(s) : s);
  }
  return c;
}

function renderIngestObjectEditor(obj) {
  const attrRows = (obj.attributes || []).map((a, i) => {
    const hasC = a.constraints && Object.keys(a.constraints).length > 0;
    return '<tr>' +
      '<td class="border border-slate-700 p-1"><input class="w-full text-xs" id="edit_attr_id_' + i + '" value="' + esc(a.id) + '" /></td>' +
      '<td class="border border-slate-700 p-1"><input class="w-full text-xs" id="edit_attr_name_' + i + '" value="' + esc(a.name || '') + '" /></td>' +
      '<td class="border border-slate-700 p-1">' +
        '<select class="w-full text-xs" id="edit_attr_type_' + i + '">' +
          '<option value="string" ' + (a.data_type === 'string' ? 'selected' : '') + '>string</option>' +
          '<option value="integer" ' + (a.data_type === 'integer' ? 'selected' : '') + '>integer</option>' +
          '<option value="float" ' + (a.data_type === 'float' ? 'selected' : '') + '>float</option>' +
          '<option value="boolean" ' + (a.data_type === 'boolean' ? 'selected' : '') + '>boolean</option>' +
          '<option value="date" ' + (a.data_type === 'date' ? 'selected' : '') + '>date</option>' +
        '</select>' +
      '</td>' +
      '<td class="border border-slate-700 p-1 text-center"><input type="checkbox" id="edit_attr_required_' + i + '" ' + (a.required ? 'checked' : '') + ' /></td>' +
      '<td class="border border-slate-700 p-1 text-center"><span class="cursor-pointer text-sky-400 text-xs hover:underline" onclick="toggleEcConstraints(' + i + ')">约束' + (hasC ? ' <span class="text-amber-400">●</span>' : '') + '</span></td>' +
      '<td class="border border-slate-700 p-1"><button class="btn secondary text-xs" onclick="removeEditAttr(' + i + ')">删</button></td>' +
    '</tr>' +
    '<tr class="bg-slate-900/30"><td colspan="6" class="border border-slate-700 p-0">' + ecConstraintRowHtml(a, i) + '</td></tr>';
  }).join('');

  const relRows = (obj.relations || []).map((r, i) =>
    '<tr>' +
      '<td class="border border-slate-700 p-1"><input class="w-full text-xs" id="edit_rel_id_' + i + '" value="' + esc(r.id) + '" /></td>' +
      '<td class="border border-slate-700 p-1"><input class="w-full text-xs" id="edit_rel_name_' + i + '" value="' + esc(r.name || '') + '" /></td>' +
      '<td class="border border-slate-700 p-1"><input class="w-full text-xs" id="edit_rel_target_' + i + '" value="' + esc(r.target_object) + '" placeholder="目标对象ID" /></td>' +
      '<td class="border border-slate-700 p-1"><input class="w-full text-xs" id="edit_rel_card_' + i + '" value="' + esc(r.cardinality || 'N:1') + '" /></td>' +
      '<td class="border border-slate-700 p-1"><button class="btn secondary text-xs" onclick="removeEditRel(' + i + ')">删</button></td>' +
    '</tr>').join('');

  const html = '<div class="mb-2"><label class="text-xs text-slate-500">对象名称</label><input id="edit_obj_name" class="w-full" value="' + esc(obj.name || '') + '" /></div>' +
    '<div class="mb-2"><label class="text-xs text-slate-500">描述</label><textarea id="edit_obj_desc" rows="2" class="w-full text-xs">' + esc(obj.description || '') + '</textarea></div>' +
    '<div class="flex justify-between items-center mb-1 mt-3"><strong class="text-sm text-slate-300">属性</strong><button class="btn secondary text-xs" onclick="addEditAttr()">+ 属性</button></div>' +
    '<table class="w-full text-xs border-collapse"><thead><tr><th class="border border-slate-700 p-1 text-left">ID</th><th class="border border-slate-700 p-1 text-left">名称</th><th class="border border-slate-700 p-1 text-left">类型</th><th class="border border-slate-700 p-1 text-center">必填</th><th class="border border-slate-700 p-1 text-center">约束</th><th class="border border-slate-700 p-1"></th></tr></thead><tbody>' + attrRows + '</tbody></table>' +
    '<div class="flex justify-between items-center mb-1 mt-3"><strong class="text-sm text-slate-300">关系</strong><button class="btn secondary text-xs" onclick="addEditRel()">+ 关系</button></div>' +
    '<table class="w-full text-xs border-collapse"><thead><tr><th class="border border-slate-700 p-1 text-left">ID</th><th class="border border-slate-700 p-1 text-left">名称</th><th class="border border-slate-700 p-1 text-left">目标对象</th><th class="border border-slate-700 p-1 text-left">基数</th><th class="border border-slate-700 p-1"></th></tr></thead><tbody>' + relRows + '</tbody></table>' +
    // 底部保存入口：属性多/约束折叠区长时，无需回到卡片顶部找「保存」确认
    '<div class="flex gap-2 items-center mt-3"><button class="btn success text-xs" onclick="saveObjectMeta()">保存</button><span class="text-[10px] text-slate-500">修改属性/约束后须点保存才会生效</span></div>';
  $('ingestObjectMeta').innerHTML = html;
}

// 结构操作（增删属性/关系）会整体重渲染编辑器，约束输入框按 clone 旧值回填——
// 若 DOM 中已有未保存的录入值会被静默冲掉（"约束已更新"不名符其实）。
// 故任何重渲染前先把 DOM 约束值回写 clone。
function syncEcConstraintsToClone() {
  if (!editingObjectClone) return;
  (editingObjectClone.attributes || []).forEach((a, i) => {
    a.constraints = collectEcConstraints(i);
  });
}

function addEditAttr() {
  if (!editingObjectClone) return;
  syncEcConstraintsToClone();
  editingObjectClone.attributes = editingObjectClone.attributes || [];
  editingObjectClone.attributes.push({ id: 'attr_new_' + editingObjectClone.attributes.length, name: '', data_type: 'string', required: false, constraints: {} });
  renderIngestObjectEditor(editingObjectClone);
}

function removeEditAttr(i) {
  if (!editingObjectClone) return;
  syncEcConstraintsToClone();
  editingObjectClone.attributes.splice(i, 1);
  renderIngestObjectEditor(editingObjectClone);
}

function addEditRel() {
  if (!editingObjectClone) return;
  syncEcConstraintsToClone();
  editingObjectClone.relations = editingObjectClone.relations || [];
  editingObjectClone.relations.push({ id: 'rel_new_' + editingObjectClone.relations.length, name: '', target_object: '', cardinality: 'N:1' });
  renderIngestObjectEditor(editingObjectClone);
}

function removeEditRel(i) {
  if (!editingObjectClone) return;
  syncEcConstraintsToClone();
  editingObjectClone.relations.splice(i, 1);
  renderIngestObjectEditor(editingObjectClone);
}

function collectEditedObject() {
  if (!editingObjectClone) return null;
  const attrs = [];
  for (let i = 0; i < (editingObjectClone.attributes || []).length; i++) {
    const id = $('edit_attr_id_' + i).value.trim();
    if (!id) continue;
    attrs.push({
      id: id,
      name: $('edit_attr_name_' + i).value.trim() || id,
      data_type: $('edit_attr_type_' + i).value,
      required: $('edit_attr_required_' + i).checked,
      // 从约束录入行读回（不再恒透传 clone 旧值），让"对象约束已更新"名副其实
      constraints: collectEcConstraints(i),
    });
  }
  const rels = [];
  for (let i = 0; i < (editingObjectClone.relations || []).length; i++) {
    const id = $('edit_rel_id_' + i).value.trim();
    if (!id) continue;
    rels.push({
      id: id,
      name: $('edit_rel_name_' + i).value.trim() || id,
      target_object: $('edit_rel_target_' + i).value.trim(),
      cardinality: $('edit_rel_card_' + i).value.trim() || 'N:1',
    });
  }
  return {
    name: $('edit_obj_name').value.trim() || editingObjectClone.id,
    description: $('edit_obj_desc').value.trim(),
    attributes: attrs,
    relations: rels,
  };
}

async function saveObjectMeta() {
  if (!editingObjectClone || !state.selectedIngestObject) return;
  const oid = $('ingestOntology').value;
  const updates = collectEditedObject();
  if (!updates) return;
  try {
    await api('/api/ontologies/' + oid + '/objects/' + state.selectedIngestObject.id, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
    toast('对象约束已更新', 'ok');
    ingestObjectEditing = false;
    editingObjectClone = null;
    await loadOntologies();
    setObjectMetaActions(false);
    const o = state.ontologies.find(x => x.id === oid);
    const refreshed = o && (o.objects || []).find(obj => obj.id === state.selectedIngestObject.id);
    if (refreshed) {
      state.selectedIngestObject = refreshed;
      renderIngestTarget();
      renderIngestObjectMeta(refreshed);
      refreshSingleImportContext();
      suggestFieldMap(refreshed);
    }
  } catch (e) { toast('保存失败: ' + e.message, 'err'); }
}

function editOntologyInModeling() {
  const oid = $('ingestOntology').value;
  if (!oid) return toast('请先选择本体', 'info');
  switchTab('modeling');
  const o = state.ontologies.find(x => x.id === oid);
  if (o) {
    state.currentOntology = o;
    selectOntology(o);
    editCurrentOntology();
  }
}

function suggestFieldMap(obj) {
  const attrs = (obj.attributes || []);
  const map = {};
  attrs.forEach(a => {
    const key = a.id;
    if (key.startsWith('attr_')) {
      const short = key.replace('attr_', '');
      map[short] = key;
    }
  });
  $('ingestFieldMap').value = JSON.stringify(map, null, 2);
}

function validateRecordAgainstOntology(record, fieldMap, objDef) {
  const errors = [];
  const mapped = {};
  for (const [src, target] of Object.entries(fieldMap)) {
    if (src in record) mapped[target] = record[src];
  }
  for (const a of (objDef.attributes || [])) {
    if (a.required && (mapped[a.id] === undefined || mapped[a.id] === null || mapped[a.id] === '')) {
      errors.push('属性 ' + (a.name || a.id) + ' 必填，但源记录缺少对应字段');
    }
    if (mapped[a.id] !== undefined && mapped[a.id] !== null && mapped[a.id] !== '') {
      const v = mapped[a.id];
      if (a.data_type === 'integer' && !/^-?\d+$/.test(String(v))) errors.push('属性 ' + (a.name || a.id) + ' 应为整数');
      if (a.data_type === 'float' && isNaN(parseFloat(v))) errors.push('属性 ' + (a.name || a.id) + ' 应为数值');
      if (a.data_type === 'boolean' && !['true','false',true,false,0,1].includes(v)) errors.push('属性 ' + (a.name || a.id) + ' 应为布尔值');
    }
  }
  return errors;
}

function getIngestSourceKind() {
  const el = document.querySelector('input[name="ingestSourceKind"]:checked');
  return el ? el.value : 'field_map';
}

function onIngestSourceKindChange() {
  const kind = getIngestSourceKind();
  const isLlm = kind === 'llm';
  $('fieldMapWrap').classList.toggle('hidden', isLlm);
  $('llmEndpointWrap').classList.toggle('hidden', !isLlm);
  $('llmModelWrap').classList.toggle('hidden', !isLlm);
  $('ingestInputLabel').textContent = isLlm ? '待抽取文本' : '源记录 JSON 数组';
  $('ingestRecords').placeholder = isLlm ? '粘贴一段业务文档，LLM 将按右侧对象约束抽取实例。' : '[{"name":"腾讯"},{"name":"宝钢"}]';
  if (isLlm) {
    const s = state.llmSettings || {};
    $('ingestLlmEndpoint').value = s.base_url || $('ingestLlmEndpoint').value || '';
    $('ingestLlmModel').value = s.model || $('ingestLlmModel').value || '';
  }
}

function buildExampleRecords(objDef) {
  if (!objDef) return '[\n  {"name":"腾讯"}\n]';
  const attrs = (objDef.attributes || []).filter(a => a.data_type !== 'relation');
  const example = {};
  attrs.forEach(a => {
    if (a.data_type === 'integer') example[a.id] = 123;
    else if (a.data_type === 'float') example[a.id] = 1.23;
    else if (a.data_type === 'boolean') example[a.id] = true;
    else if (a.data_type === 'date') example[a.id] = '2024-01-01';
    else example[a.id] = '示例' + (a.name || a.id);
  });
  return '[\n  ' + JSON.stringify(example) + '\n]';
}

function suggestFieldMapForObject(objDef) {
  if (!objDef) return '{"name":"attr_name"}';
  const map = {};
  (objDef.attributes || []).forEach(a => {
    const key = a.name || a.id;
    if (key && key !== a.id) map[key] = a.id;
    map[a.id] = a.id;
  });
  return JSON.stringify(map);
}

async function previewIngest() {
  const ontologyId = $('ingestOntology').value;
  const objectType = state.selectedIngestObject?.id || '';
  if (!ontologyId || !objectType) return toast('请先在左侧实体树选择目标对象', 'info');
  const ontology = state.ontologies.find(o => o.id === ontologyId);
  const objDef = ontology && (ontology.objects || []).find(o => o.id === objectType);
  if (!objDef) return toast('未找到目标对象类型定义', 'err');

  const kind = getIngestSourceKind();
  let payload;
  if (kind === 'field_map') {
    const fieldMap = $('ingestFieldMap').value;
    const records = $('ingestRecords').value;
    if (!fieldMap || !records) return toast('请填写字段映射和源记录', 'info');
    let parsedRecords, parsedMap;
    try {
      parsedRecords = JSON.parse(records);
      parsedMap = JSON.parse(fieldMap);
    } catch (e) {
      return toast('JSON 格式错误: ' + e.message, 'err');
    }
    if (!Array.isArray(parsedRecords)) return toast('源记录必须是 JSON 数组', 'err');

    const allErrors = [];
    parsedRecords.forEach((rec, i) => {
      const errs = validateRecordAgainstOntology(rec, parsedMap, objDef);
      errs.forEach(msg => allErrors.push('记录 #' + i + ': ' + msg));
    });
    if (allErrors.length) {
      $('ingestPreviewResult').textContent = allErrors.join('\n');
      $('ingestPreviewResult').classList.remove('hidden');
      return toast('源记录不符合本体约束，请修正后重试', 'err');
    }
    payload = { ontology_id: ontologyId, source: { kind: 'field_map', records: parsedRecords }, mapping: { object_type: objectType, field_map: parsedMap } };
  } else {
    const text = $('ingestRecords').value.trim();
    const endpoint = ($('ingestLlmEndpoint').value || state.llmSettings?.base_url || '').trim();
    const model = ($('ingestLlmModel').value || state.llmSettings?.model || '').trim();
    if (!text) return toast('请粘贴待抽取文本', 'info');
    if (!endpoint) return toast('请填写 LLM Endpoint 或在设置页配置', 'info');
    payload = { ontology_id: ontologyId, source: { kind: 'llm', text: text, llm_endpoint: endpoint, model: model || undefined }, object_type: objectType };
  }

  try {
    const j = await api('/api/ingest/preview', { method: 'POST', body: JSON.stringify(payload) });
    $('ingestPreviewResult').textContent = JSON.stringify(j.data, null, 2);
    $('ingestPreviewResult').classList.remove('hidden');
    toast('已生成候选: ' + j.data.id, 'ok');
    loadCandidates();
  } catch (e) {
    toast('Preview 失败: ' + e.message, 'err');
  }
}

async function loadCandidates() {
  const ontologyId = $('ingestOntology').value;
  const status = $('candidateFilterStatus').value;
  let url = '/api/ingest/candidates?page=1&pageSize=50';
  if (ontologyId) url += '&ontology_id=' + encodeURIComponent(ontologyId);
  if (status) url += '&status=' + encodeURIComponent(status);
  try {
    const j = await api(url);
    state.candidates = j.data.items || [];
    renderCandidateTable();
    updateIngestTabBadges();
  } catch (e) { toast('加载候选失败: ' + e.message, 'err'); }
}

// ---- 1.4 候选审核：表格 + 逐行按钮 + 复选框批量操作 ----
function renderCandidateTable() {
  const el = $('candidateList');
  const totalEl = $('candidateTotal');
  const list = state.candidates || [];
  if (totalEl) totalEl.textContent = '共 ' + list.length + ' 组候选';
  if (!list.length) {
    el.innerHTML = '<div class="text-sm text-slate-500">暂无候选。上传文件或 Preview 后，自动抽取的实例会出现在这里等待审核。</div>';
    return;
  }
  const statusBadge = {
    pending: '<span class="badge warning">待审核</span>',
    imported: '<span class="badge success">已入库</span>',
    rejected: '<span class="badge danger">已驳回</span>',
  };
  let html = '<table class="w-full text-xs border-collapse"><thead><tr class="text-slate-400">' +
    '<th class="border-b border-slate-700 p-1 w-8"><input type="checkbox" id="candCheckAll" title="全选" /></th>' +
    '<th class="border-b border-slate-700 p-1 text-left">候选 ID</th>' +
    '<th class="border-b border-slate-700 p-1 text-left">对象</th>' +
    '<th class="border-b border-slate-700 p-1 text-left">实例数</th>' +
    '<th class="border-b border-slate-700 p-1 text-left">来源</th>' +
    '<th class="border-b border-slate-700 p-1 text-left">状态</th>' +
    '<th class="border-b border-slate-700 p-1 text-left">行操作</th>' +
    '</tr></thead><tbody>';
  list.forEach(c => {
    const cid = esc(c.id);
    const isPending = c.status === 'pending';
    const isRejected = c.status === 'rejected';
    const isImported = c.status === 'imported';
    // V2-05 RBAC（API-INTERFACE-DOC §21.3）：批准入库/驳回/恢复待审核属 review 动作（admin/reviewer）；
    // 编辑/删除候选属 write 动作（admin/modeler）。与后端 REVIEW_POST_RE 强制一致，
    // 越权操作无入口（TCE2E-06 负向断言）；dev/未启用鉴权（无会话）不限制。
    const me = _meUser();
    const canReview = !me || me.role === 'admin' || me.role === 'reviewer';
    const canWrite = !me || me.role === 'admin' || me.role === 'modeler';
    let actions = '';
    if (isPending) {
      if (canReview) {
        actions += '<button class="btn text-xs" onclick="approveCandidate(\'' + cid + '\')">批准入库</button>';
      }
      if (canWrite) {
        actions += '<button class="btn secondary text-xs" onclick="startReviewCandidate(\'' + cid + '\')">编辑</button>';
      }
      if (canReview) {
        actions += '<button class="btn secondary text-xs" onclick="rejectCandidate(\'' + cid + '\')">驳回</button>';
      }
    } else if (isRejected) {
      actions = '<button class="btn secondary text-xs" onclick="startReviewCandidate(\'' + cid + '\')">查看</button>';
      if (canReview) {
        actions += '<button class="btn secondary text-xs" onclick="revertCandidate(\'' + cid + '\')">恢复待审核</button>';
      }
      if (canWrite) {
        actions += '<button class="btn secondary text-xs" style="background:#991b1b" onclick="deleteCandidateRow(\'' + cid + '\')">删除</button>';
      }
    } else if (isImported) {
      actions = '<button class="btn secondary text-xs" onclick="startReviewCandidate(\'' + cid + '\')">查看</button>';
      if (canWrite) {
        actions += '<button class="btn secondary text-xs" style="background:#991b1b" onclick="deleteCandidateRow(\'' + cid + '\')">删除</button>';
      }
    }
    html += '<tr class="border-b border-slate-800">' +
      '<td class="p-1"><input type="checkbox" class="cand-check" value="' + cid + '" /></td>' +
      '<td class="p-1 font-mono text-slate-500">' + cid.slice(0, 8) + '</td>' +
      '<td class="p-1 font-mono">' + esc(c.object_type || '-') +
      (c.model_gaps?.length ? ' <span class="badge warning cursor-pointer" title="点击查看模型缺口" onclick="openCandidateGaps(\'' + cid + '\')">缺字段 ' + c.model_gaps.length + '</span>' : '') + '</td>' +
      '<td class="p-1">' + (c.instances?.length || 0) + '</td>' +
      '<td class="p-1 text-slate-400">' + esc(c.source || '-') + '</td>' +
      '<td class="p-1">' + (statusBadge[c.status] || esc(c.status || '')) + '</td>' +
      '<td class="p-1"><div class="flex gap-1 flex-wrap">' + actions + '</div></td>' +
      '</tr>';
  });
  html += '</tbody></table>';
  el.innerHTML = html;
  const all = $('candCheckAll');
  if (all) all.onchange = () => document.querySelectorAll('.cand-check').forEach(cb => { cb.checked = all.checked; });
}

function _checkedCandidateIds() {
  return Array.from(document.querySelectorAll('.cand-check:checked')).map(cb => cb.value);
}

function _uncheckCandidates() {
  document.querySelectorAll('.cand-check').forEach(cb => { cb.checked = false; });
  const all = $('candCheckAll');
  if (all) all.checked = false;
}

const _BATCH_BTN_IDS = ['btnBatchApprove', 'btnBatchReject', 'btnBatchRestore', 'btnBatchDelete'];
const _BATCH_BTN_BY_ACTION = { approve: 'btnBatchApprove', reject: 'btnBatchReject', restore: 'btnBatchRestore', delete: 'btnBatchDelete' };

// 批量操作 busy 态：禁用全部批量按钮（防重复提交），当前按钮显示进度文案；.btn:disabled 自带半透明样式
function _setBatchBusy(action, text) {
  _BATCH_BTN_IDS.forEach(id => { const b = $(id); if (b) b.disabled = true; });
  const b = $(_BATCH_BTN_BY_ACTION[action]);
  if (b) { if (!b.dataset.origText) b.dataset.origText = b.textContent; b.textContent = text + '…'; }
}
function _clearBatchBusy() {
  _BATCH_BTN_IDS.forEach(id => {
    const b = $(id);
    if (!b) return;
    b.disabled = false;
    if (b.dataset.origText) { b.textContent = b.dataset.origText; delete b.dataset.origText; }
  });
}

async function batchCandidates(action) {
  const ids = _checkedCandidateIds();
  if (!ids.length) return toast('请先勾选要操作的候选行', 'info');
  const labels = { approve: '批量批准', reject: '批量驳回', restore: '批量恢复待审核', delete: '批量删除' };
  if (action === 'delete' && !confirm('确认删除选中的 ' + ids.length + ' 组候选？此操作不可恢复。')) return;
  _setBatchBusy(action, labels[action] + '中（共 ' + ids.length + ' 组）');
  toast(labels[action] + '处理中（共 ' + ids.length + ' 组）…', 'info', 2500);
  try {
    if (action === 'approve' || action === 'reject') {
      const j = await api('/api/ingest/candidates/batch-' + action, { method: 'POST', body: JSON.stringify({ candidate_ids: ids }) });
      const d = j.data || {};
      toast(labels[action] + '完成：生效 ' + (d.affected || 0) + ' 组' + (d.skipped ? '，跳过 ' + d.skipped + ' 组（状态不符）' : ''), 'ok');
    } else {
      let done = 0, failed = 0;
      for (const id of ids) {
        _setBatchBusy(action, labels[action] + '（' + (done + failed + 1) + '/' + ids.length + '）');
        try {
          if (action === 'restore') await api('/api/ingest/candidates/' + id + '/revert', { method: 'POST', body: '{}' });
          else await api('/api/ingest/candidates/' + id, { method: 'DELETE' });
          done++;
        } catch (e) { failed++; }
      }
      toast(labels[action] + '完成：' + done + ' 组' + (failed ? '，失败 ' + failed + ' 组' : ''), failed ? 'err' : 'ok');
    }
    _uncheckCandidates();
    loadCandidates();
    if (action === 'approve') loadInstances();
  } catch (e) { toast('批量操作失败: ' + e.message, 'err'); }
  finally { _clearBatchBusy(); }
}

async function revertCandidate(id) {
  try {
    await api('/api/ingest/candidates/' + id + '/revert', { method: 'POST', body: '{}' });
    toast('候选已恢复为待审核', 'ok');
    loadCandidates();
  } catch (e) { toast('恢复失败: ' + e.message, 'err'); }
}

async function deleteCandidateRow(id) {
  if (!confirm('确认删除该候选（含其全部实例数据）？')) return;
  try {
    await api('/api/ingest/candidates/' + id, { method: 'DELETE' });
    toast('候选已删除', 'ok');
    loadCandidates();
  } catch (e) { toast('删除失败: ' + e.message, 'err'); }
}

// ---- GAP-05：模型缺口弹层 + 一键修复并重发布（导入页就地处理，不跳页） ----
const GAP_KIND_LABELS = {
  missing_attribute: '缺字段',
  enum_value_missing: '枚举缺值',
  constraint_too_strict: '约束过紧',
  type_mismatch: '类型不符',
  unknown: '其他',
};
const GAP_FIX_LABELS = {
  add_attribute: '新增可选属性',
  add_enum_values: '补枚举值',
  remove_pattern: '解除正则约束',
  relax_max_length: '上调最大长度',
  relax_min_length: '下调最小长度',
  relax_maximum: '上调最大值',
  relax_minimum: '下调最小值',
  unset_required: '必填改可选',
};
let _gapCtx = null;
const _gapAttempts = {};

function showModelGapsModal(gaps, ctx) {
  if (!gaps || !gaps.length) return;
  _gapCtx = Object.assign({ gaps: gaps }, ctx || null);
  const rows = gaps.map(g => {
    const kind = GAP_KIND_LABELS[g.kind] || g.kind || '其他';
    const fix = g.fix?.action ? (GAP_FIX_LABELS[g.fix.action] || g.fix.action) : '需人工处理';
    return '<tr class="border-b border-slate-800">' +
      '<td class="p-1"><span class="badge ' + (g.auto_fixable ? 'warning' : 'danger') + '">' + esc(kind) + '</span></td>' +
      '<td class="p-1 font-mono">' + esc(g.attribute_name || g.attribute_id || '-') + '</td>' +
      '<td class="p-1 text-slate-400">' + esc(g.detail || '') + '</td>' +
      '<td class="p-1">' + esc(fix) + '</td>' +
      '</tr>';
  }).join('');
  const autoN = gaps.filter(g => g.auto_fixable).length;
  const hint = ctx?.kind === 'approve'
    ? '候选入库被 SHACL 门禁拦截。兼容项可一键修复模型并自动重发布，随后自动重新审批、继续导入；不兼容项需人工处理。'
    : '数据列未匹配到模型属性（这些列的数据不会被导入）。可一键将缺失字段补入模型（新增可选属性）并自动重发布，随后自动重新上传、继续导入。';
  const content =
    '<p class="text-xs text-slate-400 mb-2">' + esc(hint) + '</p>' +
    '<div class="max-h-80 overflow-auto border border-slate-800 rounded">' +
    '<table class="w-full text-xs border-collapse"><thead class="sticky top-0 bg-slate-900 text-slate-400"><tr>' +
    '<th class="p-1 text-left">类型</th><th class="p-1 text-left">属性</th><th class="p-1 text-left">说明</th><th class="p-1 text-left">动作</th>' +
    '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
    (autoN ? '<div class="mt-3 flex gap-2 justify-end">' +
      '<button class="btn secondary text-xs" onclick="closeModal()">关闭</button>' +
      '<button class="btn text-xs" id="btnFixGaps" onclick="fixModelGaps()">一键修复模型并重发布（' + autoN + ' 项）</button>' +
      '</div>' : '');
  showModal('模型缺口（导入被校验拦截）', content);
}

function openCandidateGaps(cid) {
  const c = (state.candidates || []).find(x => x.id === cid);
  if (c?.model_gaps?.length) {
    showModelGapsModal(c.model_gaps, { kind: 'upload', ontologyId: c.ontology_id, objectType: c.object_type, global: false });
  }
}

async function fixModelGaps() {
  const ctx = _gapCtx;
  if (!ctx) return;
  const key = ctx.kind === 'approve' ? ('c:' + ctx.cid) : ('o:' + (ctx.ontologyId || 'up'));
  _gapAttempts[key] = (_gapAttempts[key] || 0) + 1;
  const btn = $('btnFixGaps');
  if (_gapAttempts[key] > 3) {
    if (btn) { btn.disabled = false; btn.textContent = '一键修复模型并重发布'; }
    toast('自动修复已达 3 次上限，请处理「需人工处理」项后重试', 'err');
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = '修复中…'; }
  try {
    const j = await api('/api/ingest/model-gaps/fix', {
      method: 'POST',
      body: JSON.stringify({ ontology_id: ctx.ontologyId, object_type: ctx.objectType, gaps: ctx.gaps }),
    });
    const d = j.data || {};
    toast('模型已重发布' + (d.version ? '（v' + d.version + '）' : '') + '：' + (d.applied || []).length + ' 项兼容变更生效' +
      (d.skipped?.length ? '，' + d.skipped.length + ' 项需人工处理' : ''), 'ok');
    closeModal();
    if (ctx.kind === 'approve') await approveCandidate(ctx.cid);
    else if (ctx.global) uploadIngestFileGlobal();
    else uploadIngestFile();
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '一键修复模型并重发布'; }
    toast((e.code === 'MODEL_GAP_MANUAL' || e.code === 'MODEL_GAP_NOOP') ? e.message : '修复失败: ' + e.message, 'err');
  }
}

async function approveCandidate(cid) {
  try {
    const j = await api('/api/ingest/candidates/' + cid + '/approve', { method: 'POST', body: '{}' });
    const result = j.data || {};
    if (result.violations?.length) {
      toast('入库被 SHACL 门禁拦截：' + result.violations.length + ' 条违规，可一键修复模型缺口', 'err');
      const cand = (state.candidates || []).find(x => x.id === cid) || {};
      showModelGapsModal(result.model_gaps || [], { kind: 'approve', cid: cid, ontologyId: cand.ontology_id, objectType: cand.object_type });
    } else {
      toast('候选已入库 ' + (result.imported || 0) + ' 条', 'ok');
    }
    loadCandidates();
    loadInstances();
  } catch (e) { toast('入库失败: ' + e.message, 'err'); }
}

async function rejectCandidate(cid) {
  try {
    await api('/api/ingest/candidates/' + cid + '/reject', { method: 'POST', body: '{}' });
    toast('候选已驳回', 'ok');
    loadCandidates();
  } catch (e) { toast('驳回失败: ' + e.message, 'err'); }
}

let reviewingCandidateId = null;
let ingestObjectEditing = false;
let editingObjectClone = null;

function getObjectDefForCandidate(c) {
  const o = state.ontologies.find(x => x.id === c.ontology_id);
  if (!o) return null;
  return (o.objects || []).find(obj => obj.id === c.object_type) || null;
}

function renderAttrInput(attr, value, idx) {
  const inputId = 'instEdit_' + idx + '_' + attr.id;
  const val = value !== undefined && value !== null ? value : '';
  const requiredMark = attr.required ? '<span class="text-red-400">*</span>' : '';
  const label = '<label class="text-xs text-slate-400">' + esc(attr.name || attr.id) + requiredMark + ' <span class="text-slate-600">' + esc(attr.id) + '</span></label>';
  let input = '';
  if (attr.data_type === 'boolean') {
    input = '<select id="' + inputId + '" class="w-full"><option value="" ' + (val === '' ? 'selected' : '') + '>--</option><option value="true" ' + (val === true || val === 'true' ? 'selected' : '') + '>是</option><option value="false" ' + (val === false || val === 'false' ? 'selected' : '') + '>否</option></select>';
  } else if (attr.data_type === 'integer' || attr.data_type === 'float') {
    input = '<input id="' + inputId + '" type="number" class="w-full" value="' + esc(val) + '" />';
  } else if (attr.data_type === 'date') {
    input = '<input id="' + inputId + '" type="date" class="w-full" value="' + esc(val) + '" />';
  } else {
    input = '<input id="' + inputId + '" type="text" class="w-full" value="' + esc(val) + '" />';
  }
  return '<div class="mb-2">' + label + input + '</div>';
}

function renderRelInput(rel, value, idx) {
  const inputId = 'instEdit_' + idx + '_' + rel.id;
  const val = value !== undefined && value !== null ? value : '';
  const label = '<label class="text-xs text-amber-400/90">' + esc(rel.name || rel.id) + ' <span class="text-slate-600">→ ' + esc(rel.target_object) + '</span></label>';
  return '<div class="mb-2">' + label + '<input id="' + inputId + '" type="text" class="w-full" value="' + esc(val) + '" placeholder="目标对象的业务主键值" /></div>';
}

// V2-21 / M3-C：批次健康卡（入库时点观测指标，人工确认卡展示；不阻断审批）
function renderBatchHealthCard(c) {
  const h = c.health;
  if (!h || h.error) {
    return '<div class="text-xs text-slate-600 mb-2">批次健康卡：' + esc((h && h.error) || '未计算（存量候选可经 GET /candidates/{id}/health 补算）') + '</div>';
  }
  const items = ['批次 ' + h.batch_size + (h.stable_key ? '（键 ' + esc(h.stable_key) + '）' : '（未定义主键）')];
  if (h.key_missing_count) items.push('<span class="text-amber-400">缺键 ' + h.key_missing_count + '</span>');
  if (h.key_dup_within_batch) items.push('<span class="text-rose-400">批内重复键 ' + h.key_dup_within_batch + '</span>'
    + (h.key_dup_groups && Object.keys(h.key_dup_groups).length ? '（' + esc(Object.keys(h.key_dup_groups).join(', ')) + '）' : ''));
  if (h.key_dup_with_existing && h.key_dup_with_existing.length) items.push('<span class="text-amber-400">与存量重复 ' + h.key_dup_with_existing.length + ' 键</span>');
  if (h.enum_violation_total) items.push('<span class="text-rose-400">枚举出域 ' + h.enum_violation_total + ' 处</span>');
  if (h.required_fill_rate !== null && h.required_fill_rate < 1) items.push('<span class="text-amber-400">必填填充率 ' + Math.round(h.required_fill_rate * 100) + '%</span>');
  const fr = h.freshness || {};
  items.push('新鲜度：' + (fr.basis === 'fetched_at' ? (fr.age_days === null ? '未知' : fr.age_days + ' 天') : '刚上传'));
  const bad = h.key_missing_count || h.key_dup_within_batch || (h.key_dup_with_existing && h.key_dup_with_existing.length) || h.enum_violation_total;
  return '<div class="mb-2 p-2 rounded border ' + (bad ? 'border-amber-500/40 bg-amber-500/5' : 'border-emerald-500/30') + ' text-xs space-y-0.5">'
    + '<div class="text-slate-400 font-medium">批次健康卡（V2-21 观测指标，不阻断审批）</div>'
    + '<div class="text-slate-500">' + items.join(' · ') + '</div>'
    + (h.enum_violations && Object.keys(h.enum_violations).length
      ? '<div class="text-rose-400/80">出域明细：' + Object.entries(h.enum_violations).map(([aid, d]) => esc(d.name || aid) + '=' + esc((d.values || []).join('/'))).join('、') + '</div>' : '')
    + '</div>';
}

function startReviewCandidate(cid) {
  const c = state.candidates.find(x => x.id === cid);
  if (!c) return toast('候选未找到', 'err');
  reviewingCandidateId = cid;
  const readOnly = c.status !== 'pending';
  const objDef = getObjectDefForCandidate(c);
  const attrs = objDef?.attributes || [];
  const rels = objDef?.relations || [];
  const rows = (c.instances || []).map((inst, idx) => {
    const inputs = attrs.map(a => renderAttrInput(a, inst[a.id], idx)).join('') +
      rels.map(r => renderRelInput(r, inst[r.id], idx)).join('');
    const delBtn = readOnly ? '' : ' <span class="cursor-pointer text-amber-400" onclick="deleteReviewInstance(' + idx + ')">删除</span>';
    return '<div class="p-3 rounded border border-slate-700/50 mb-2">' +
      '<div class="flex justify-between text-xs text-slate-500 mb-2">#' + idx + delBtn + '</div>' +
      '<div class="grid grid-cols-2 gap-2">' + inputs + '</div>' +
    '</div>';
  }).join('');
  const saveBtn = readOnly ? '' : '<button class="btn" onclick="saveReviewCandidate()">保存修改</button>';
  const readOnlyNote = readOnly ? '<div class="text-xs text-slate-500 mb-2">当前状态为「' + (c.status === 'imported' ? '已入库' : '已驳回') + '」，只读查看。</div>' : '';
  const content = readOnlyNote + renderBatchHealthCard(c) + '<div class="space-y-2 max-h-[420px] overflow-auto mb-3">' + rows + '</div>' +
    '<div class="flex gap-2">' + saveBtn + '<button class="btn secondary" onclick="closeModal()">关闭</button></div>';
  showModal(readOnly ? '查看候选实例' : '审核候选实例', content, { readOnly });
}

function readAttrValue(attr, raw) {
  if (raw === '' || raw === undefined || raw === null) return null;
  if (attr.data_type === 'boolean') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return null;
  }
  if (attr.data_type === 'integer') {
    const v = parseInt(raw, 10);
    return isNaN(v) ? raw : v;
  }
  if (attr.data_type === 'float') {
    const v = parseFloat(raw);
    return isNaN(v) ? raw : v;
  }
  return raw;
}

async function saveReviewCandidate() {
  if (!reviewingCandidateId) return;
  const c = state.candidates.find(x => x.id === reviewingCandidateId);
  if (!c) return;
  const objDef = getObjectDefForCandidate(c);
  const attrs = objDef?.attributes || [];
  const rels = objDef?.relations || [];
  const edits = [];
  for (let idx = 0; idx < (c.instances || []).length; idx++) {
    const inst = { object_type: c.object_type };
    for (const a of attrs) {
      const el = $('instEdit_' + idx + '_' + a.id);
      if (!el) continue;
      const v = readAttrValue(a, el.value.trim());
      if (v !== null) inst[a.id] = v;
    }
    for (const r of rels) {
      const el = $('instEdit_' + idx + '_' + r.id);
      if (!el) continue;
      if (el.value.trim()) inst[r.id] = el.value.trim();
    }
    edits.push(inst);
  }
  try {
    await api('/api/ingest/candidates/' + reviewingCandidateId + '/instances', {
      method: 'PUT',
      body: JSON.stringify({ instances: edits })
    });
    toast('候选实例已更新', 'ok');
    closeModal();
    loadCandidates();
  } catch (e) { toast('保存失败: ' + e.message, 'err'); }
}

async function deleteReviewInstance(idx) {
  if (!reviewingCandidateId) return;
  try {
    await api('/api/ingest/candidates/' + reviewingCandidateId + '/instances/' + idx, { method: 'DELETE' });
    toast('已删除实例 #' + idx, 'ok');
    startReviewCandidate(reviewingCandidateId);
    loadCandidates();
  } catch (e) { toast('删除失败: ' + e.message, 'err'); }
}

// 实例统一取「本体全局缓存」：左侧树各对象实例数、关系血缘、对象视图列表、全部实例列表
// 都从同一份全量数据本地过滤。旧实现按选中对象请求会丢全量数据，导致树计数失真、
// 跨对象血缘查不到实例；现在一次拉全，切换对象/搜索/过滤零请求
// 按 total 循环翻页，把某本体的实例全量拉到本地（修复「单页截断」：单页最多 pageSize 条，
// 实例数超过单页上限时只取第 1 页会让其余对象计数恒为 0、total 失真）。
// 达到 max（默认 5000）条时截断并提示改用筛选，避免超大集一次性拉满阻塞前端。
async function fetchAllInstances(ontologyId, max) {
  if (max == null) max = 5000;
  const PAGE_SIZE = 200;
  const items = [];
  let page = 1;
  let total = Infinity;
  while (items.length < total) {
    const j = await api('/api/ingest/instances?ontology_id=' + encodeURIComponent(ontologyId) +
      '&page=' + page + '&pageSize=' + PAGE_SIZE);
    total = (j.data && j.data.total) || 0;
    const batch = (j.data && j.data.items) || [];
    items.push(...batch);
    page++;
    if (!batch.length) break;                 // 空页兜底，防止异常 total 导致死循环
    if (items.length >= max) {
      if (total > max) toast('实例共 ' + total + ' 条，超出 ' + max + ' 条加载上限，仅加载前 ' + max + ' 条；请用搜索 / 对象过滤缩小范围', 'warn');
      break;
    }
  }
  return items;
}

async function loadInstances() {
  const ontologyId = $('ingestOntology').value;
  if (!ontologyId) {
    state.instances = [];
    renderIngestTarget(); renderInstanceList(); renderAllInstanceList(); updateIngestTabBadges();
    return;
  }
  try {
    state.instances = await fetchAllInstances(ontologyId);
    // 若详情弹层正开着，刷新其指向为最新记录
    if (state.selectedInstance) {
      const cur = state.instances.find(x => x.id === state.selectedInstance.id);
      if (cur) state.selectedInstance = cur;
    }
    renderIngestTarget();
    renderInstanceList();
    renderAllInstanceList();
    updateIngestTabBadges();
  } catch (e) { toast('加载实例失败: ' + e.message, 'err'); }
}

// 对象视图：当前选中对象的实例列表（从全局缓存过滤，切换对象即时刷新）
function renderInstanceList() {
  const el = $('instanceList');
  if (!el) return;
  const countEl = $('instanceCount');
  const obj = state.selectedIngestObject;
  const list = (state.instances || []).filter(it => !obj || it.object_type === obj.id);
  const scope = obj ? '「' + (obj.name || obj.id) + '」' : '全部对象';
  if (countEl) countEl.textContent = scope + ' 共 ' + list.length + ' 条';
  if (!list.length) {
    if (!(state.ontologies || []).length) {
      el.innerHTML = '<div class="text-sm text-slate-500">当前项目暂无本体，因此没有已入库实例。请先在「建模」页创建本体，或切换其他项目。</div>';
    } else if (!obj) {
      el.innerHTML = '<div class="text-sm text-slate-500">请先在左侧树中选择一个对象，此处展示该对象已入库的实例。</div>';
    } else {
      el.innerHTML = '<div class="text-sm text-slate-500">对象「' + esc(obj.name || obj.id) + '」暂无已入库实例。使用下方「导入 / 添加实例」上传文件或粘贴记录，或到「导入与审核」页做多对象批量导入。</div>';
    }
    return;
  }
  el.innerHTML = _instanceTableHtml(list, false);
}

// 全部实例 tab：全局列表 + 关键字搜索 + 对象类型过滤
function renderAllInstanceList() {
  const el = $('allInstanceList');
  if (!el) return;
  const countEl = $('allInstanceCount');
  const sel = $('allInstanceFilter');
  // 对象过滤下拉与当前本体的对象集合同步（本体切换后自动重置为全部）
  if (sel) {
    const ont = state.ontologies.find(o => o.id === $('ingestOntology').value);
    const objs = ont ? (ont.objects || []) : [];
    const cur = sel.value;
    sel.innerHTML = '<option value="">全部对象</option>' +
      objs.map(o => '<option value="' + esc(o.id) + '">' + esc(o.name || o.id) + '</option>').join('');
    if (cur && objs.some(o => o.id === cur)) sel.value = cur;
    else { sel.value = ''; state.allInstanceObjectFilter = ''; }
  }
  const q = (state.allInstanceQ || '').trim().toLowerCase();
  const objF = state.allInstanceObjectFilter || '';
  const list = (state.instances || []).filter(it => {
    if (objF && it.object_type !== objF) return false;
    if (!q) return true;
    const hay = JSON.stringify({ id: it.id || it.node_id, t: it.object_type, d: it.instance || it.props || it }).toLowerCase();
    return hay.includes(q);
  });
  if (countEl) countEl.textContent = '共 ' + list.length + ' / ' + (state.instances || []).length + ' 条';
  if (!list.length) {
    el.innerHTML = '<div class="text-sm text-slate-500">' + ((state.instances || []).length
      ? '没有符合搜索 / 过滤条件的实例。'
      : '当前本体暂无已入库实例，先到「导入与审核」页上传数据。') + '</div>';
    return;
  }
  el.innerHTML = _instanceTableHtml(list, true);
}

// ---- 实例列表表格化（对象视图 / 全部实例 tab 共用） ----
// 列 = 对象属性（本体 schema 驱动）+ 数据血缘 + 内容开放 + 入库时间；行 = 每条实例的值。
// 固定窗口高约 10 行，超出在窗口内滚动查看（表头吸顶）；点行进详情弹层。
// 行数据挂在 _instanceTableRows，onclick 按下标取（避免整包 JSON 塞进 HTML 属性）。
let _instanceTableRows = [];
const INSTANCE_TABLE_WINDOW_ROWS = 10;   // 固定窗口行数
const INSTANCE_TABLE_MAX_UNION_ATTRS = 8; // 跨对象并集模式的属性列上限（防列爆炸）

function _instanceObjDefOf(inst) {
  const ont = state.ontologies.find(o => o.id === inst.ontology_id) || {};
  return (ont.objects || []).find(o => o.id === inst.object_type) || {};
}

// HTML 属性值转义（esc 之外再处理引号：实例属性值/批次 id 等用户数据可能含 ' 或 "）
function _qa(s) {
  return esc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// 属性值纯文本（title 用）与单元格 HTML（空值淡化显示 —）
function _attrCellText(v) {
  if (v === undefined || v === null) return '';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}
function _attrCellHtml(v) {
  const s = _attrCellText(v);
  return s === '' ? '<span class="text-slate-600">—</span>' : esc(s);
}

// 血缘列：渠道 · 导入批次 · 源连接（列表行为轻量标注，六要素细粒度血缘在详情弹层看）
function _lineageCellHtml(inst) {
  const parts = [];
  const ch = { upload: '上传', external_mcp: 'MCP', cdc: 'CDC' }[inst.channel] || inst.channel;
  if (ch) parts.push(esc(ch));
  if (inst.content_mode === 'federated') parts.push('<span class="text-indigo-300">⛓联邦</span>');
  if (inst.candidate_id) parts.push('<span title="导入批次: ' + _qa(inst.candidate_id) + '">批次…' + esc(String(inst.candidate_id).slice(-6)) + '</span>');
  const src = (inst.instance && inst.instance._source) || {};
  if (src.connection_id) parts.push('<span title="源连接: ' + _qa(src.connection_id) + '">源:' + esc(String(src.connection_id).slice(0, 12)) + '</span>');
  else if (inst.source && inst.source.kind) parts.push('<span title="来源: ' + _qa(inst.source.kind) + '">' + esc(inst.source.kind) + '</span>');
  return parts.length ? parts.join(' · ') : '<span class="text-slate-600">—</span>';
}

// 开放列：🔒受限 / 联邦回源 / 私有（仅上传者）/ 开放 n用户·m部门；悬浮看明细
function _openCellHtml(inst) {
  if (inst.content_restricted) return '<span class="text-amber-400" title="上传型实例内容未对你的账号开放，仅可见元数据">🔒 受限</span>';
  if (inst.content_mode === 'federated') return '<span class="text-slate-600">—</span>';
  if (!inst.uploaded_by) return '<span class="text-slate-600">—</span>';
  const co = inst.content_open || {};
  const nu = (co.users || []).length, nd = (co.departments || []).length;
  const detail = '上传者: ' + (inst.uploaded_by || '-') + ' · 开放用户 [' + (co.users || []).join(', ') + '] 部门 [' + (co.departments || []).join(', ') + ']';
  if (!nu && !nd) return '<span class="text-slate-500" title="' + _qa(detail) + '">私有</span>';
  return '<span title="' + _qa(detail) + '">开放 ' + nu + ' 用户' + (nd ? ' · ' + nd + ' 部门' : '') + '</span>';
}

function _instanceTableHtml(list, global) {
  _instanceTableRows = list;
  // 列定义：选定单一对象 → 用其 schema 属性列（完整）；跨对象 → 属性并集（截断防爆炸）
  let fixedObj = null;
  if (global) {
    if (state.allInstanceObjectFilter) {
      const ont = state.ontologies.find(o => o.id === $('ingestOntology').value) || {};
      fixedObj = (ont.objects || []).find(o => o.id === state.allInstanceObjectFilter) || null;
    }
  } else {
    fixedObj = state.selectedIngestObject || null;
  }
  let attrs = [], unionTruncated = false;
  if (fixedObj) {
    attrs = (fixedObj.attributes || []).slice();
  } else {
    const seen = {};
    attrs = [];
    for (const it of list) {
      for (const a of (_instanceObjDefOf(it).attributes || [])) {
        if (!seen[a.id]) { seen[a.id] = 1; attrs.push(a); }
      }
    }
    if (attrs.length > INSTANCE_TABLE_MAX_UNION_ATTRS) {
      attrs = attrs.slice(0, INSTANCE_TABLE_MAX_UNION_ATTRS);
      unionTruncated = true;
    }
  }
  const th = 'border border-slate-700 px-2 py-1.5 text-left font-medium text-slate-400 whitespace-nowrap';
  const thead = '<thead class="sticky top-0 z-10"><tr>'
    + (global ? '<th class="' + th + ' bg-slate-900">对象</th>' : '')
    + attrs.map(a => '<th class="' + th + ' bg-slate-900" title="' + _qa(a.id) + (a.required ? ' · 必填' : '') + '">'
        + esc(a.name || a.id) + (a.required ? '<span class="text-rose-400">*</span>' : '') + '</th>').join('')
    + (unionTruncated ? '<th class="' + th + ' bg-slate-900" title="跨对象属性并集仅展示前 ' + INSTANCE_TABLE_MAX_UNION_ATTRS + ' 列，选定单个对象可看全">…</th>' : '')
    + '<th class="' + th + ' bg-slate-900" title="数据血缘：渠道 · 导入批次 · 源连接（六要素血缘见详情弹层）">血缘</th>'
    + '<th class="' + th + ' bg-slate-900" title="内容开放（上传型默认仅上传者可读）">开放</th>'
    + '<th class="' + th + ' bg-slate-900">入库时间</th>'
    + '</tr></thead>';
  const td = 'border border-slate-700/60 px-2 py-1.5 align-top';
  const rows = list.map((inst, i) => {
    const data = inst.instance || inst.props || inst;
    const sel = state.selectedInstance && state.selectedInstance.id === inst.id;
    const fedBadge = inst.content_mode === 'federated' ? ' <span class="badge" style="background:#312e81;color:#a5b4fc">联邦</span>' : '';
    return '<tr class="cursor-pointer ' + (sel ? 'bg-slate-800/60' : 'hover:bg-slate-800/40') +
        '" onclick="selectInstance(_instanceTableRows[' + i + '])">'
      + (global ? '<td class="' + td + ' whitespace-nowrap"><span class="badge">' + esc(inst.object_type || '') + '</span></td>' : '')
      + attrs.map(a => {
          const full = _attrCellText(data[a.id]);
          return '<td class="' + td + ' max-w-[220px] truncate" title="' + _qa(full) + '">' + _attrCellHtml(data[a.id]) + '</td>';
        }).join('')
      + (unionTruncated ? '<td class="' + td + ' text-slate-600">…</td>' : '')
      + '<td class="' + td + ' whitespace-nowrap text-slate-400">' + _lineageCellHtml(inst) + '</td>'
      + '<td class="' + td + ' whitespace-nowrap text-slate-400">' + _openCellHtml(inst) + '</td>'
      + '<td class="' + td + ' whitespace-nowrap text-slate-400">' + (inst.imported_at ? esc(String(inst.imported_at).slice(0, 16).replace('T', ' ')) : '<span class="text-slate-600">—</span>') + '</td>'
      + '</tr>';
  }).join('');
  const winH = INSTANCE_TABLE_WINDOW_ROWS * 34;
  return '<div class="overflow-auto rounded-lg border border-slate-700/50" style="max-height:' + winH + 'px">'
    + '<table class="w-full text-xs border-collapse">' + thead + '<tbody>' + rows + '</tbody></table></div>'
    + (list.length > INSTANCE_TABLE_WINDOW_ROWS
        ? '<div class="text-[11px] text-slate-500 mt-1">窗口内显示前 ' + INSTANCE_TABLE_WINDOW_ROWS + ' 条，共 ' + list.length + ' 条 —— 在窗口内滚动查看其余实例</div>'
        : '');
}

// 实例详情弹层：懒创建一次，供左树节点 / 对象视图列表 / 全部实例列表三处入口共用。
// 旧版是页面底部内联面板 + scrollIntoView，点击实例会把浏览位置带到页面底，
// 且与全局卡片混排；改为弹层后列表上下文保持不动，看完即关
function _ensureInstanceModal() {
  let m = $('instanceModal');
  if (!m) {
    m = document.createElement('div');
    m.id = 'instanceModal';
    m.className = 'fixed inset-0 z-50 flex items-center justify-center bg-black/60 hidden';
    m.innerHTML =
      '<div class="bg-slate-900 border border-slate-700 rounded-xl shadow-2xl w-[720px] max-w-[95vw] max-h-[88vh] flex flex-col">' +
      '  <div class="flex justify-between items-start p-4 border-b border-slate-800">' +
      '    <div><h3 id="instanceModalTitle" class="font-medium"></h3>' +
      '    <div id="instanceModalMeta" class="text-xs text-slate-500 mt-1"></div></div>' +
      '    <button class="btn secondary text-xs" onclick="closeInstanceDetail()">关闭 ✕</button>' +
      '  </div>' +
      '  <div id="instanceDetailBody" class="p-4 overflow-y-auto space-y-3"></div>' +
      '  <div class="flex gap-2 p-4 border-t border-slate-800 justify-end">' +
      '    <button class="btn" style="background:#991b1b" onclick="deleteInstance()">删除</button>' +
      '    <button class="btn secondary" onclick="closeInstanceDetail()">关闭</button>' +
      '    <button class="btn success" onclick="saveInstanceEdit()">保存</button>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(m);
    m.addEventListener('click', e => { if (e.target === m) closeInstanceDetail(); });
  }
  return m;
}

function renderInstanceDetail(inst) {
  _ensureInstanceModal().classList.remove('hidden');
  state.selectedInstance = inst;
  const data = inst.instance || inst.props || inst;
  const ontology = state.ontologies.find(o => o.id === inst.ontology_id) || {};
  const objDef = (ontology.objects || []).find(o => o.id === inst.object_type) || {};

  const isFed = inst.content_mode === 'federated' || !!inst.content_resolution;
  $('instanceModalTitle').innerHTML = esc(data.name || data.title || inst.id || inst.node_id || '实例详情') +
    ' <span class="badge">' + esc(inst.object_type || '') + '</span>' +
    (isFed ? ' <span class="badge" style="background:#312e81;color:#a5b4fc">联邦</span>' : '');
  $('instanceModalMeta').textContent = (inst.id || inst.node_id || '') + ' · ' + (inst.object_type || '') +
    (inst.imported_at ? ' · 入库 ' + inst.imported_at : '');

  let html = '';

  // V2-02：源连接型实例——联邦来源面板（回源状态/回退提示）
  if (isFed) html += renderFederationPanel(inst);

  // V2-06：上传型实例内容默认仅上传者可读——未开放者只见元数据，显式提示（不静默）
  if (inst.content_restricted) {
    html += '<div class="p-2 rounded border border-amber-700/50 bg-amber-900/20 text-xs text-amber-300">'
      + '🔒 内容受限：该上传型实例的内容默认仅上传者可读；当前账号未被开放范围包含，仅展示键/类型等元数据。</div>';
  }
  html += renderContentOpenPanel(inst);

  // 可编辑属性（联邦实例内容值只读：值实时回源，禁止本地编辑/保存）
  const attrRows = (objDef.attributes || []).map(a => {
    const val = data[a.id];
    const inputVal = (val === undefined || val === null) ? '' : String(val);
    const input = '<input class="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200' + (isFed ? ' opacity-50' : '') + '" ' +
      'data-attr="' + esc(a.id) + '" value="' + esc(inputVal) + '"' + (isFed ? ' disabled' : '') + ' />';
    return '<tr><td class="border border-slate-700 p-1 text-slate-400">' + esc(a.name || a.id) + (a.required ? '*' : '') + '</td><td class="border border-slate-700 p-1">' + input + '</td></tr>';
  }).join('');
  html += '<div><label>属性' + (isFed ? '（联邦实例：内容值实时回源，只读）' : '（点击表格可直接编辑）') + '</label><table class="w-full text-xs border-collapse" id="instanceEditTable">' + attrRows + '</table></div>';

  // 数据血缘（V2-08 细粒度血缘：六要素垂直链＋上游追溯，异步加载）
  html += renderLineagePanel(inst);

  // 关系血缘
  html += renderLineage(inst, objDef, ontology);
  $('instanceDetailBody').innerHTML = html;
  loadInstanceLineage(inst); // V2-08：血缘面板异步填充（失败回退本地 _source 静态展示）
  if (isFed && !inst.content_resolution) loadFederationDetail(inst); // V2-02：列表行仅轻量标注，详情路径回源合并
}

// V2-02：联邦来源面板——展示源连接与回源状态（federated/fallback/legacy_local/unavailable）
function renderFederationPanel(inst) {
  const cr = inst.content_resolution || {};
  if (!cr.source_connection && !cr.connection_name && !cr.mode && !cr.error && !cr.stale) {
    return '<div class="p-2 rounded border border-indigo-700/40 bg-indigo-900/20 text-xs text-indigo-300">'
      + '⛓ 联邦实例：内容值正从源系统实时回源…</div>';
  }
  const modeText = {
    federated: '实时回源',
    fallback: '回源失败 — 展示回退值（旧值快照）',
    legacy_local: '回源失败 — 展示迁移前本地值（可能陈旧）',
    unavailable: '回源失败 — 无可用内容值',
  }[cr.mode] || (cr.mode || '回源中');
  const lines = [];
  if (cr.connection_name || cr.source_connection) lines.push('源连接：' + (cr.connection_name || cr.source_connection));
  if (cr.as_of) lines.push('数据时点：' + cr.as_of);
  if (cr.stale) lines.push('⚠ 陈旧数据（源端不可达时的最后已知值）');
  const errCls = cr.error ? 'border-rose-700/50 bg-rose-900/20 text-rose-300' : 'border-indigo-700/40 bg-indigo-900/20 text-indigo-300';
  return '<div class="p-2 rounded border ' + errCls + ' text-xs space-y-0.5">'
    + '<div class="font-medium">⛓ 联邦实例 · ' + esc(modeText) + '</div>'
    + lines.map(l => '<div>' + esc(l) + '</div>').join('')
    + (cr.error ? '<div>' + esc(String(cr.error)) + '</div>' : '')
    + '</div>';
}

// V2-02：联邦实例懒加载回源结果（详情端点合并回源；合并后 content_resolution 必存在，不会循环）
async function loadFederationDetail(inst) {
  try {
    const j = await api('/api/ingest/instances/' + encodeURIComponent(inst.id || inst.node_id));
    const full = j.data;
    if (state.selectedInstance && state.selectedInstance.id === (inst.id || inst.node_id)) {
      state.selectedInstance = full;
      renderInstanceDetail(full);
    }
  } catch (e) { /* 回源失败由后端在 content_resolution.error 中表达，面板按列表标注展示 */ }
}

// ---- GAP-09：生成草稿差异审核（生成结果 → 当前模型；逐项采纳/拒绝、一键采纳全部） ----
let _diffCtx = null;

function _ddSourceLabel(o) {
  const src = o.draft_source === 'text' ? 'AI文本' : o.draft_source === 'document' ? '文档' : o.draft_source === 'table' ? '表格' : '草稿';
  return esc(o.name || o.id) + '（' + src + '）';
}

// opts: { sourceId?, targetId? }——生成后自动打开（sourceId=新草稿, targetId=原当前本体）或详情面板手动打开
async function openDraftDiffReview(opts) {
  opts = opts || {};
  const all = state.ontologies || [];
  const sources = all.filter(o => o.status === 'draft');
  if (!sources.length) return toast('没有可审核的生成草稿（先经 AI/文档/表格生成一个草稿）', 'info');
  let sourceId = opts.sourceId && sources.some(o => o.id === opts.sourceId) ? opts.sourceId : sources[0].id;
  const targets = all.filter(o => o.id !== sourceId);
  if (!targets.length) return toast('没有可作为目标的本体（需至少存在另一个本体）', 'info');
  let targetId = opts.targetId && targets.some(o => o.id === opts.targetId) ? opts.targetId
    : (state.currentOntology && state.currentOntology.id !== sourceId ? state.currentOntology.id : targets[0].id);
  _diffCtx = { sourceId, targetId, changes: [], alignment: [], loaded: false };

  const srcOpts = sources.map(o => '<option value="' + o.id + '"' + (o.id === sourceId ? ' selected' : '') + '>' + _ddSourceLabel(o) + '</option>').join('');
  const content =
    '<p class="text-xs text-slate-400 mb-3">对比「生成草稿 → 目标本体」的结构差异，逐项勾选后合并进目标本体。兼容项默认勾选；不兼容项（删除/类型变化/取值收窄等）默认不勾，需显式确认。目标本体须为草稿，已发布本体请走变更提案。</p>'
    + '<div class="flex gap-2 items-center mb-1"><label class="text-xs text-slate-400 w-16 shrink-0">来源草稿</label>'
    + '<select id="ddSource" class="flex-1" onchange="_ddSourceChanged()">' + srcOpts + '</select></div>'
    + '<div class="flex gap-2 items-center mb-3"><label class="text-xs text-slate-400 w-16 shrink-0">目标本体</label>'
    + '<select id="ddTarget" class="flex-1" onchange="_ddTargetChanged()"></select>'
    + '<button class="btn secondary text-xs shrink-0" onclick="_ddReload()">重新对比</button></div>'
    + '<div id="ddSummary" class="text-xs mb-2"></div>'
    + '<div id="ddBody" class="max-h-80 overflow-auto border border-slate-700 rounded"></div>'
    + '<div class="mt-3 flex gap-2 items-center flex-wrap">'
    + '<label class="text-xs text-slate-400 mr-auto"><input type="checkbox" id="ddDropSrc"> 采纳后删除生成草稿</label>'
    + '<button class="btn secondary text-xs" onclick="closeModal()">关闭</button>'
    + '<button class="btn secondary text-xs" onclick="_ddSelectAll(\'compat\')">只选兼容项</button>'
    + '<button class="btn secondary text-xs" onclick="_ddSelectAll(\'all\')">一键采纳全部</button>'
    + '<button class="btn text-xs" id="btnDdAdopt" onclick="applyDraftDiff()">确认采纳</button>'
    + '</div>';
  showModal('草稿差异审核（生成结果 → 当前模型）', content);
  _ddRenderTargets();
  await _ddReload();
}

function _ddRenderTargets() {
  const el = $('ddTarget');
  if (!el || !_diffCtx) return;
  const targets = (state.ontologies || []).filter(o => o.id !== _diffCtx.sourceId);
  el.innerHTML = targets.map(t => {
    const st = t.status === 'draft' ? '草稿' : '已发布';
    return '<option value="' + t.id + '"' + (t.id === _diffCtx.targetId ? ' selected' : '') + '>'
      + esc(t.name || t.id) + '（' + st + (t.status !== 'draft' ? '·仅查看差异' : '') + '）</option>';
  }).join('');
}

function _ddSourceChanged() {
  if (!_diffCtx) return;
  _diffCtx.sourceId = $('ddSource').value;
  const targets = (state.ontologies || []).filter(o => o.id !== _diffCtx.sourceId);
  if (!targets.some(t => t.id === _diffCtx.targetId) && targets.length) _diffCtx.targetId = targets[0].id;
  _diffCtx.loaded = false;
  _ddRenderTargets();
  _ddReload();
}

function _ddTargetChanged() { if (_diffCtx) { _diffCtx.targetId = $('ddTarget').value; _ddReload(); } }

async function _ddReload() {
  const ctx = _diffCtx;
  if (!ctx) return;
  const btn = $('btnDdAdopt'); if (btn) btn.disabled = true;
  $('ddSummary').textContent = '对比中…';
  try {
    const j = await api('/api/ontologies/' + ctx.targetId + '/draft-diff', {
      method: 'POST', body: JSON.stringify({ source_draft_id: ctx.sourceId, align: true }),
    });
    ctx.changes = (j.data.diff || {}).changes || [];
    ctx.alignment = j.data.alignment || [];
    ctx.loaded = true;
    _ddRenderDiff();
  } catch (e) {
    $('ddSummary').textContent = '';
    $('ddBody').innerHTML = '<p class="text-xs text-red-400 p-3">' + esc(e.message || String(e)) + '</p>';
  }
}

function _ddRenderDiff() {
  const ctx = _diffCtx;
  if (!ctx) return;
  const objNames = {};
  (state.ontologies || []).forEach(o => (o.objects || []).forEach(ob => { objNames[ob.id] = ob.name; }));
  const compatN = ctx.changes.filter(c => c.compatible).length;
  const tgt = (state.ontologies || []).find(o => o.id === ctx.targetId);
  const locked = tgt && tgt.status !== 'draft';
  const aligns = ctx.alignment || [];
  const alignTip = aligns.length
    ? ' · 已自动对齐 ' + aligns.length + ' 个同名对象（' + aligns.map(a => esc(a.source_name) + '→' + esc(a.target_name) + '/' +
        { exact: '名称', synonym: '字典同义词', semantic: '相似度' }[a.method || ''] + '）').join('、') + '，歧义未对齐项按新增/删除列出，请核对'
    : '';
  $('ddSummary').innerHTML = '共 <b>' + ctx.changes.length + '</b> 项差异：兼容 ' + compatN + ' 项 / 不兼容 '
    + (ctx.changes.length - compatN) + ' 项'
    + (ctx.changes.length && ctx.changes.every(c => c.compatible) ? '（整体兼容）' : '')
    + alignTip
    + (locked ? '<span class="text-red-400"> · 目标已发布：仅可查看差异，采纳请走变更提案</span>' : '');
  if (!ctx.changes.length) {
    $('ddBody').innerHTML = '<p class="text-xs text-slate-400 p-3">两个模型无结构差异，无需采纳。</p>';
    const btn = $('btnDdAdopt'); if (btn) btn.disabled = true;
    return;
  }
  const rows = ctx.changes.map((c, i) => {
    const obj = c.object_id ? (objNames[c.object_id] || c.object_id) : '-';
    const sub = c.attribute_id || c.relation_id || c.constraint_id || c.function_id || '';
    return '<tr class="border-b border-slate-800">'
      + '<td class="p-1"><input type="checkbox" id="ddc' + i + '"' + (c.compatible && !locked ? ' checked' : '') + (locked ? ' disabled' : '') + ' onchange="_ddUpdateCount()"></td>'
      + '<td class="p-1 whitespace-nowrap"><span class="badge ' + (c.compatible ? 'success' : 'danger') + '">' + esc(_csKindLabel(c.kind)) + '</span></td>'
      + '<td class="p-1 font-mono text-slate-300">' + esc(obj) + (sub ? ' <span class="text-slate-500">' + esc(sub) + '</span>' : '') + '</td>'
      + '<td class="p-1 text-slate-400 break-all">' + esc(c.detail || '') + '</td>'
      + '</tr>';
  }).join('');
  $('ddBody').innerHTML = '<table class="w-full text-xs border-collapse"><thead class="sticky top-0 bg-slate-900 text-slate-400"><tr>'
    + '<th class="p-1 w-10">采纳</th><th class="p-1 text-left">变更</th><th class="p-1 text-left">对象 / 成员</th><th class="p-1 text-left">说明</th></tr></thead><tbody>'
    + rows + '</tbody></table>';
  _ddUpdateCount();
}

function _ddSelectAll(mode) {
  const ctx = _diffCtx; if (!ctx) return;
  ctx.changes.forEach((c, i) => {
    const box = document.getElementById('ddc' + i);
    if (box && !box.disabled) box.checked = mode === 'all' ? true : (mode === 'compat' ? !!c.compatible : false);
  });
  _ddUpdateCount();
}

function _ddUpdateCount() {
  const ctx = _diffCtx; if (!ctx) return;
  const n = ctx.changes.filter((c, i) => { const b = document.getElementById('ddc' + i); return b && b.checked; }).length;
  const btn = $('btnDdAdopt');
  if (btn) { btn.textContent = '确认采纳（' + n + ' 项）'; btn.disabled = n === 0; }
}

async function applyDraftDiff() {
  const ctx = _diffCtx; if (!ctx) return;
  const idx = ctx.changes.map((c, i) => { const b = document.getElementById('ddc' + i); return b && b.checked ? i : -1; }).filter(i => i >= 0);
  if (!idx.length) return toast('请至少勾选一项变更', 'info');
  const btn = $('btnDdAdopt'); btn.disabled = true;
  const drop = $('ddDropSrc') && $('ddDropSrc').checked;
  try {
    const j = await api('/api/ontologies/' + ctx.targetId + '/adopt-changes', {
      method: 'POST', body: JSON.stringify({ source_draft_id: ctx.sourceId, adopt: idx, align: true }),
    });
    const tgt = (state.ontologies || []).find(o => o.id === ctx.targetId);
    toast('已采纳 ' + j.data.adopted + ' 项' + (j.data.skipped ? '（' + j.data.skipped + ' 项无变化跳过）' : '')
      + (j.data.synonyms_recorded ? '；沉淀字典同义词 ' + j.data.synonyms_recorded + ' 条' : '')
      + ' → ' + (tgt?.name || ctx.targetId), 'ok');
    if (drop) {
      try {
        await api('/api/ontologies/' + ctx.sourceId + '?force=true', { method: 'DELETE' });
        toast('生成草稿已删除', 'ok');
      } catch (e2) { toast('生成草稿删除失败：' + (e2.message || e2), 'err'); }
    }
    _diffCtx = null;
    closeModal();
    await loadOntologies();
    const t = (state.ontologies || []).find(o => o.id === ctx.targetId);
    if (t) selectOntology(t);
  } catch (e) {
    toast('采纳失败：' + (e.message || e), 'err', 8000);
    if (btn) btn.disabled = false;
  }
}

// ---- V2-06 / M2-C：上传型实例内容开放管理（仅上传者/admin 可见）----
function renderContentOpenPanel(inst) {
  const me = _meUser();
  const canManage = !me || me.role === 'admin' || (inst.uploaded_by || '') === me.username || !inst.uploaded_by;
  if (!canManage) {
    const opened = (inst.content_open?.users || []).join(', ') || '';
    return opened ? '<p class="text-[11px] text-slate-500">内容已开放给：' + esc(opened) + '</p>' : '';
  }
  if (!inst.uploaded_by && !(inst.instance && Object.keys(inst.instance).length)) return '';
  const co = inst.content_open || {};
  return '<div><label>内容开放管理（V2-06：默认仅上传者可读；上限=本体共享等级可见范围）</label>'
    + '<div class="text-[11px] text-slate-500 mb-1">当前开放：用户 [' + esc((co.users || []).join(', ')) + '] 部门 [' + esc((co.departments || []).join(', ')) + '] · 上传者：' + esc(inst.uploaded_by || '-') + '</div>'
    + '<div class="flex gap-2 items-center">'
    + '<input id="contentOpenUsers" class="flex-1 bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs" placeholder="开放给用户名，逗号分隔" />'
    + '<button class="btn text-xs" onclick="saveContentOpen(false)">开放</button>'
    + '<button class="btn secondary text-xs" onclick="saveContentOpen(true)">收回</button>'
    + '</div></div>';
}

async function saveContentOpen(revoke) {
  const inst = state.selectedInstance;
  if (!inst) return;
  const users = ($('contentOpenUsers').value || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);
  if (!users.length) { toast('请输入至少一个用户名', 'warn'); return; }
  try {
    const path = revoke ? 'content-revoke' : 'content-open';
    await api('/api/ingest/instances/' + inst.id + '/' + path, { method: 'POST', body: JSON.stringify({ users }) });
    toast(revoke ? '已收回内容开放' : '已开放内容给指定用户', 'ok');
    // 重新拉取该实例并刷新弹层
    const j = await api('/api/ingest/instances/' + inst.id);
    const fresh = j.data;
    const idx = (state.instances || []).findIndex(x => x.id === inst.id);
    if (idx >= 0) state.instances[idx] = fresh;
    renderInstanceDetail(fresh);
    renderInstanceList(); renderAllInstanceList(); // 表格"开放"列同步
  } catch (e) {
    const d = e.details || {};
    const extra = (d.out_of_cap_users?.length || d.invalid_users?.length)
      ? '（无效/超范围: ' + [].concat(d.invalid_users || [], d.out_of_cap_users || []).join(', ') + '）' : '';
    toast('操作失败: ' + e.message + extra, 'err', 6000);
  }
}

// ---- V2-08 细粒度血缘（M3-B）：统一血缘面板 ----
// 数据源与 API GET /api/lineage/instances/{id}、MCP lineage_get 同一装配（三通道一致）：
// 来源系统 / 源字段（经字典术语）/ 导入批次 / fetched_at / 转换规则（公式能力版本）/ 上游实例
function renderLineagePanel(inst) {
  return '<div><label>数据血缘 / 来源（V2-08 细粒度血缘）</label>'
    + '<div id="lineagePanel" class="text-xs text-slate-400">血缘加载中…</div></div>';
}

async function loadInstanceLineage(inst) {
  const panel = $('lineagePanel');
  if (!panel) return;
  const id = inst.id || inst.node_id;
  try {
    const j = await api('/api/lineage/instances/' + encodeURIComponent(id));
    panel.innerHTML = renderLineageData(j.data, inst);
  } catch (e) {
    // 血缘 API 不可用（如旧版本后端）回退本地 _source 静态展示，来源信息不静默丢失
    panel.innerHTML = renderSourceLineageFallback(inst);
  }
}

// ---- V2-21 / M3-C 数据健康度（四维 + 钻取 + 趋势；数据源同 MCP quality_health）----
let _qualitySnap = null;

function renderQualityOntologySelect() {
  const sel = $('qualityOntology');
  if (!sel) return;
  const active = (state.ontologies || []).filter(o => (o.status || 'active') === 'active');
  const prev = sel.value;
  sel.innerHTML = active.map(o => '<option value="' + o.id + '">' + esc(o.name) + '</option>').join('');
  if (prev && active.find(o => o.id === prev)) sel.value = prev;
}

function _qRate(v) {
  if (v === null || v === undefined) return '-';
  return (Math.round(v * 10000) / 100) + '%';
}

function _qCard(title, lines, tone) {
  const border = tone === 'bad' ? 'border-rose-500/40' : (tone === 'warn' ? 'border-amber-500/40' : 'border-slate-700/50');
  return '<div class="card p-3 border ' + border + '">'
    + '<div class="text-xs text-slate-400 mb-1">' + title + '</div>'
    + '<div class="text-sm text-slate-200 space-y-0.5">' + lines.join('') + '</div></div>';
}

function _qLine(k, v) { return '<div class="flex justify-between gap-2"><span class="text-slate-500">' + k + '</span><span class="font-mono">' + v + '</span></div>'; }

async function loadQuality() {
  const sel = $('qualityOntology');
  if (!sel || !sel.value) return;
  const box = $('qualitySummary');
  box.innerHTML = '<div class="text-xs text-slate-500 col-span-12">评估中…（源连接型实例会按治理身份采样读源）</div>';
  try {
    const j = await api('/api/quality/ontologies/' + encodeURIComponent(sel.value) + '/health');
    _qualitySnap = j.data;
    renderQualityHealth(j.data);
  } catch (e) {
    _qualitySnap = null;
    box.innerHTML = '<div class="text-xs text-rose-400 col-span-12">评估失败: ' + esc(e.message) + '</div>';
  }
}

function renderQualityHealth(d) {
  const s = d.summary || {};
  const scale = d.scale || {};
  const comp = s.completeness || {};
  const uniq = s.uniqueness || {};
  const conf = s.conformity || {};
  const time = s.timeliness || {};
  const staleRatio = time.stale_ratio;
  const cards = [];
  cards.push(_qCard('完整性', [
    _qLine('键填充率', _qRate(comp.key_fill_rate)),
    _qLine('必填填充率', _qRate(comp.required_fill_rate)),
    _qLine('关系解析率', _qRate(comp.relation_resolve_rate)),
    _qLine('规模', (scale.instance_count ?? 0) + ' 实例'),
  ], (comp.required_fill_rate !== null && comp.required_fill_rate < 1) ? 'warn' : 'ok'));
  cards.push(_qCard('唯一性', [
    _qLine('重复率', _qRate(uniq.dup_rate)),
    _qLine('缺键率', _qRate(uniq.missing_key_rate)),
    _qLine('通道', 'local_snapshot'),
  ], (uniq.dup_rate > 0) ? 'bad' : 'ok'));
  cards.push(_qCard('合规性', [
    _qLine('SHACL 违规率', conf.shacl_violation_rate === null ? '不可用' : _qRate(conf.shacl_violation_rate)),
    _qLine('违规数', conf.shacl_violation_count ?? '-'),
    _qLine('枚举命中率', _qRate(conf.enum_hit_rate)),
  ], (conf.shacl_violation_rate > 0) ? 'bad' : 'ok'));
  cards.push(_qCard('新鲜度', [
    _qLine('陈旧占比', staleRatio === null ? '-' : _qRate(staleRatio)),
    _qLine('陈旧实例', time.stale_instance_count ?? 0),
    _qLine('连接数', (time.connections || []).length),
  ], (staleRatio !== null && staleRatio > 0) ? 'warn' : 'ok'));
  $('qualitySummary').innerHTML = cards.join('');
  renderQualityObjects(d);
  renderQualityTimeliness(d);
  $('qualityDrill').innerHTML = '<span class="text-slate-500">点击对象行钻取属性级</span>';
  const cal = d.caliber || {};
  const note = $('qualityCaliberNote');
  if (note) note.innerHTML = '<div class="text-[11px] text-slate-500 mt-1">口径：constraint=' + esc(cal.constraint_hash || '-')
    + ' · dictionary=' + esc(cal.dictionary_hash || '-') + ' · ' + esc(cal.module_version || '-')
    + (d.is_snapshot === false ? ' · <span class="text-amber-400">即时计算（未记快照）</span>' : '') + '</div>';
}

function renderQualityObjects(d) {
  const objs = d.objects || {};
  const rows = Object.values(objs).map(m => {
    const u = m.uniqueness || {}, c = m.completeness || {}, f = m.conformity || {};
    return '<tr class="border-b border-slate-800 cursor-pointer hover:bg-slate-800/40" onclick="qualityDrill(\'' + esc(m.object_type) + '\')">'
      + '<td class="p-1 font-mono">' + esc(m.object_type) + '</td>'
      + '<td class="p-1">' + m.total + '</td>'
      + '<td class="p-1 ' + ((u.dup_rate || 0) > 0 ? 'text-rose-400' : 'text-slate-400') + '">' + _qRate(u.dup_rate) + '</td>'
      + '<td class="p-1">' + _qRate(c.key_fill_rate) + '</td>'
      + '<td class="p-1">' + _qRate(c.required_fill_rate) + '</td>'
      + '<td class="p-1">' + _qRate(c.relation_resolve_rate) + '</td>'
      + '<td class="p-1 ' + ((f.shacl_violation_rate || 0) > 0 ? 'text-rose-400' : 'text-slate-400') + '">'
      + (f.shacl_violation_rate === null ? '-' : _qRate(f.shacl_violation_rate)) + '</td>'
      + '<td class="p-1">' + _qRate(f.enum_hit_rate) + '</td>'
      + '<td class="p-1 text-[11px] text-slate-500">' + esc(m.value_channel || '-') + (m.coverage < 1 ? ' · 覆盖' + _qRate(m.coverage) : '') + '</td>'
      + '</tr>';
  }).join('');
  $('qualityObjects').innerHTML = '<table class="w-full text-xs">'
    + '<thead><tr class="text-slate-500 text-left">'
    + '<th class="p-1">对象</th><th class="p-1">规模</th><th class="p-1">重复率</th><th class="p-1">键填充</th><th class="p-1">必填填充</th><th class="p-1">关系解析</th><th class="p-1">SHACL违规</th><th class="p-1">枚举命中</th><th class="p-1">值通道</th>'
    + '</tr></thead><tbody>' + (rows || '<tr><td class="p-2 text-slate-500" colspan="9">无对象</td></tr>') + '</tbody></table>';
}

function qualityDrill(otype) {
  if (!_qualitySnap) return;
  const m = (_qualitySnap.objects || {})[otype];
  if (!m) return;
  const c = m.completeness || {}, f = m.conformity || {};
  let html = '<div class="text-xs text-slate-400 space-y-2">';
  html += '<div class="font-mono text-slate-300">' + esc(otype) + '（' + m.total + ' 实例，覆盖 ' + _qRate(m.coverage) + '）</div>';
  html += '<div><div class="text-slate-500 mb-1">必填属性填充率</div>';
  const req = c.required_detail || {};
  html += Object.keys(req).length ? Object.entries(req).map(([aid, d2]) =>
    _qLine(esc(d2.name || aid), _qRate(d2.fill_rate) + '（' + d2.filled + '/' + d2.total + '）')).join('')
    : '<div class="text-slate-600">无必填属性</div>';
  html += '</div>';
  html += '<div><div class="text-slate-500 mb-1">关系指向解析率</div>';
  const rel = c.relation_detail || {};
  html += Object.keys(rel).length ? Object.entries(rel).map(([rid, d2]) =>
    _qLine(esc(d2.name || rid) + ' → ' + esc(d2.target_object || '?'), d2.total ? _qRate(d2.resolve_rate) + '（' + d2.resolved + '/' + d2.total + '）' : '无值')).join('')
    : '<div class="text-slate-600">无关系</div>';
  html += '</div>';
  html += '<div><div class="text-slate-500 mb-1">SHACL 违规（按属性）</div>';
  const byAttr = f.shacl_by_attribute || {};
  html += f.shacl_available === false ? '<div class="text-amber-400">SHACL 引擎不可用（pyshacl 未安装），违规率未计算</div>'
    : (Object.keys(byAttr).length ? Object.entries(byAttr).map(([aid, d2]) =>
      _qLine(esc(aid), d2.count + ' 次')).join('') + '<div class="text-slate-600 mt-1">违规明细见审计/入库门禁（此处仅计数）</div>'
      : '<div class="text-emerald-400">无违规</div>');
  html += '</div>';
  html += '<div><div class="text-slate-500 mb-1">枚举值域命中</div>';
  const en = f.enum_detail || {};
  html += Object.keys(en).length ? Object.entries(en).map(([aid, d2]) =>
    _qLine(esc(d2.name || aid), _qRate(d2.hit_rate) + '（' + d2.hit + '/' + d2.total + (d2.out_of_enum && d2.out_of_enum.length ? '，出域: ' + esc(d2.out_of_enum.join(', ')) : '') + '）')).join('')
    : '<div class="text-slate-600">无枚举约束属性</div>';
  html += '</div>';
  if (m.sample && m.sample.errors && m.sample.errors.length) {
    html += '<div class="text-amber-400">采样错误（源端不可读部分按 source_required 明示，不臆测）：<br>'
      + m.sample.errors.map(esc).join('<br>') + '</div>';
  }
  html += '</div>';
  $('qualityDrill').innerHTML = html;
}

function renderQualityTimeliness(d) {
  const time = (d.summary || {}).timeliness || {};
  const conns = time.connections || [];
  if (!conns.length) {
    $('qualityTimeliness').innerHTML = '<div class="text-xs text-slate-600">无带来源取数时间的实例</div>';
    return;
  }
  const rows = conns.map(c =>
    '<div class="flex justify-between text-xs py-1 border-b border-slate-800">'
    + '<span class="text-slate-400">' + esc(c.connection_id) + (c.stale ? ' <span class="text-rose-400">陈旧</span>' : '') + '（' + c.instance_count + ' 实例）</span>'
    + '<span class="font-mono">' + (c.age_days === null ? '-' : c.age_days + ' 天') + ' / 阈值' + c.stale_threshold_days + '天</span></div>'
  ).join('');
  $('qualityTimeliness').innerHTML = rows;
}

async function qualityEvaluate() {
  const sel = $('qualityOntology');
  if (!sel || !sel.value) return;
  try {
    const j = await api('/api/quality/ontologies/' + encodeURIComponent(sel.value) + '/evaluate', { method: 'POST', body: JSON.stringify({}) });
    toast('已评估并记录快照（规模 ' + j.data.scale.instance_count + '）', 'ok');
    loadQuality();
    loadQualityTrend();
  } catch (e) { toast('评估失败: ' + e.message, 'err'); }
}

async function loadQualityTrend() {
  const sel = $('qualityOntology');
  const box = $('qualityTrend');
  if (!sel || !sel.value) { box.innerHTML = ''; return; }
  try {
    const j = await api('/api/quality/ontologies/' + encodeURIComponent(sel.value) + '/snapshots?limit=30');
    const items = (j.data.items || []).slice().reverse(); // 新→旧展示
    if (!items.length) {
      box.innerHTML = '<div class="text-xs text-slate-500">' + esc(j.data.baseline_hint || '尚无快照') + '</div>';
      return;
    }
    const rows = items.map(s => {
      const sum = s.summary || {}, cal = s.caliber || {};
      const badges = [];
      if (s.is_baseline) badges.push('<span class="text-sky-400">基线</span>');
      if (s.caliber_changed) badges.push('<span class="text-amber-400">口径变化</span>');
      if (s.scale_changed) badges.push('<span class="text-violet-400">规模变化</span>');
      if (s.caliber_changed) badges.push('<span class="text-slate-600">（约束/字典口径已变，不可与上一版直接比质量）</span>');
      return '<tr class="border-b border-slate-800">'
        + '<td class="p-1 font-mono text-slate-500">' + esc((s.computed_at || '').replace('T', ' ').slice(0, 19)) + '</td>'
        + '<td class="p-1">' + (s.scale || {}).instance_count + '</td>'
        + '<td class="p-1">' + _qRate((sum.completeness || {}).required_fill_rate) + '</td>'
        + '<td class="p-1">' + _qRate((sum.uniqueness || {}).dup_rate) + '</td>'
        + '<td class="p-1">' + ((sum.conformity || {}).shacl_violation_rate === null ? '-' : _qRate((sum.conformity || {}).shacl_violation_rate)) + '</td>'
        + '<td class="p-1">' + (((sum.timeliness || {}).stale_ratio === null) ? '-' : _qRate((sum.timeliness || {}).stale_ratio)) + '</td>'
        + '<td class="p-1 font-mono text-[10px] text-slate-600">' + esc((cal.constraint_hash || '').slice(0, 8)) + '/' + esc((cal.dictionary_hash || '').slice(0, 8)) + '</td>'
        + '<td class="p-1 text-[11px]">' + badges.join(' ') + '</td>'
        + '</tr>';
    }).join('');
    box.innerHTML = '<table class="w-full text-xs"><thead><tr class="text-slate-500 text-left">'
      + '<th class="p-1">时间</th><th class="p-1">规模</th><th class="p-1">必填填充</th><th class="p-1">重复率</th><th class="p-1">SHACL违规</th><th class="p-1">陈旧占比</th><th class="p-1">口径</th><th class="p-1">标注</th>'
      + '</tr></thead><tbody>' + rows + '</tbody></table>';
  } catch (e) {
    box.innerHTML = '<div class="text-xs text-rose-400">趋势加载失败: ' + esc(e.message) + '</div>';
  }
}

function renderLineagePanelData(d) {
  const t = (v) => (v === undefined || v === null || v === '') ? '-' : esc(String(v));
  let html = '';
  const s = d.source || {};
  const sys = s.system || {};
  const batch = s.batch;

  // 六要素概览
  html += '<table class="w-full text-xs border-collapse mb-2">';
  html += '<tr><td class="border border-slate-700 p-1 text-slate-400">来源系统</td><td class="border border-slate-700 p-1 text-slate-200">'
    + (sys.display_name ? esc(sys.display_name) + ' <span class="text-slate-500">(' + esc(sys.connection_id || '') + ')</span>' : esc(sys.kind || '-')) + '</td></tr>';
  html += '<tr><td class="border border-slate-700 p-1 text-slate-400">抽取时间</td><td class="border border-slate-700 p-1 text-slate-200">' + t(s.fetched_at) + '</td></tr>';
  html += '<tr><td class="border border-slate-700 p-1 text-slate-400">导入批次</td><td class="border border-slate-700 p-1 text-slate-200">'
    + (batch
      ? esc((batch.candidate_id || '').slice(0, 16)) + ' · ' + esc(batch.source_type || '') + ' · ' + t(batch.created_at)
        + (batch.created_by ? ' · ' + esc(batch.created_by) : '') + ' · 状态 ' + esc(batch.status || '') + ' · ' + (batch.record_count || 0) + ' 条'
      : '无候选记录（手工/历史实例）') + '</td></tr>';
  html += '<tr><td class="border border-slate-700 p-1 text-slate-400">原始引用</td><td class="border border-slate-700 p-1 text-slate-200">' + t(s.raw_ref) + '</td></tr>';
  html += '<tr><td class="border border-slate-700 p-1 text-slate-400">入库时间</td><td class="border border-slate-700 p-1 text-slate-200">' + t(d.instance && d.instance.imported_at) + '</td></tr>';
  html += '</table>';

  // 字段级血缘
  const fields = d.fields || [];
  if (fields.length) {
    html += '<div class="text-xs text-slate-300 mb-1">字段级血缘（源字段映射'
      + (d.field_map_source ? ' · 映射来源: ' + esc(d.field_map_source) : '') + '）</div>';
    html += '<table class="w-full text-xs border-collapse mb-2"><tr class="text-slate-500">'
      + '<td class="border border-slate-700 p-1">属性</td><td class="border border-slate-700 p-1">源字段</td>'
      + '<td class="border border-slate-700 p-1">来源</td><td class="border border-slate-700 p-1">字典术语（解析路径）</td></tr>';
    for (const f of fields) {
      const cap = f.capability || {};
      const via = f.via === 'capability'
        ? '<span class="text-amber-300">公式</span> ' + esc(cap.capability_name || cap.capability_id || '') + ' v' + esc(cap.capability_version || '')
        : '直接';
      const term = f.term
        ? esc(f.term.canonical || f.term.term_id || '') + (f.term.bound && f.term.system_field ? ' → 系统字段 ' + esc(f.term.system_field) : '')
        : '-';
      html += '<tr><td class="border border-slate-700 p-1 text-slate-200">' + esc(f.name || f.attribute) + '</td>'
        + '<td class="border border-slate-700 p-1 text-slate-200">' + t((f.source_field || []).join(', ')) + '</td>'
        + '<td class="border border-slate-700 p-1">' + via + '</td>'
        + '<td class="border border-slate-700 p-1 text-slate-300">' + term + '</td></tr>';
    }
    html += '</table>';
  }

  // 转换规则（M1-B 四要素溯源）
  const tr = d.transformation;
  if (tr) {
    const inputs = tr.inputs || {};
    const used = (inputs.used_inputs || []).map(i =>
      esc(String(i.attr)) + '=' + (i.value === null || i.value === undefined ? '∅' : esc(String(i.value)))
    ).join(', ');
    const gaps = (inputs.data_gaps || []).length ? ' · 数据缺口: ' + esc(inputs.data_gaps.join(', ')) : '';
    html += '<div class="text-xs text-slate-300 mb-1">转换规则（公式能力 · M1-B 四要素溯源）</div>';
    html += '<div class="text-xs border border-slate-700 rounded p-2 mb-2 bg-slate-800/40">'
      + '<div class="text-slate-200">能力: ' + esc(tr.capability_name || tr.capability_id || '') + ' · 版本 v' + esc(tr.capability_version || '')
      + ' · 状态: ' + esc(tr.execution_status || '') + (tr.stale ? ' · <span class="text-amber-400">stale（基线已变更未重算）</span>' : '') + '</div>'
      + '<div class="text-slate-400 mt-1">表达式: ' + esc(tr.expression || '-') + '</div>'
      + '<div class="text-slate-400 mt-1">输入原始值: ' + (used || '-') + gaps + '</div>'
      + '<div class="text-slate-400 mt-1">执行时间: ' + t(tr.executed_at) + ' · 通道: ' + esc(tr.execution_channel || '-')
      + (inputs.inputs_persisted === false ? ' · 输入未持久化（联邦读/输入覆盖）' : '') + '</div>'
      + '</div>';
  }

  // 上游实例（点击向上追溯）
  const ups = d.upstream || [];
  html += '<div class="text-xs text-slate-300 mb-1">上游实例（公式 lookup 命中，点击向上追溯）</div>';
  if (!ups.length) {
    html += '<div class="text-xs text-slate-500">无上游实例</div>';
  } else {
    html += '<div class="border-l-2 border-slate-600 ml-2 pl-3 space-y-2">';
    html += '<div class="text-xs text-slate-400">└─ 本实例: ' + esc((d.instance && d.instance.name) || d.instance_id)
      + ' <span class="badge">' + esc(d.object_type || '') + '</span></div>';
    for (const u of ups) {
      html += '<div class="text-xs border border-slate-700 rounded p-2 bg-slate-800/40 cursor-pointer hover:border-amber-500/60" onclick="openInstanceById(\'' + esc(u.instance_id) + '\')">'
        + '<div class="text-slate-200">↑ ' + esc(u.name || u.instance_id) + ' <span class="badge">' + esc(u.object_type || '') + '</span></div>'
        + '<div class="text-slate-400 mt-1">提供属性 ' + esc(u.attribute || '-')
        + (u.dims ? ' · 维度 ' + esc(JSON.stringify(u.dims)) : '')
        + ' · 原始值 ' + (u.value === null ? '∅' : esc(String(u.value)))
        + (u.matched_count ? ' · 命中 ' + u.matched_count + ' 条' : '') + '</div>'
        + '</div>';
    }
    html += '</div>';
  }
  return html;
}

// 上游实例点击向上追溯：按实例 ID 拉取最新记录并打开详情弹层
async function openInstanceById(id) {
  try {
    const j = await api('/api/ingest/instances/' + encodeURIComponent(id));
    selectInstance(j.data);
  } catch (e) {
    toast('打开上游实例失败: ' + e.message, 'err');
  }
}

// 回退展示：血缘 API 不可用时用本地 _source 静态信息（保持来源不静默丢失）
function renderSourceLineageFallback(inst) {
  const src = (inst.instance || inst.props || inst)._source || inst._source || {};
  let html = '<table class="w-full text-xs border-collapse">';
  html += '<tr><td class="border border-slate-700 p-1 text-slate-400">来源类型</td><td class="border border-slate-700 p-1 text-slate-200">' + esc(src.kind || '-') + '</td></tr>';
  html += '<tr><td class="border border-slate-700 p-1 text-slate-400">来源标识</td><td class="border border-slate-700 p-1 text-slate-200">' + esc(src.connection_id || '-') + '</td></tr>';
  html += '<tr><td class="border border-slate-700 p-1 text-slate-400">抽取时间</td><td class="border border-slate-700 p-1 text-slate-200">' + esc(src.fetched_at || '-') + '</td></tr>';
  html += '<tr><td class="border border-slate-700 p-1 text-slate-400">原始引用</td><td class="border border-slate-700 p-1 text-slate-200">' + esc(src.raw_ref || '-') + '</td></tr>';
  html += '<tr><td class="border border-slate-700 p-1 text-slate-400">候选 ID</td><td class="border border-slate-700 p-1 text-slate-200">' + esc(inst.candidate_id || '-') + '</td></tr>';
  html += '<tr><td class="border border-slate-700 p-1 text-slate-400">入库时间</td><td class="border border-slate-700 p-1 text-slate-200">' + esc(inst.imported_at || '-') + '</td></tr>';
  html += '<tr><td class="border border-slate-700 p-1 text-slate-400">更新时间</td><td class="border border-slate-700 p-1 text-slate-200">' + esc(inst.updated_at || '-') + '</td></tr>';
  html += '</table></div>';
  return html;
}

async function saveInstanceEdit() {
  const inst = state.selectedInstance;
  if (!inst) return;
  // V2-02：联邦实例内容值实时回源，本地不可写（后端亦以 422 CONTENT_NOT_LOCAL 拒绝）
  if (inst.content_mode === 'federated' || inst.content_resolution) {
    toast('联邦实例内容值实时回源，不支持本地编辑（请到源端系统修改）', 'err');
    return;
  }
  const inputs = document.querySelectorAll('#instanceEditTable input[data-attr]');
  const current = { ...(inst.instance || inst.props || inst) };
  const patch = {};
  inputs.forEach(input => {
    const attrId = input.dataset.attr;
    const val = input.value.trim();
    const oldVal = current[attrId];
    const old = (oldVal === undefined || oldVal === null) ? '' : String(oldVal);
    if (val !== old) patch[attrId] = val === '' ? null : val;
  });
  if (!Object.keys(patch).length) { toast('无字段变更', 'ok'); return; }
  try {
    const j = await api('/api/ingest/instances/' + (inst.id || inst.node_id), {
      method: 'PATCH',
      body: JSON.stringify({ patch, reason: '前端字段级编辑' })
    });
    state.selectedInstance = j.data;
    renderInstanceDetail(j.data);
    loadInstances();
    toast('实例已更新', 'ok');
  } catch (e) { toast('保存失败: ' + e.message, 'err'); }
}

async function deleteInstance() {
  const inst = state.selectedInstance;
  if (!inst) return;
  if (!confirm('确定删除该实例？')) return;
  try {
    await api('/api/ingest/instances/' + (inst.id || inst.node_id), { method: 'DELETE' });
    closeInstanceDetail();
    loadInstances();
    toast('实例已删除', 'ok');
  } catch (e) { toast('删除失败: ' + e.message, 'err'); }
}

function _displayValue(v) {
  if (v === undefined || v === null) return '-';
  if (typeof v === 'object') return JSON.stringify(v).slice(0, 200);
  return String(v).slice(0, 200);
}

function renderLineage(inst, objDef, ontology) {
  const data = inst.instance || inst.props || inst;
  const rels = objDef.relations || [];
  if (!rels.length && !state.instances.length) return '';

  let html = '<div><label>血缘 / 关系</label>';
  let rows = '';

  // 出向关系
  for (const r of rels) {
    const raw = data[r.id];
    if (raw === undefined || raw === null || raw === '') continue;
    const targets = Array.isArray(raw) ? raw : [raw];
    for (const targetId of targets) {
      const target = state.instances.find(it => it.id === targetId);
      const targetLabel = target ? _instanceLabel(target) : '未知实例';
      const targetType = target ? (target.object_type || '') : r.target_object || '';
      rows += '<tr><td class="border border-slate-700 p-1 text-emerald-400">出向</td><td class="border border-slate-700 p-1 text-slate-400">' + esc(r.name || r.id) + '</td><td class="border border-slate-700 p-1 text-slate-300">' + esc(targetType) + '</td><td class="border border-slate-700 p-1 text-slate-300">' + esc(targetLabel) + ' <span class="text-slate-500">' + esc(String(targetId).slice(0, 12)) + '</span></td></tr>';
    }
  }

  // 入向关系
  for (const other of state.instances) {
    if (other.id === inst.id) continue;
    const otherData = other.instance || other.props || other;
    const otherObj = (ontology.objects || []).find(o => o.id === other.object_type) || {};
    for (const r of (otherObj.relations || [])) {
      if (r.target_object !== inst.object_type) continue;
      const raw = otherData[r.id];
      if (raw === undefined || raw === null || raw === '') continue;
      const targets = Array.isArray(raw) ? raw : [raw];
      if (targets.some(t => t === inst.id)) {
        rows += '<tr><td class="border border-slate-700 p-1 text-amber-400">入向</td><td class="border border-slate-700 p-1 text-slate-400">' + esc(r.name || r.id) + '</td><td class="border border-slate-700 p-1 text-slate-300">' + esc(other.object_type || '') + '</td><td class="border border-slate-700 p-1 text-slate-300">' + esc(_instanceLabel(other)) + ' <span class="text-slate-500">' + esc(String(other.id).slice(0, 12)) + '</span></td></tr>';
      }
    }
  }

  if (!rows) {
    html += '<div class="text-xs text-slate-500">暂无关系数据</div></div>';
    return html;
  }
  html += '<table class="w-full text-xs border-collapse"><thead><tr><th class="border border-slate-700 p-1 text-left">方向</th><th class="border border-slate-700 p-1 text-left">关系</th><th class="border border-slate-700 p-1 text-left">来源/目标类型</th><th class="border border-slate-700 p-1 text-left">来源/目标实例</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  return html;
}

function closeInstanceDetail() {
  state.selectedInstance = null;
  const m = $('instanceModal');
  if (m) m.classList.add('hidden');
  renderIngestTarget();
  renderInstanceList();
  renderAllInstanceList();
}

function showModal(title, content, opts) {
  let modal = $('ingestModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'ingestModal';
    modal.className = 'fixed inset-0 z-50 flex items-center justify-center bg-black/60';
    modal.innerHTML = '<div class="bg-slate-900 border border-slate-700 rounded-xl p-5 w-[720px] max-w-[95vw] max-h-[90vh] overflow-auto shadow-2xl"><h3 id="ingestModalTitle" class="font-medium mb-3"></h3><div id="ingestModalBody"></div></div>';
    document.body.appendChild(modal);
    modal.addEventListener('click', e => { if (e.target === modal) closeModal(); });
  }
  $('ingestModalTitle').textContent = title;
  $('ingestModalBody').innerHTML = content;
  if (opts && opts.readOnly) {
    document.querySelectorAll('#ingestModalBody input, #ingestModalBody textarea, #ingestModalBody select').forEach(i => { i.disabled = true; });
  }
  modal.classList.remove('hidden');
}

function closeModal() {
  const modal = $('ingestModal');
  if (modal) modal.classList.add('hidden');
}

// ---- MCP ----
const MCP_PAGE_SIZE = 10;
let mcpList = { page: 1, total: 0, items: [], meta: {} };

// ---- MCP 页：一键复制与接入配置 ----
// 通用复制：优先 Clipboard API（127.0.0.1/localhost 属安全上下文可用），
// 加 1.5s 超时竞速（个别环境下写入会挂起），失败回退 execCommand（用户手势下可用）
async function copyText(text, label) {
  label = label || '内容';
  let ok = false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await Promise.race([
        navigator.clipboard.writeText(text),
        new Promise((_, rej) => setTimeout(() => rej(new Error('clipboard timeout')), 1500)),
      ]);
      ok = true;
    } catch (e) { /* 回退 execCommand */ }
  }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch (e2) { ok = false; }
  }
  toast(ok ? label + '已复制' : '复制失败，请手动选择复制', ok ? 'ok' : 'err');
}

// 复制小图标：悬停提示「点击复制X」，点击复制并 toast
// 注意：参数注入 onclick 属性（双引号定界），JSON.stringify 的引号必须转成 &quot;
function copyIcon(text, label) {
  const q = s => JSON.stringify(s).replace(/"/g, '&quot;');
  return '<span class="ml-1 cursor-pointer text-slate-500 hover:text-sky-400" title="点击复制' + label + '" ' +
    'onclick="event.stopPropagation();copyText(' + q(text) + ', ' + q(label) + ')">⧉</span>';
}

// MCP 对外连接基址：后端固定 uvicorn --host 0.0.0.0 --port 8000。
// 注意不能取 location.host：前端可能跑在 8123 等静态端口，那不是后端。
function mcpBaseUrl() {
  if (location.protocol.startsWith('http') && location.port === '8000') return location.origin;
  return 'http://127.0.0.1:8000';
}

// 当前项目行（项目 ID + 一键复制）
function renderMcpProjectLine() {
  const el = $('mcpProjectLine');
  if (!el) return;
  const p = state.currentProject || {};
  el.innerHTML = p.id
    ? '当前项目 <b class="text-slate-200">' + esc(p.name || p.id) + '</b> · 项目 ID <code class="text-slate-300">' + esc(p.id) + '</code>' + copyIcon(p.id, '项目ID')
    : '';
}

// 完整 MCP Server 配置（当前项目），一键复制到 AI 平台
// 默认 Streamable HTTP，type 值按客户端取：默认 "streamableHttp"（WorkBuddy/Cherry Studio/Cline，
// 与 docs/MCP接入配置-方案C静态Token.md §2.1 一致）；Claude Desktop/Cursor 把 type 改成 "http"；
// 只支持旧版 SSE 的客户端改成 "sse"，URL 不变。headers 带接入 token（静态 Bearer，无 OAuth）。
function renderMcpServerConfig() {
  const pre = $('mcpServerConfig');
  if (!pre) return;
  const project = state.currentProject || {};
  const projectId = project.id || '<project_id>';
  const url = mcpBaseUrl() + '/mcp/' + projectId;
  const serverName = (project.name || 'ontology').replace(/[^A-Za-z0-9_\u4e00-\u9fa5-]/g, '').slice(0, 24) || 'ontology';
  // token 来源优先级（V3.0：主凭证=用户级 mcp_ut_，项目 token 为 legacy 过渡通道）：
  // ① 设置页刚签发的用户级 token 明文（state.mcpUserTokenPlain，仅内存）
  // ② 本页刚生成/轮换的项目 token 明文（mcpToken.plain）
  // ③ 都没有 → 占位符（GET 查询只有脱敏值，嵌入掩码复制出去无法使用）
  const userPlain = state.mcpUserTokenPlain || null;
  const projPlain = (mcpToken && mcpToken.plain && mcpToken.token) ? mcpToken.token : null;
  const hasPlain = !!(userPlain || projPlain);
  const token = userPlain || projPlain || '<生成接入token后自动填入：完整值仅在生成/签发时显示一次>';
  const cfg = { type: 'streamableHttp', url, headers: { Authorization: 'Bearer ' + token } };
  const text = JSON.stringify({ mcpServers: { [serverName]: cfg } }, null, 2);
  pre.textContent = text;
  const btn = $('mcpCopyConfigBtn');
  if (btn) btn.onclick = () => copyText(text, 'MCP Server 配置');
  const hint = $('mcpConfigHint');
  if (hint) {
    const meta = (mcpList && mcpList.meta) || {};
    if (!meta.server_published) {
      hint.textContent = '当前项目尚未发布本体，端点 ' + url + ' 暂不可用（连接返回 404 NOT_PUBLISHED）——先在上方清单发布任一本体即可生效，本配置无需改动。';
    } else if (userPlain) {
      hint.textContent = '端点在线（已发布 ' + (meta.published_count || 0) + ' 个本体），配置已嵌入你的用户级 token（mcp_ut_，V3.0 主通道）——请尽快复制，页面刷新后需到「设置 → MCP Token」重新签发。';
    } else if (projPlain) {
      hint.textContent = '端点在线（已发布 ' + (meta.published_count || 0) + ' 个本体），配置已嵌入本项目共享 token（legacy 过渡通道，2027-01-25 迁移截止）——更推荐到「设置 → MCP Token」签发用户级 token（mcp_ut_，长期有效）。';
    } else if (mcpToken && mcpToken.configured) {
      hint.textContent = '端点在线（已发布 ' + (meta.published_count || 0) + ' 个本体），但当前页面只持有脱敏 token——点上方「生成 / 轮换 Token」取得完整值（仅显示一次），或到「设置 → MCP Token」签发用户级 token；下方配置会自动带上明文。';
    } else {
      hint.textContent = '端点已在线（已发布 ' + (meta.published_count || 0) + ' 个本体），但接入 token 未生成——点上方生成，或到「设置 → MCP Token」签发用户级 token，本配置会自动带上。';
    }
  }
}

// ---- MCP 接入 token（P0-2：外部客户端连接鉴权） ----
// 安全设计（P0-1/P0-2）：完整 token 仅 POST 生成/轮换的响应里返回一次；GET 查询只给
// 脱敏值（前 8 位 + 掩码）。plain=true 表示当前内存里持有刚签发的明文（页面刷新即失，
// 届时只能轮换取新）——只有明文态才允许复制/嵌入配置片段，脱敏值复制出去无法使用。
let mcpToken = { configured: false, token: null, created_at: null, plain: false };

async function loadMcpToken() {
  try {
    const j = await api('/api/mcp/server/token');
    mcpToken = j.data || { configured: false, token: null, created_at: null };
    mcpToken.plain = false; // GET 只回脱敏值
    renderMcpTokenLine();
    renderMcpServerConfig();
  } catch (e) { /* 静默：token 区保持原样 */ }
}

function renderMcpTokenLine() {
  const el = $('mcpTokenLine');
  if (!el) return;
  const p = state.currentProject || {};
  if (!p.id) { el.innerHTML = ''; return; }
  if (!mcpToken.configured) {
    el.innerHTML = '接入 token：<span class="text-amber-400">未生成</span>（未配置 token 时外部客户端连接端点一律 401）' +
      '<button type="button" class="btn secondary text-xs ml-2" onclick="mcpGenToken()">生成 / 轮换 Token</button>';
    return;
  }
  const rotateBtn = '<button type="button" class="btn secondary text-xs ml-2" onclick="mcpGenToken()">生成 / 轮换 Token</button>' +
    '<button type="button" class="btn secondary text-xs" onclick="mcpRevokeToken()">吊销</button>';
  if (mcpToken.plain && mcpToken.token) {
    el.innerHTML = '接入 token（生成于 ' + esc(mcpToken.created_at || '-') + '，<span class="text-amber-400 font-semibold">完整值仅此一次显示，请立即复制</span>）' +
      '<code class="mx-1 text-amber-300 break-all font-semibold">' + esc(mcpToken.token) + '</code>' + copyIcon(mcpToken.token, 'MCP 接入 token（完整值）') +
      rotateBtn;
  } else {
    el.innerHTML = '接入 token（生成于 ' + esc(mcpToken.created_at || '-') + '）' +
      '<code class="mx-1 text-slate-300 break-all">' + esc(mcpToken.token || '') + '</code>' +
      '<span class="text-slate-500">（已脱敏；完整值仅在生成/轮换时显示一次，遗失请轮换——复制此掩码无法用于接入）</span>' +
      rotateBtn +
      '<span class="ml-1 text-slate-500">轮换/吊销后旧 token 立即失效，已接入的 AI 平台需同步更新</span>';
  }
}

async function mcpGenToken() {
  try {
    const j = await api('/api/mcp/server/token', { method: 'POST', body: '{}' });
    const d = j.data || {};
    // 接住本次响应中的完整明文（P0-2：仅此一次）——供展示/复制/嵌入配置片段；
    // 不再回读 GET（那只会拿回脱敏值把明文冲掉）
    mcpToken = { configured: true, token: d.token || null, created_at: d.created_at || null, plain: !!d.token };
    renderMcpTokenLine();
    renderMcpServerConfig();
    toast(d.token
      ? '已生成新 token（旧 token 立即失效）——完整值仅现在显示，请立即复制保存'
      : '已生成新 token（旧 token 立即失效）', d.token ? 'warn' : 'ok', 8000);
  } catch (e) { toast('生成 token 失败: ' + e.message, 'err'); }
}

async function mcpRevokeToken() {
  if (!confirm('吊销接入 token？吊销后外部客户端连接本项目 MCP 端点将全部 401。')) return;
  try {
    await api('/api/mcp/server/token/revoke', { method: 'POST', body: '{}' });
    toast('已吊销 token', 'ok');
    loadMcpToken();
  } catch (e) { toast('吊销失败: ' + e.message, 'err'); }
}

async function loadMcpOntologies(page) {
  const p = page || 1;
  try {
    const j = await api('/api/mcp/ontologies?page=' + p + '&page_size=' + MCP_PAGE_SIZE);
    const d = j.data || {};
    mcpList = { page: d.page || p, total: d.total || 0, items: d.items || [], meta: d };
    renderMcpList();
    renderMcpProjectLine();
    renderMcpServerConfig();
  } catch (e) { toast('加载本体发布清单失败: ' + e.message, 'err'); }
}

function renderMcpList() {
  const tb = $('mcpOntoBody');
  const { items, page, total } = mcpList;
  const meta = mcpList.meta || {};
  if (!items.length) {
    tb.innerHTML = '<tr><td colspan="7" class="p-3 text-center text-slate-500">当前项目暂无本体，请先在「建模」页创建</td></tr>';
  } else {
    tb.innerHTML = items.map((o, i) => {
      const seq = (page - 1) * MCP_PAGE_SIZE + i + 1;
      const act = o.published
        ? '<span class="cursor-pointer text-amber-400" title="取消该本体的发布；项目内无已发布本体时端点自动下线" onclick="mcpTogglePublish(\'' + o.ontology_id + '\', false)">取消发布</span>'
        : '<span class="cursor-pointer text-emerald-400" title="发布到 /mcp/{项目id}" onclick="mcpTogglePublish(\'' + o.ontology_id + '\', true)">发布</span>';
      return '<tr class="border-b border-slate-800 hover:bg-slate-800/30">' +
        '<td class="p-1 text-slate-400">' + seq + '</td>' +
        '<td class="p-1 font-mono text-slate-500 whitespace-nowrap" title="' + esc(o.ontology_id) + '">' + o.ontology_id.slice(0, 8) + '…' + copyIcon(o.ontology_id, '本体ID') + '</td>' +
        '<td class="p-1">' + esc(o.name) + '</td>' +
        '<td class="p-1 text-slate-400 max-w-[280px] truncate" title="' + esc(o.description || '') + '">' + esc(o.description || '-') + '</td>' +
        '<td class="p-1 text-center">' + (o.entity_count ?? 0) + '</td>' +
        '<td class="p-1 text-center">' + (o.instance_count ?? 0) + '</td>' +
        '<td class="p-1 whitespace-nowrap">' +
          '<span class="mr-2 ' + (o.published ? 'text-emerald-400' : 'text-slate-500') + '">' + (o.published ? '已发布' : '未发布') + '</span>' +
          '<span class="mr-2 text-sky-400 cursor-pointer" title="在建模页打开编辑" onclick="mcpEditOntology(\'' + o.ontology_id + '\')">修改</span>' +
          '<span class="mr-2 text-red-400 cursor-pointer" title="删除本体及其实例/候选数据" onclick="mcpDeleteOntology(\'' + o.ontology_id + '\')">删除</span>' +
          act +
        '</td>' +
        '</tr>';
    }).join('');
  }
  const pages = Math.max(1, Math.ceil(total / MCP_PAGE_SIZE));
  const statusEl = $('mcpStatusLine');
  if (statusEl) {
    statusEl.innerHTML = meta.server_published
      ? '<span class="text-emerald-400">● 端点在线</span> <code class="text-slate-300">' + esc(meta.endpoint || '') + '</code>（已发布 ' + (meta.published_count || 0) + ' 个本体，共享该端点）'
      : '<span class="text-slate-500">○ 端点未上线</span> 当前项目尚无已发布本体；发布任一本体后端点 <code class="text-slate-400">' + esc(meta.endpoint || '') + '</code> 自动上线';
  }
  const info = $('mcpPageInfo');
  if (info) info.textContent = '第 ' + page + ' / ' + pages + ' 页 · 共 ' + total + ' 个本体';
  const prev = $('mcpPrevBtn'), next = $('mcpNextBtn');
  if (prev) prev.disabled = page <= 1;
  if (next) next.disabled = page >= pages;
}

// 按本体发布/取消发布（项目内清单清空后 Server 自动下线）
async function mcpTogglePublish(ontologyId, publish) {
  try {
    const url = (publish ? '/api/mcp/server/publish?ontology_id=' : '/api/mcp/server/unpublish?ontology_id=') + encodeURIComponent(ontologyId);
    await api(url, { method: 'POST', body: '{}' });
    toast(publish ? '已发布: ' + ontologyId : '已取消发布: ' + ontologyId, 'ok');
    loadMcpOntologies();
  } catch (e) { toast((publish ? '发布失败: ' : '取消发布失败: ') + e.message, 'err'); }
}

// MCP 页：跳转到建模页打开该本体的编辑表单
async function mcpEditOntology(oid) {
  try {
    await loadOntologies();
    const o = state.ontologies.find(x => x.id === oid);
    if (!o) return toast('本体不存在（可能已被删除）', 'err');
    switchTab('modeling');
    state.currentOntology = o;
    selectOntology(o);
    editCurrentOntology();
  } catch (e) { toast('打开编辑失败: ' + e.message, 'err'); }
}

// MCP 页：删除本体（复用建模页级联删除逻辑，含确认与实例二次确认）
function mcpDeleteOntology(oid) { deleteOntologyById(oid); }

async function loadMcpTools() {
  try {
    const j = await api('/api/mcp/server/tools');
    const tools = j.data || [];
    const el = $('mcpToolsList');
    if (!tools.length) { el.innerHTML = '<div class="text-sm text-slate-500">暂无工具</div>'; return; }
    // M4-K（P0）：工具目录卡片——完整契约（描述/读/写/前置/后置）+ 有副作用警示。
    // 点卡片头部的「示例」进入调用示例；用 <details> 展开完整读写/前置后置边界。
    el.innerHTML = tools.map(t => {
      const danger = t.side_effect ? 'text-red-400 border-red-500/40 bg-red-500/5' : 'text-emerald-400 border-emerald-500/40';
      const reads = (t.reads || []).length ? t.reads.map(esc).join('<br>- ') : '<span class="text-slate-500">—</span>';
      const writes = (t.writes || []).length ? t.writes.map(esc).join('<br>- ') : '<span class="text-slate-500">—</span>';
      const pre = (t.preconditions || []).length ? t.preconditions.map(esc).join('<br>- ') : '<span class="text-slate-500">—</span>';
      const post = (t.postconditions || []).length ? t.postconditions.map(esc).join('<br>- ') : '<span class="text-slate-500">—</span>';
      return '<div class="rounded-lg border border-slate-700/50 overflow-hidden">' +
        '<div class="p-2 flex items-center justify-between gap-2 bg-slate-800/30">' +
          '<span class="text-sm font-medium">' + esc(t.name) + '</span>' +
          '<div class="flex items-center gap-2">' +
            '<span class="text-xs ' + (t.side_effect ? 'text-red-400' : 'text-emerald-400') + '">' + (t.side_effect ? '⚠ 有副作用' : '🔒 只读') + '</span>' +
            '<button class="btn secondary text-xs" type="button" onclick="showMcpExample(' + JSON.stringify(t).replace(/"/g, '&quot;') + ')">示例</button>' +
          '</div>' +
        '</div>' +
        '<div class="p-2 text-xs text-slate-400">' + esc(t.description || '') + '</div>' +
        '<details class="border-t border-slate-700/40">' +
          '<summary class="p-2 text-xs text-slate-400 cursor-pointer hover:bg-slate-800/40">展开读写边界 / 前后置条件</summary>' +
          '<div class="p-2 space-y-2 text-xs border-t border-slate-700/40">' +
            '<div><b class="text-slate-300">读取：</b><div class="mt-0.5">' + reads + '</div></div>' +
            '<div><b class="text-slate-300">写入：</b><div class="mt-0.5">' + writes + '</div></div>' +
            '<div><b class="text-slate-300">前置条件：</b><div class="mt-0.5">' + pre + '</div></div>' +
            '<div><b class="text-slate-300">后置条件：</b><div class="mt-0.5">' + post + '</div></div>' +
          '</div>' +
        '</details>' +
      '</div>';
    }).join('');
    if (tools[0]) showMcpExample(tools[0]);
  } catch (e) { toast('加载 MCP 工具失败: ' + e.message, 'err'); }
}

// ---------- 按项目工具暴露开关（M4-K P1） ----------
let _mcpToolKeys = [];       // 当前项目全部工具名（契约顺序）
let _mcpToolSideEffect = {}; // 工具名 -> 是否有副作用（用于警示标记）

async function loadMcpToolConfig() {
  try {
    const j = await api('/api/mcp/server/tool-config');
    const d = j.data || {};
    _mcpToolKeys = d.all_tools || [];
    const disabled = new Set(d.disabled || []);
    // 工具目录（/api/mcp/server/tools）带 side_effect，用于开关上叠加警示
    try {
      const tj = await api('/api/mcp/server/tools');
      (tj.data || []).forEach(t => { _mcpToolSideEffect[t.name] = t.side_effect; });
    } catch (e) { /* 忽略：仅用于警示标记 */ }
    const el = $('mcpToolConfigList');
    if (!el) return;
    if (!_mcpToolKeys.length) { el.innerHTML = '<div class="text-sm text-slate-500">暂无工具</div>'; return; }
    el.innerHTML = _mcpToolKeys.map(name => {
      const danger = _mcpToolSideEffect[name];
      return '<label class="flex items-center gap-2 p-2 rounded-lg border border-slate-700/50 cursor-pointer hover:bg-slate-800/40">' +
        '<input type="checkbox" class="mcp-tool-switch" data-tool="' + esc(name) + '"' + (disabled.has(name) ? '' : ' checked') + '>' +
        '<span class="font-medium">' + esc(name) + '</span>' +
        (danger ? '<span class="text-red-400" title="有副作用工具（写入/回写）">⚠</span>' : '') +
      '</label>';
    }).join('');
  } catch (e) { toast('加载 MCP 工具开关失败: ' + e.message, 'err'); }
}

async function saveMcpToolConfig() {
  try {
    const enabled = Array.from(document.querySelectorAll('.mcp-tool-switch:checked'))
      .map(sw => sw.dataset.tool).filter(Boolean);
    const j = await api('/api/mcp/server/tool-config', { method: 'PUT', body: JSON.stringify({ enabled }) });
    const d = j.data || {};
    toast('已保存：启用 ' + (d.enabled || []).length + ' / 停用 ' + (d.disabled || []).length + ' 个工具', 'ok');
    // 刷新目录（tools/list 实际列表随端点重建体现）+ 开关状态回显
    loadMcpTools(); loadMcpToolConfig();
  } catch (e) { toast('保存 MCP 工具开关失败: ' + e.message, 'err'); }
}

function setAllMcpTools(all) {
  document.querySelectorAll('.mcp-tool-switch').forEach(sw => { sw.checked = all; });
}

function showMcpExample(tool) {
  const example = tool.example || {};
  const base = mcpBaseUrl();
  const projectId = state.currentProject?.id || '<project_id>';
  const tok = (mcpToken && mcpToken.token) || '<token>';
  const text = 'Streamable HTTP 端点（推荐，AI 平台配置的 url 填这个，需带 Authorization: Bearer <token>）: ' + base + '/mcp/' + projectId +
    '\nSSE 兼容端点（仅旧版客户端：GET 此 URL 建立长连接，消息走下方 POST，AI 平台配置 type 用 "sse"）: ' + base + '/mcp/' + projectId +
    '\nSSE 消息端点（握手后客户端自动使用，无需手填）: ' + base + '/mcp/' + projectId + '/messages/' +
    '\n当前项目 token（轮换后失效，以 MCP 接入 token 行为准）: ' + tok +
    '\n\n' + JSON.stringify(example, null, 2);
  $('mcpExample').textContent = text;
}

// ---- 图谱 ----
function setGraphTab(t) {
  state.graphTab = t;
  $('tabSchema').classList.toggle('bg-slate-700', t === 'schema');
  $('tabKnowledge').classList.toggle('bg-slate-700', t === 'knowledge');
  if ($('tabTree')) $('tabTree').classList.toggle('bg-slate-700', t === 'tree');
  loadGraph();
}

async function loadGraph() {
  const id = $('graphOntology').value;
  if (!id) {
    $('graphContainer').innerHTML = '<div class="p-8 text-center text-slate-500">当前项目下暂无本体，请先在「建模」页创建，或切换到包含本体的项目。</div>';
    return;
  }
  try {
    // 类树视图取 schema 数据（节点含 parent 字段），在前端按继承关系构树
    const mode = state.graphTab === 'tree' ? 'schema' : state.graphTab;
    // knowledge 视图按「实例上限」抽样（0=全部）；schema/tree 与实例上限无关
    let qs = '/api/graph/' + id + '?mode=' + mode;
    if (mode === 'knowledge') {
      const lim = $('graphInstLimit') ? $('graphInstLimit').value : '300';
      qs += '&max_instances=' + lim;
      if (lim === '0') toast('已选「全部」实例：节点较多时首屏可能卡顿数秒', 'info', 3000);
    }
    const j = await api(qs);
    const o = state.ontologies.find(x => x.id === id);
    if (o) state.currentOntology = o;
    // GAP-12：全量数据缓存＋筛选/展开状态复位；重绘时应用筛选
    state.graphDataAll = j.data;
    state.graphExpanded = new Set();
    state.graphFilter = { kinds: null, origin: '', objectType: '' };
    renderGraphFilterBar();
    redrawGraph();
  } catch (e) { toast('加载图谱失败: ' + e.message, 'err'); }
}

// ---- GAP-12 图谱筛选/按需邻居展开 ----
function redrawGraph() {
  const data = applyGraphFilter(state.graphDataAll || {});
  const cnt = $('graphNodeCount');
  if (cnt) cnt.textContent = (data.nodes || []).length + ' 节点 / ' + (data.edges || []).length + ' 边';
  if (state.graphTab === 'tree') drawTree(data);
  else drawGraph(data);
}

function applyGraphFilter(data) {
  if (!data) return { nodes: [], edges: [] };
  let nodes = data.nodes || [];
  const f = state.graphFilter || {};
  if (f.kinds && f.kinds.size) nodes = nodes.filter(n => f.kinds.has(n.kind || n.type || 'object'));
  if (f.origin) nodes = nodes.filter(n => (n.source || 'internal') === f.origin);
  if (f.objectType) nodes = nodes.filter(n => (n.kind || n.type) !== 'instance' || n.object_type === f.objectType);
  const ids = new Set(nodes.map(n => n.id));
  const edges = (data.edges || []).filter(e => ids.has(e.source) && ids.has(e.target));
  return { nodes, edges, mode: data.mode, truncated: data.truncated, total_instances: data.total_instances, shown: data.shown };
}

function renderGraphFilterBar() {
  const bar = $('graphFilterBar');
  const data = state.graphDataAll;
  const show = !!(bar && data && (state.graphTab === 'schema' || state.graphTab === 'knowledge'));
  if (bar) bar.classList.toggle('hidden', !show);
  if (!show) return;
  const f = state.graphFilter;
  const allKinds = new Set((data.nodes || []).map(n => n.kind || n.type || 'object'));
  const kindDefs = [['object', '对象'], ['instance', '实例']].filter(k => allKinds.has(k[0]));
  $('graphKindChips').innerHTML = kindDefs.map(k =>
    '<button class="gchip' + (!f.kinds || f.kinds.has(k[0]) ? ' on' : '') + '" onclick="toggleGraphKind(\'' + k[0] + '\')">' + k[1] + '</button>').join('');
  const allOrigins = new Set((data.nodes || []).map(n => n.source || 'internal'));
  const originDefs = [['internal', '内部建模'], ['external_mcp', '外部归化']].filter(o => allOrigins.has(o[0]));
  $('graphOriginChips').innerHTML = originDefs.map(o =>
    '<button class="gchip' + (!f.origin || f.origin === o[0] ? ' on' : '') + '" onclick="setGraphOrigin(\'' + o[0] + '\')">' + o[1] + '</button>').join('');
  const otSel = $('graphObjTypeFilter');
  const ots = [...new Set((data.nodes || []).filter(n => (n.kind || n.type) === 'instance' && n.object_type).map(n => n.object_type))].sort();
  if (state.graphTab === 'knowledge' && ots.length) {
    otSel.classList.remove('hidden');
    otSel.innerHTML = '<option value="">全部对象类型</option>' + ots.map(t =>
      '<option value="' + esc(t) + '"' + (f.objectType === t ? ' selected' : '') + '>' + esc(t) + '</option>').join('');
  } else otSel.classList.add('hidden');
}

function toggleGraphKind(k) {
  const f = state.graphFilter;
  const all = new Set(((state.graphDataAll || {}).nodes || []).map(n => n.kind || n.type || 'object'));
  const cur = f.kinds ? new Set(f.kinds) : new Set(all);
  if (cur.has(k)) cur.delete(k); else cur.add(k);
  f.kinds = (!cur.size || cur.size === all.size) ? null : cur;
  renderGraphFilterBar(); redrawGraph();
}

function setGraphOrigin(o) {
  const f = state.graphFilter;
  f.origin = f.origin === o ? '' : o;
  renderGraphFilterBar(); redrawGraph();
}

function onGraphFilterChange() {
  state.graphFilter.objectType = $('graphObjTypeFilter').value;
  redrawGraph();
}

// 双击节点：调 /api/graph/{id}/neighbors 按需拉邻居并增量并入当前图（大图不全量重拉）
async function graphExpandNeighbors(d) {
  const id = $('graphOntology').value;
  if (!id || !state.graphDataAll) return;
  if (state.graphExpanded && state.graphExpanded.has(d.id)) { toast('该节点已展开过邻居', 'info'); return; }
  const mode = state.graphTab === 'tree' ? 'schema' : state.graphTab;
  try {
    const qs = '/api/graph/' + id + '/neighbors?node_id=' + encodeURIComponent(d.id) + '&mode=' + mode + '&depth=1&limit=50';
    const j = await api(qs);
    const res = mergeGraphNeighbors(j.data);
    state.graphExpanded.add(d.id);
    toast(res.nodes ? ('已展开邻居：+' + res.nodes + ' 节点 + ' + res.edges + ' 边') : '该节点暂无更多邻居', res.nodes ? 'ok' : 'info');
    renderGraphFilterBar();
    redrawGraph();
  } catch (e) { toast('展开邻居失败: ' + e.message, 'err'); }
}

function mergeGraphNeighbors(nd) {
  const all = state.graphDataAll;
  const ids = new Set((all.nodes || []).map(n => n.id));
  let nn = 0;
  for (const n of (nd.nodes || [])) if (!ids.has(n.id)) { all.nodes.push(n); ids.add(n.id); nn++; }
  if (nd.node && !ids.has(nd.node.id)) { all.nodes.push(nd.node); nn++; }
  const eids = new Set((all.edges || []).map(e => e.id || (e.source + '→' + e.target)));
  let ne = 0;
  for (const e of (nd.edges || [])) {
    const eid = e.id || (e.source + '→' + e.target);
    if (!eids.has(eid) && ids.has(e.source) && ids.has(e.target)) { all.edges.push(e); eids.add(eid); ne++; }
  }
  return { nodes: nn, edges: ne };
}

function graphResetExpand() {
  if (state.graphExpanded && state.graphExpanded.size) loadGraph();
  else toast('当前没有展开的邻居节点', 'info');
}

// 「适应画布」：按当前节点位置重新 fit（drawGraph/drawTree 绘制时挂载 state.graphRefit）
function graphFitAll() {
  if (typeof state.graphRefit === 'function') state.graphRefit(true);
}

function _graphEmptyHint(data) {
  const mode = data.mode || state.graphTab;
  const hasInstances = (data.nodes || []).some(n => n.kind === 'instance' || n.type === 'instance');
  if (mode === 'knowledge' && !hasInstances) {
    return '<div class="absolute inset-0 flex items-center justify-center pointer-events-none"><div class="text-center"><div class="text-sm text-slate-400">知识图谱视图当前无实例数据</div><div class="text-xs text-slate-500 mt-1">请在「实例导入」页导入数据后再查看</div></div></div>';
  }
  return '';
}

async function runNlQuery() {
  const id = $('graphOntology').value;
  const question = $('nlQueryInput').value.trim();
  if (!id) { toast('请先选择本体', 'err'); return; }
  if (!question) { toast('请输入查询问题', 'err'); return; }
  $('nlQueryResult').innerHTML = '<span class="text-slate-400">生成 SPARQL 并执行中…</span>';
  try {
    const j = await api('/api/graph/' + id + '/nl-query', { method: 'POST', body: JSON.stringify({ question }) });
    const d = j.data;
    $('nlQuerySparql').textContent = d.sparql;
    $('nlQuerySparql').classList.remove('hidden');
    // 后端显式返回 source：fallback 表示 LLM 不可达/返回非法，用的是确定性模板（只能近似列出对象实例）
    const fallbackHint = (d.source === 'fallback')
      ? '<div class="text-xs text-amber-400 mb-1">当前 LLM 未正确返回 SPARQL（不可达或超时），已使用本地规则生成兜底查询，结果仅为对象实例抽样，不包含问题中的条件过滤。</div>'
      : '';
    if (!d.rows || !d.rows.length) {
      $('nlQueryResult').innerHTML = fallbackHint + '<span class="text-slate-400">查询结果为空（共 0 条）</span>';
      return;
    }
    const keys = Object.keys(d.rows[0]);
    let html = '<div class="text-xs text-slate-400 mb-1">共 ' + d.count + ' 条</div>';
    html += fallbackHint;
    html += '<table class="w-full text-xs border-collapse"><thead><tr>' + keys.map(k => '<th class="border border-slate-700 p-1 text-left">' + esc(k) + '</th>').join('') + '</tr></thead><tbody>';
    html += d.rows.map(r => '<tr>' + keys.map(k => '<td class="border border-slate-700 p-1">' + esc(String(r[k] ?? '')) + '</td>').join('') + '</tr>').join('');
    html += '</tbody></table>';
    $('nlQueryResult').innerHTML = html;
  } catch (e) { toast('自然语言查询失败: ' + e.message, 'err'); $('nlQueryResult').innerHTML = '<span class="text-red-400">失败</span>'; }
}

function drawGraph(data) {
  const container = $('graphContainer');
  const width = container.clientWidth;
  const height = container.clientHeight || 500;
  container.innerHTML = '<div class="graph-tooltip" id="graphTooltip"></div>' + _graphEmptyHint(data);
  const svg = d3.select('#graphContainer').append('svg').attr('width', width).attr('height', height);
  const nodes = data.nodes || [];
  const nodeIds = new Set(nodes.map(n => n.id));
  // 过滤掉引用缺失节点的边，避免 D3 报 "node not found"
  const links = (data.edges || [])
    .filter(e => nodeIds.has(e.source) && nodeIds.has(e.target))
    .map(e => ({ source: e.source, target: e.target, label: e.relation || e.label, origin: e.origin, kind: e.kind }));
  // 优先用 kind 字段，兼容旧 type 字段
  const nodeKind = d => d.kind || d.type || 'object';
  // 节点大小由关系数（度数）与实例数（指向它的 instance_of 边）决定，越多越大
  const relDeg = {}, instCnt = {};
  for (const e of links) {
    relDeg[e.source] = (relDeg[e.source] || 0) + 1;
    relDeg[e.target] = (relDeg[e.target] || 0) + 1;
    if (e.kind === 'instance_of') instCnt[e.target] = (instCnt[e.target] || 0) + 1;
  }
  const nodeRadius = d => {
    const rel = relDeg[d.id] || 0, inst = instCnt[d.id] || 0;
    if (nodeKind(d) === 'object') return Math.max(14, Math.min(38, 14 + 4 * Math.sqrt(rel) + 3 * Math.sqrt(inst)));
    return Math.max(6, Math.min(16, 6 + 2.5 * Math.sqrt(rel)));
  };
  // 力参数按图规模分档：孤立节点只有斥力没有吸引力，distanceMax 不限作用半径会被无限推远
  // （17 节点图被撑到 ~2000×1500，fit 后 scale≈0.3、标签全隐藏）；
  // forceX/forceY 提供真实向心弹簧（forceCenter 只整体平移、不收缩）
  // 布局松紧（用户反馈 2026-11-19：相连节点过挤）——关系边目标长度随画布短边自适应放大、
  // 斥力增强、instance_of 弹簧弱化、collide 间距加大；大图档保持紧凑防 fit 后不可读
  const N = nodes.length;
  const spread = Math.max(480, Math.min(width, height));
  const relDist = N > 300 ? 70 : Math.max(120, Math.min(190, spread * 0.16));
  const instDist = N > 300 ? 32 : N > 80 ? 62 : 78;
  const instStrength = N > 300 ? 0.85 : 0.65;
  const chargeStrength = N > 800 ? -40 : N > 300 ? -70 : N > 80 ? -120 : -170;
  const chargeMaxDist = N > 300 ? 240 : N > 80 ? 480 : 620;
  const centerPull = N > 300 ? 0.06 : 0.04;
  const collidePad = N > 300 ? 3 : 10;
  const simulation = d3.forceSimulation(nodes)
    .force('link', d3.forceLink(links).id(d => d.id)
      .distance(d => d.kind === 'instance_of' ? instDist : relDist)
      .strength(d => d.kind === 'instance_of' ? instStrength : 0.35))
    .force('charge', d3.forceManyBody().strength(chargeStrength).distanceMax(chargeMaxDist))
    .force('x', d3.forceX(width / 2).strength(centerPull))
    .force('y', d3.forceY(height / 2).strength(centerPull))
    .force('collide', d3.forceCollide(d => nodeRadius(d) + collidePad));
  if (N > 800) simulation.alphaDecay(0.05); // 大图提前收敛，减少首屏等待

  const g = svg.append('g');
  // 节点名显示策略：
  // 1) 对象节点（kind=object）始终显示（数量少，可读性优先——旧阈值下 fit 缩放后全部隐藏）；
  // 2) 大节点（基础半径 > R_BASE）默认显示名称；
  // 3) 视图放大后，屏幕半径（基础半径×缩放比）超过 R_ZOOM 的节点逐个显示名称；
  // 4) 其余小节点仅在鼠标悬停时显示名称。
  const R_BASE = 16, R_ZOOM = 9;
  let viewScale = 1;
  let hasFitted = false;
  let nodeLabelSel = null;
  const updateLabelVisibility = () => {
    if (nodeLabelSel) nodeLabelSel.style('opacity', d => nodeKind(d) === 'object' || nodeRadius(d) > R_BASE || nodeRadius(d) * viewScale > R_ZOOM ? 1 : 0);
  };
  // GAP-12 视口虚拟化渲染：>150 节点时只显示视口内节点（含 60px 边距）与两端可见的边
  const cullOn = nodes.length > 150;
  let cullFn = null;
  const zoomBehavior = d3.zoom().scaleExtent([0.05, 8]).on('zoom', e => {
    g.attr('transform', e.transform);
    viewScale = e.transform.k;
    updateLabelVisibility();
    if (cullFn) cullFn();
  });
  svg.call(zoomBehavior).on('dblclick.zoom', null); // 双击留给「展开邻居」
  // 适配全图：放大上限 1.6（收拢后小图适度放大，字号可读）；
  // 首次 fit 直接应用（不走 transition，避免"先炸开再缩回"的观感）；
  // 「适应画布」按钮经 state.graphRefit 复用本函数（animate=true 时 300ms 过渡）
  const applyFit = animate => {
    if (!nodes.length) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of nodes) {
      const r = nodeRadius(n);
      minX = Math.min(minX, n.x - r); maxX = Math.max(maxX, n.x + r);
      minY = Math.min(minY, n.y - r); maxY = Math.max(maxY, n.y + r + 16);
    }
    const pad = 30;
    const scale = Math.max(0.05, Math.min(1.6, width / (maxX - minX + pad * 2), height / (maxY - minY + pad * 2)));
    const tx = width / 2 - scale * (minX + maxX) / 2;
    const ty = height / 2 - scale * (minY + maxY) / 2;
    const t = d3.zoomIdentity.translate(tx, ty).scale(scale);
    if (animate) svg.transition().duration(300).call(zoomBehavior.transform, t);
    else svg.call(zoomBehavior.transform, t);
  };
  // 布局稳定后首次自动适配：默认视图可见全部节点（之后用户缩放/平移不再重置）
  simulation.on('end', () => { if (!hasFitted) { hasFitted = true; applyFit(false); } });
  state.graphRefit = applyFit;
  // 抽样提示（knowledge 视图后端按 max_instances 截断时）
  if (data.mode === 'knowledge' && data.truncated) {
    const hint = document.createElement('div');
    hint.className = 'absolute top-2 left-1/2 -translate-x-1/2 z-10 px-3 py-1 rounded-full text-xs bg-slate-800/90 text-amber-300 border border-amber-500/40 pointer-events-none';
    hint.textContent = '已抽样显示 ' + data.shown + ' / ' + data.total_instances + ' 条实例（右上角「实例上限」可调）';
    container.appendChild(hint);
  }

  const link = g.append('g').selectAll('line').data(links).enter().append('line')
    .style('stroke', 'var(--graph-edge)').attr('stroke-width', 1.5).attr('stroke-opacity', 0.6);
  const linkLabel = g.append('g').selectAll('text').data(links).enter().append('text')
    .text(d => d.label).attr('font-size', 10).style('fill', 'var(--graph-edge-label)').attr('text-anchor', 'middle');
  const node = g.append('g').selectAll('g').data(nodes).enter().append('g').call(d3.drag()
    .on('start', (e, d) => { if (!e.active) simulation.alphaTarget(0.3).restart(); d.fx = d.x; d.fy = d.y; })
    .on('drag', (e, d) => { d.fx = e.x; d.fy = e.y; })
    .on('end', (e, d) => { if (!e.active) simulation.alphaTarget(0); d.fx = null; d.fy = null; }))
    .on('dblclick', (e, d) => { e.stopPropagation(); graphExpandNeighbors(d); });
  node.append('circle').attr('r', d => nodeRadius(d))
    .attr('fill', d => {
      const k = nodeKind(d);
      return k === 'object' ? '#4f8cff' : k === 'attribute' ? '#34d399' : '#f59e0b';
    });
  // 节点名：位于节点下方（描边光晕保证杂色背景上可读），显隐由 updateLabelVisibility 按阈值控制
  nodeLabelSel = node.append('text').attr('y', d => nodeRadius(d) + 12).attr('text-anchor', 'middle')
    .text(d => d.label || d.name || d.id).attr('font-size', 11).style('fill', 'var(--graph-label-fill)')
    .style('pointer-events', 'none')
    .style('paint-order', 'stroke').style('stroke', 'var(--graph-label-stroke)').style('stroke-width', 3).style('stroke-linejoin', 'round');
  updateLabelVisibility();

  const tip = $('graphTooltip');
  // tooltip 是容器（position:relative）内的 absolute 定位，必须用相对容器坐标；
  // pageX/pageY 是文档级坐标（含页头/标签栏高度），直接写入会偏移几百像素
  const moveTip = e => {
    const rect = container.getBoundingClientRect();
    tip.style.left = (e.clientX - rect.left + 12) + 'px';
    tip.style.top = (e.clientY - rect.top + 12) + 'px';
  };
  node.on('mouseover', (e, d) => {
    // 悬停时临时显示该节点名称（小节点平时隐藏）
    if (nodeLabelSel) nodeLabelSel.filter(l => l === d).style('opacity', 1);
    tip.style.opacity = 1;
    const k = nodeKind(d);
    tip.innerHTML = '<strong>' + esc(d.label || d.name || d.id) + '</strong><br/>type: ' + k + (d.source ? '<br/>source: ' + esc(d.source.id || d.source) : '') + (d.object_type ? '<br/>object_type: ' + esc(d.object_type) : '') + '<br/><span style="opacity:.65">双击节点展开邻居</span>';
    moveTip(e);
  }).on('mousemove', moveTip)
    .on('mouseout', () => { tip.style.opacity = 0; updateLabelVisibility(); });

  // 剔除实现：视口世界坐标包围盒外的节点 display:none，两端均不可见的边/边标签一并隐藏
  if (cullOn) {
    cullFn = () => {
      const t = d3.zoomTransform(svg.node());
      const pad = 60;
      const x0 = -t.x / t.k - pad, y0 = -t.y / t.k - pad;
      const x1 = (width - t.x) / t.k + pad, y1 = (height - t.y) / t.k + pad;
      const vis = new Set();
      node.each(function (d) {
        const inVp = d.x >= x0 && d.x <= x1 && d.y >= y0 && d.y <= y1;
        this.style.display = inVp ? '' : 'none';
        if (inVp) vis.add(d.id);
      });
      link.style('display', e => (vis.has(e.source.id) && vis.has(e.target.id)) ? '' : 'none');
      linkLabel.style('display', e => (vis.has(e.source.id) && vis.has(e.target.id)) ? '' : 'none');
    };
  }

  simulation.on('tick', () => {
    link.attr('x1', d => d.source.x).attr('y1', d => d.source.y).attr('x2', d => d.target.x).attr('y2', d => d.target.y);
    linkLabel.attr('x', d => (d.source.x + d.target.x) / 2).attr('y', d => (d.source.y + d.target.y) / 2);
    node.attr('transform', d => 'translate(' + d.x + ',' + d.y + ')');
    if (cullFn) cullFn();
  });
}

// 类树视图：按对象 parent（RDFS.subClassOf 继承）把对象折叠成树，点击节点展开/折叠。
// 数据来自 schema 图（节点含 parent 字段）；父不在本图谱节点集内（缺失占位/外部引用）的按根处理。
function drawTree(data) {
  const container = $('graphContainer');
  let width = container.clientWidth; // let：rAF 兜底重排时按真实尺寸重赋值
  let height = container.clientHeight || 500;
  container.innerHTML = '<div class="graph-tooltip" id="graphTooltip"></div>';
  const nodes = (data.nodes || []).filter(n => (n.kind || n.type) === 'object');
  if (!nodes.length) {
    container.innerHTML = '<div class="p-8 text-center text-slate-500">该本体暂无对象，无法生成类树。请先在「建模」页创建对象。</div>';
    return;
  }
  const byId = new Map(nodes.map(n => [n.id, n]));
  const children = new Map();
  const roots = [];
  for (const n of nodes) {
    if (n.parent && n.parent !== n.id && byId.has(n.parent)) {
      if (!children.has(n.parent)) children.set(n.parent, []);
      children.get(n.parent).push(n);
    } else {
      roots.push(n);
    }
  }
  // 多棵树挂到虚拟根下，共用一次 d3.tree 布局。
  // d.data 恒为原始节点本身（浅拷贝补 children），渲染统一读 d.data.id/label/kind；
  // children 须【递归】挂载——只挂根层会让深度 >=3 的节点（孙辈）整体丢失。
  const toHier = n => {
    const kids = children.get(n.id) || [];
    return { ...n, children: kids.length ? kids.map(toHier) : undefined };
  };
  const rootData = { id: '__root__', label: '', kind: 'virtual', children: (roots.length ? roots : [nodes[0]]).map(toHier) };
  const root = d3.hierarchy(rootData);
  // 默认展开 2 层，更深层级折叠（点节点展开），避免深树铺满画布
  root.descendants().forEach(d => {
    if (d.depth > 2 && d.children) { d._children = d.children; d.children = null; }
  });

  // 节点间距按内容自适应：纵向 28→32（矩形高 24，避免折叠徽章贴边）；
  // 深度间距按最长标签估算（中文 12px 字号 ≈ 12px/字），避免长对象名重叠
  const maxLabelChars = Math.max(...nodes.map(n => (n.label || n.id || '').length));
  const depthGap = Math.max(180, maxLabelChars * 12 + 80);
  const layout = d3.tree().nodeSize([32, depthGap]); // [垂直间距, 深度间距]（横向树）
  const svg = d3.select('#graphContainer').append('svg').attr('width', width).attr('height', height);
  const g = svg.append('g');
  // 初始 transform 交给 zoomIdentity 托管：d3.tree() 把根节点 x 归零，子节点 x 有正有负，
  // 手写 translate(90,16) 会让负坐标部分（~208px）跑出画布外；且 zoom 事件会整体覆盖
  // 手写值导致首次缩放"跳位"。必须经 zoom.transform 设置，居中量才会记入 d3 内部状态。
  const zoom = d3.zoom().scaleExtent([0.1, 4]).on('zoom', e => g.attr('transform', e.transform));
  svg.call(zoom);
  const tip = $('graphTooltip');

  // 按树包围盒居中（排除虚拟根）；横向树：屏幕 x=d.y，屏幕 y=d.x
  const refit = animate => {
    const desc = root.descendants().filter(d => d.data.kind !== 'virtual');
    if (!desc.length) return;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const d of desc) {
      minX = Math.min(minX, d.y); maxX = Math.max(maxX, d.y);
      minY = Math.min(minY, d.x); maxY = Math.max(maxY, d.x);
    }
    const pad = 40;
    const s = Math.max(0.1, Math.min(1,
      Math.min((width - pad * 2) / (maxX - minX + 200), // 200 ≈ 标签宽度预留
               (height - pad * 2) / (maxY - minY + 40))));
    const tx = width / 2 - s * (minX + maxX) / 2;
    const ty = height / 2 - s * (minY + maxY) / 2;
    const t = d3.zoomIdentity.translate(tx, ty).scale(s);
    if (animate) svg.transition().duration(300).call(zoom.transform, t);
    else svg.call(zoom.transform, t);
  };

  function update(animateRefit) {
    layout(root);
    const desc = root.descendants();
    // 过滤虚拟根的连线（否则 __root__ 会画出一条多余引线）
    const links = root.links().filter(l => l.source.data.kind !== 'virtual');
    g.selectAll('*').remove();
    g.selectAll('path').data(links).enter().append('path')
      .attr('fill', 'none')
      .style('stroke', 'var(--graph-edge)')
      .attr('stroke-width', 1.5)
      .attr('d', d3.linkHorizontal().x(d => d.y).y(d => d.x));
    const nodeG = g.selectAll('g.tree-node').data(desc, d => d.data.id).enter().append('g')
      .attr('class', 'tree-node')
      .attr('transform', d => 'translate(' + d.y + ',' + d.x + ')')
      .style('cursor', d => d.data.kind === 'virtual' ? 'default' : 'pointer')
      .on('click', (event, d) => {
        if (d.data.kind === 'virtual') return;
        if (d.children) { d._children = d.children; d.children = null; }
        else if (d._children) { d.children = d._children; d._children = null; }
        update(true); // 展开/折叠后自动 refit 回可视区
      })
      .on('mousemove', (event, d) => {
        if (d.data.kind === 'virtual') return;
        const n = d.data;
        const kids = d.children || d._children || [];
        tip.style.opacity = 1;
        tip.innerHTML = '<strong>' + esc(n.label || n.id) + '</strong><br/>' + esc(n.id) +
          (n.missing ? '<br/><span style="color:#fbbf24">被引用但未在当前本体定义</span>' : '') +
          '<br/>子对象: ' + (kids.length ? kids.map(k => esc(k.data.label || k.data.id)).join(', ') : '无') +
          '<br/><span style="color:#64748b">点击展开 / 折叠</span>';
        // 同知识图谱：tooltip 相对容器定位，须用 clientX/Y 减去容器 rect，不能用 pageX/pageY
        const rect = container.getBoundingClientRect();
        tip.style.left = (event.clientX - rect.left + 12) + 'px';
        tip.style.top = (event.clientY - rect.top + 10) + 'px';
      })
      .on('mouseout', () => { tip.style.opacity = 0; });
    nodeG.each(function(d) {
      const el = d3.select(this);
      if (d.data.kind === 'virtual') return;
      const missing = !!d.data.missing;
      el.append('rect')
        .attr('x', -7).attr('y', -12).attr('width', 14).attr('height', 24).attr('rx', 3)
        .style('fill', missing ? 'var(--tree-node-bg-missing)' : 'var(--tree-node-bg)')
        .attr('stroke', missing ? '#fbbf24' : '#38bdf8')
        .attr('stroke-dasharray', missing ? '3,2' : null)
        .attr('stroke-width', 1.5);
      if (d._children) el.append('circle').attr('cx', 11).attr('cy', -12).attr('r', 3.5).attr('fill', '#38bdf8');
      el.append('text')
        .attr('x', 18).attr('dy', '0.32em')
        .style('fill', missing ? 'var(--tree-node-text-missing)' : 'var(--tree-node-text)')
        .attr('font-size', 12)
        .text((d.data.label || d.data.id) + (d._children ? ' +' + d._children.length : ''));
    });
    if (animateRefit) refit(true); else refit(false); // 每次布局后按包围盒居中
  }
  update(false);
  state.graphRefit = () => refit(true);
  // 容器尺寸兜底：刚切页时 clientWidth/Height 可能为 0（上面回退 500），rAF 后按真实尺寸重排一次
  if (container.clientWidth === 0 || container.clientHeight === 0) {
    requestAnimationFrame(() => {
      const w = container.clientWidth || 500, h = container.clientHeight || 500;
      if (w !== width || h !== height) { width = w; height = h; svg.attr('width', w).attr('height', h); }
      refit(false);
    });
  }
}

// ---- 两行式下拉（业务友好）：主行=语义 label，次行小字=id ----
// 原生 select 的 option 不支持 HTML（无法两行/小字），故自绘；值仍存同名 hidden input，
// 既有 $('impactInstance').value 读取点无需改动。
function bindLabeledSelect(cfg) {
  const trigger = $(cfg.triggerId), panel = $(cfg.panelId), hidden = $(cfg.hiddenId);
  const emptyText = cfg.emptyText || '-- 请选择 --';
  let options = [];
  function renderTrigger() {
    const sel = options.find(o => o.value === hidden.value);
    trigger.innerHTML = sel
      ? '<span class="ls-main">' + esc(sel.main) + '</span><span class="ls-sub">' + esc(sel.sub || '') + '</span>'
      : '<span class="ls-main ls-empty">' + esc(emptyText) + '</span>';
  }
  function renderPanel() {
    panel.innerHTML = options.length
      ? options.map(o => '<div class="ls-opt' + (o.value === hidden.value ? ' selected' : '') + '" data-v="' + esc(o.value).replace(/"/g, '&quot;') + '">' +
          '<span class="ls-main">' + esc(o.main) + '</span><span class="ls-sub">' + esc(o.sub || '') + '</span></div>').join('')
      : '<div class="ls-opt"><span class="ls-main ls-empty">' + esc(emptyText) + '</span></div>';
    panel.querySelectorAll('.ls-opt[data-v]').forEach(el => {
      el.addEventListener('click', () => {
        hidden.value = el.dataset.v;
        panel.classList.add('hidden');
        renderTrigger();
        if (cfg.onChange) cfg.onChange(hidden.value);
      });
    });
  }
  trigger.addEventListener('click', e => {
    e.stopPropagation();
    panel.classList.toggle('hidden');
    if (!panel.classList.contains('hidden')) renderPanel();
  });
  document.addEventListener('click', e => {
    if (!e.target.closest('#' + cfg.boxId)) panel.classList.add('hidden');
  });
  renderTrigger();
  return {
    setOptions(list) { options = list || []; renderTrigger(); renderPanel(); },
    setValue(v) { hidden.value = v || ''; renderTrigger(); },
    get value() { return hidden.value; },
  };
}

// 推理页 label 解析：对象/属性 id → 中文语义名（来自当前选中本体的完整定义）
function getInferLabelMaps() {
  const ont = state.ontologies.find(o => o.id === $('inferOntology').value) || {};
  const objById = new Map((ont.objects || []).map(o => [o.id, o]));
  return {
    ont,
    objName: ot => ((objById.get(ot) || {}).name) || ot,
    attrName: (ot, aid) => ((objById.get(ot) || {}).attributes || []).find(a => a.id === aid)?.name || aid,
  };
}

// 实例展示名：优先业务名称属性（名称/name/title/label）→ stable_key → 首个非空属性 → 实例 id
function instanceDisplayLabel(inst, maps) {
  const d = inst.instance || inst.props || inst;
  const obj = (maps.ont.objects || []).find(o => o.id === inst.object_type) || {};
  const attrs = obj.attributes || [];
  const has = a => a && d[a.id] !== undefined && d[a.id] !== null && String(d[a.id]) !== '';
  const byName = attrs.find(a => /名称|名字|简称|name|title|label/i.test(a.name || '') || /name|title|label/i.test(a.id || ''));
  const byStable = obj.stable_key ? attrs.find(a => a.id === obj.stable_key) : null;
  const first = attrs.find(has);
  const label = has(byName) ? d[byName.id] : has(byStable) ? d[byStable.id] : has(first) ? d[first.id] : null;
  return label !== null && label !== undefined ? String(label) : String(inst.id || '').slice(0, 8);
}

// ---- 推理（V2-16 双引擎） ----
async function loadInferenceEngine() {
  const box = $('engineSwitchBox');
  if (!box) return;
  try {
    const j = await api('/api/reasoning/engine');
    const d = j.data || {};
    const cur = d.engine || 'local';
    const fuseki = d.fuseki || {};
    const sourceZh = { runtime: '运行时配置（本页面可改）', env: '环境变量', default: '缺省' }[d.source] || d.source;
    box.innerHTML =
      '<div class="flex gap-2 mb-2">' +
      ['local', 'fuseki'].map(n =>
        '<button type="button" onclick="setInferenceEngine(\'' + n + '\')" class="flex-1 px-2 py-1.5 rounded border text-xs ' +
        (cur === n
          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300 font-medium'
          : 'border-slate-700 text-slate-400 hover:border-slate-600') +
        '>' + (n === 'local' ? '本地（rdflib）' : 'Fuseki 远程') + '</button>'
      ).join('') +
      '</div>' +
      '<div class="text-slate-500">当前来源：' + esc(sourceZh) + '</div>' +
      '<div class="mt-1 flex items-center gap-1.5">' +
      '<span class="inline-block w-2 h-2 rounded-full ' + (fuseki.reachable ? 'bg-emerald-400' : 'bg-rose-400') + '"></span>' +
      '<span class="text-slate-400">Fuseki ' + (fuseki.reachable ? '可达' : '不可达') + '（' + esc(fuseki.base_url || '-') + ' / ' + esc(fuseki.dataset || '-') + '）</span>' +
      '</div>' +
      '<p class="mt-2 text-[11px] text-slate-600 leading-relaxed">远程引擎：闭包由平台推理核心计算并写回 Fuseki 物化（Jena 5.1.0 无物化推理器），Fuseki 承担持久存储＋SPARQL 验证；不可达时自动降级本地。</p>';
  } catch (e) {
    box.innerHTML = '<span class="text-rose-400">加载引擎状态失败：' + esc(e.message) + '</span>';
  }
}

async function setInferenceEngine(name) {
  try {
    await api('/api/reasoning/engine', { method: 'PUT', body: JSON.stringify({ engine: name }) });
    toast('推理引擎已切换为 ' + (name === 'local' ? '本地' : 'Fuseki 远程'), 'ok');
    loadInferenceEngine();
    loadInference();
  } catch (e) { toast('切换引擎失败: ' + e.message, 'err'); }
}

async function loadShaclEngine() {
  const box = $('shaclEngineBox');
  if (!box) return;
  try {
    const j = await api('/api/shacl/engine');
    const d = j.data || {};
    const cur = d.engine || 'local';
    const jena = d.jena || {};
    const sourceZh = { runtime: '运行时配置（本页面可改）', env: '环境变量', default: '缺省' }[d.source] || d.source;
    box.innerHTML =
      '<div class="flex gap-2 mb-2">' +
      ['local', 'jena'].map(n =>
        '<button type="button" onclick="setShaclEngine(\'' + n + '\')" class="flex-1 px-2 py-1.5 rounded border text-xs ' +
        (cur === n
          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300 font-medium'
          : 'border-slate-700 text-slate-400 hover:border-slate-600') +
        '>' + (n === 'local' ? '本地（pyshacl）' : 'Jena 侧（双跑）') + '</button>'
      ).join('') +
      '</div>' +
      '<div class="text-slate-500">当前来源：' + esc(sourceZh) + '</div>' +
      '<div class="mt-1 flex items-center gap-1.5">' +
      '<span class="inline-block w-2 h-2 rounded-full ' + (jena.available ? 'bg-emerald-400' : 'bg-rose-400') + '"></span>' +
      '<span class="text-slate-400">Jena 执行器 ' + (jena.available ? '可用' : '不可用') + '（' + esc(jena.detail || '-') + '）</span>' +
      '</div>';
  } catch (e) {
    box.innerHTML = '<span class="text-rose-400">加载 SHACL 引擎状态失败：' + esc(e.message) + '</span>';
  }
}

async function setShaclEngine(name) {
  try {
    await api('/api/shacl/engine', { method: 'PUT', body: JSON.stringify({ engine: name }) });
    toast('SHACL 校验引擎已切换为 ' + (name === 'local' ? '本地（pyshacl）' : 'Jena 侧'), 'ok');
    loadShaclEngine();
  } catch (e) { toast('切换 SHACL 引擎失败: ' + e.message, 'err'); }
}

async function loadInference() {
  const id = $('inferOntology').value;
  if (!id) return;
  try {
    const j = await api('/api/ontologies/' + id + '/inference');
    const steps = j.data.steps || [];
    // V2-16：实际使用引擎徽标
    const badge = $('inferenceEngineBadge');
    if (badge) {
      const eng = j.data.engine || 'local';
      badge.textContent = '（引擎：' + (eng === 'local' ? '本地' : 'Fuseki 远程') + '）';
      badge.className = 'ml-2 text-xs font-normal ' + (eng === 'local' ? 'text-slate-500' : 'text-sky-400');
    }
    // V2-16：降级提示（Fuseki 失败自动降级本地）
    const dbar = $('inferenceDegradeBar');
    if (dbar) {
      if (j.data.degraded) {
        dbar.classList.remove('hidden');
        dbar.innerHTML = '<b>已自动降级本地推理</b>（原因：' + esc(j.data.degrade_reason || '-') + '）<br>' + esc(j.data.hint_zh || '');
      } else { dbar.classList.add('hidden'); dbar.innerHTML = ''; }
    }
    // V2-16：远程物化图信息
    const rbox = $('inferenceRemoteInfo');
    if (rbox) {
      const r = j.data.remote;
      if (r && r.graph) {
        rbox.classList.remove('hidden');
        rbox.innerHTML = '远端物化图 <span class="font-mono">' + esc(r.graph) + '</span>（' + esc(r.base_url || '') + '/' + esc(r.dataset || '') + '）：' +
          '推送 ' + (r.pushed_triples ?? '-') + ' 条 → 闭包 ' + (r.closure_triples ?? '-') + ' 条' +
          '（写回物化派生 ' + (r.materialized_triples ?? '-') + ' 条）｜读回验证 ' + (r.verified ? '通过' : '未验证') +
          '｜闭包计算：<span title="Jena 5.1.0 的 Fuseki 无物化推理器，闭包由平台推理核心计算后写回远端物化">平台核心' + (r.closure_computation === 'local' ? '' : '（' + esc(r.closure_computation) + '）') + '</span>。' +
          '该图经 SPARQL 查询接口可直接检索推理结果（下次图谱同步全量替换时清除）。';
      } else { rbox.classList.add('hidden'); rbox.innerHTML = ''; }
    }
    const el = $('inferenceSteps');
    // 业务人员可读为主（*_zh 中文推断），OWL2-RL 原始形式折叠在"查看原始规则"里供技术排查
    el.innerHTML = steps.length ? steps.map((s, i) =>
      '<div class="p-2 rounded-lg border border-slate-700/50 text-sm">' +
      '<div><span class="text-slate-500">#' + (i + 1) + '</span> <span class="text-slate-200 font-medium">' + esc(s.rule_zh || s.rule) + '</span></div>' +
      '<div class="text-xs text-slate-400 mt-1">依据: ' + esc((s.premises_zh || s.premises || []).join('；')) + '</div>' +
      '<div class="text-xs text-emerald-400 mt-0.5">推断: ' + esc(s.conclusion_zh || s.conclusion || '') + '</div>' +
      '<details class="mt-1"><summary class="text-[11px] text-slate-500 cursor-pointer select-none hover:text-slate-400">查看原始规则（OWL2-RL）</summary>' +
      '<pre class="text-[11px] text-slate-500 mt-1 whitespace-pre-wrap font-mono">' + esc(
        s.rule + '\n前提: ' + (s.premises || []).join('；') + '\n结论: ' + (s.conclusion || '')
      ) + '</pre></details>' +
      '</div>'
    ).join('') : '<div class="text-sm text-slate-500">无推理结论（该本体未发现可推导的隐含公理）</div>';
  } catch (e) { toast('加载推理失败: ' + e.message, 'err'); }
  loadImpactInstances(id);
}

// ---- 3.1 业务影响推理（实例值变化 → 下游业务影响） ----
let impactInstances = [];
let impactInstanceLS = null;
let impactAttributeLS = null;

async function loadImpactInstances(ontologyId) {
  const id = ontologyId || $('inferOntology').value;
  if (!id) return;
  try {
    impactInstances = await fetchAllInstances(id);
    if (!impactInstanceLS) return;
    const maps = getInferLabelMaps();
    // 两行选项：主行=对象中文名·实例展示名；次行小字=对象id·实例id
    impactInstanceLS.setOptions(impactInstances.map(inst => ({
      value: inst.id,
      main: (maps.objName(inst.object_type) || inst.object_type) + ' · ' + instanceDisplayLabel(inst, maps),
      sub: (inst.object_type || '') + ' · ' + (inst.id || ''),
    })));
    impactAttributeLS.setValue('');
    onImpactInstanceChange();
  } catch (e) { /* 实例加载失败不阻断模式层推理展示 */ }
}

function onImpactInstanceChange() {
  const inst = impactInstances.find(x => x.id === $('impactInstance').value);
  const newVal = $('impactNewValue');
  if (!impactAttributeLS) return;
  if (!inst) {
    impactAttributeLS.setOptions([]);
    newVal.value = '';
    newVal.dataset.attr = '';
    return;
  }
  const maps = getInferLabelMaps();
  const d = inst.instance || inst.props || inst;
  // 排除系统字段：_ 前缀（_source 等）与 object_type（实例类型标记，非业务属性）
  const entries = Object.entries(d).filter(([k, v]) => !String(k).startsWith('_') && k !== 'object_type' && v !== null && v !== '');
  // 两行选项：主行=属性中文名（当前值）；次行小字=属性id
  impactAttributeLS.setOptions(entries.map(([k, v]) => ({
    value: k,
    main: maps.attrName(inst.object_type, k) + '（当前: ' + String(typeof v === 'object' ? JSON.stringify(v) : v).slice(0, 24) + '）',
    sub: k,
  })));
  newVal.dataset.attr = '';
  loadImpactPreview();
}

function loadImpactPreview() {
  const inst = impactInstances.find(x => x.id === $('impactInstance').value);
  const attr = $('impactAttribute').value;
  const newVal = $('impactNewValue');
  if (!inst || !attr) { newVal.placeholder = '如 2026-11-01'; newVal.dataset.attr = ''; return; }
  const d = inst.instance || inst.props || inst;
  const cur = d[attr];
  newVal.placeholder = '如 2026-11-01';
  if (!newVal.dataset.attr) { newVal.dataset.attr = attr; }
  if (newVal.dataset.attr === attr && !newVal.value) {
    // 日期类属性默认给出 +3 天示例
    const m = String(cur).match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) {
      const dt = new Date(m[1] + 'T00:00:00');
      dt.setDate(dt.getDate() + 3);
      newVal.value = dt.toISOString().slice(0, 10);
    }
  }
}

async function runImpactInference() {
  const ontologyId = $('inferOntology').value;
  const instanceId = $('impactInstance').value;
  const attribute = $('impactAttribute').value;
  const newValue = $('impactNewValue').value.trim();
  const out = $('impactResult');
  if (!ontologyId || !instanceId || !attribute || !newValue) {
    return toast('请选择本体、实例、变化属性并填写新值', 'info');
  }
  out.innerHTML = '<div class="text-slate-400">推理中…</div>';
  try {
    const j = await api('/api/inference/impact', {
      method: 'POST',
      body: JSON.stringify({ ontology_id: ontologyId, instance_id: instanceId, attribute, new_value: newValue }),
    });
    const maps = getInferLabelMaps();
    const r = j.data || {};
    const src = r.source || {};
    const rows = (r.impacted || []);
    let html = '<div class="p-2 rounded-lg bg-slate-800/50 text-xs mb-3">' +
      '<div class="ls-main text-[13px]"><b>变化源</b>：' + esc((maps.objName(src.object_type) || src.object_type || '') + ' · ' + (src.label || src.instance_id || '')) +
      ' 的 <b>' + esc(maps.attrName(src.object_type, attribute)) + '</b>：' +
      esc(String(src.old_value ?? '')) + ' → <b>' + esc(newValue) + '</b>' +
      (src.delta_days !== null && src.delta_days !== undefined ? '（' + (src.delta_days > 0 ? '推迟' : '提前') + ' ' + Math.abs(src.delta_days) + ' 天）' : '') + '</div>' +
      '<div class="ls-sub">' + esc(src.object_type || '') + ' · ' + esc(src.instance_id || '') + ' · ' + esc(attribute) + '</div>' +
      '</div>';
    html += '<div class="text-xs text-slate-400 mb-3">' + esc(r.explanation || '') + '</div>';
    if (!rows.length) {
      html += '<div class="text-sm text-slate-500">未发现受影响的下游实例。</div>';
    } else {
      html += '<table class="w-full text-xs border-collapse"><thead><tr class="text-slate-400">' +
        '<th class="border-b border-slate-700 p-1 text-left">受影响实例</th>' +
        '<th class="border-b border-slate-700 p-1 text-left">推断变化（需人工确认）</th>' +
        '<th class="border-b border-slate-700 p-1 text-left">推理依据</th>' +
        '</tr></thead><tbody>';
      rows.forEach(item => {
        const changes = (item.inferred_changes || []).map(c =>
          '<div class="mb-1.5">' +
          '<div>' + esc(maps.attrName(item.object_type, c.attribute)) + ': <span class="text-slate-400">' + esc(String(c.current)) + '</span> → <span class="text-amber-300">' + esc(c.inferred) + '</span>' +
          ' <span class="badge ' + (c.confidence === 'high' ? 'draft' : 'active') + '">' + (c.confidence === 'high' ? '高置信' : '中置信') + '</span></div>' +
          '<div class="ls-sub">' + esc(c.attribute) + '</div>' +
          '</div>'
        ).join('') || '<span class="text-slate-500">仅直接引用，无值级推断</span>';
        html += '<tr class="border-b border-slate-800 align-top">' +
          '<td class="p-1">' +
          '<div class="ls-main">' + esc((maps.objName(item.object_type) || item.object_type) + ' · ' + (item.label || item.instance_id)) + '</div>' +
          '<div class="ls-sub">' + esc(item.object_type || '') + ' · ' + esc(item.instance_id || '') + '</div>' +
          '</td>' +
          '<td class="p-1 text-xs">' + changes + '</td>' +
          '<td class="p-1 text-slate-400">' + esc(item.reason || '') + '</td>' +
          '</tr>';
      });
      html += '</tbody></table>';
      html += '<div class="text-xs text-slate-500 mt-2">规则：' + esc((r.rules || []).join('；')) + '</div>';
    }
    out.innerHTML = html;
  } catch (e) {
    out.innerHTML = '<div class="text-red-400 text-sm">推理失败：' + esc(e.message) + '</div>';
    toast('影响推理失败: ' + e.message, 'err');
  }
}

// ---- LLM 设置（用户级双层：我的 LLM / 平台默认） ----
let llmScope = 'user'; // 当前编辑的作用域
let llmData = null;    // 最近一次 /api/llm/settings 的 data（effective/mine/platform/is_admin）

function _llmScopeKeyStatusText(source, usingPlatform) {
  if (source === 'user') return '已配置（我的）';
  if (source === 'env') return '已配置（环境变量）';
  if (source === 'file') return '已配置（平台默认文件）';
  if (source === 'openai_env') return '已配置（OpenAI 环境变量）';
  if (source === 'openai_file') return '已配置（OpenAI 平台文件）';
  if (usingPlatform) return '未配置（跟随平台默认）';
  return '未配置';
}

function switchLlmScope(scope) {
  if (scope === 'platform' && !(llmData && llmData.is_admin)) return;
  llmScope = scope;
  $('llmScopeUser').classList.toggle('active', scope === 'user');
  $('llmScopePlatform').classList.toggle('active', scope === 'platform');
  const hint = $('llmScopeHint');
  if (scope === 'platform') {
    hint.textContent = '平台默认对所有用户生效；未单独配置「我的 LLM」的用户会使用这里。修改需要管理员权限。';
  } else {
    hint.textContent = '仅对你本人生效，优先于平台默认；留空/未填的字段自动回退到平台默认。';
  }
  loadLLMSettings();
}

async function loadLLMSettings() {
  try {
    const [settingsRes, envRes] = await Promise.all([
      api('/api/llm/settings', { projectId: null }),
      api('/api/llm/env-hints', { projectId: null })
    ]);
    llmData = settingsRes.data || {};
    const env = envRes.data || {};
    state.llmSettings = llmData.effective || {};
    // admin 才显示「平台默认」切换
    const bar = $('llmScopePlatform');
    if (bar) bar.style.display = llmData.is_admin ? '' : 'none';
    if (llmScope === 'platform' && !llmData.is_admin) llmScope = 'user';

    let src;
    if (llmScope === 'platform') {
      src = llmData.platform || { view: {}, prompts: {} };
      $('llmProvider').value = (src.view && src.view.provider) || 'openai_compatible';
      $('llmModel').value = (src.view && src.view.model) || '';
      $('llmTemperature').value = (src.view && src.view.temperature) ?? 0.2;
      $('llmTimeout').value = (src.view && src.view.timeout) ?? 120;
      $('llmMaxTokens').value = (src.view && src.view.max_tokens) ?? 4096;
      $('llmBaseUrl').value = (src.view && src.view.base_url) || env.LLM_BASE_URL || env.LLM_ENDPOINT || '';
      const keyStatus = $('llmKeyStatus');
      keyStatus.textContent = src.api_key_configured ? '已配置' : '未配置';
      keyStatus.className = 'text-xs badge ' + (src.api_key_configured ? 'active' : 'draft');
      state.llmKeyLoaded = '';
      $('llmApiKey').value = '';
      if (keyStatus.textContent.startsWith('已配置')) {
        try {
          const rev = await api('/api/llm/settings/reveal?scope=platform', { projectId: null });
          state.llmKeyLoaded = (rev.data && rev.data.api_key) || '';
          $('llmApiKey').value = state.llmKeyLoaded;
        } catch (_) { state.llmKeyLoaded = ''; }
      }
    } else {
      src = llmData.effective || {};
      $('llmProvider').value = src.provider || 'openai_compatible';
      $('llmModel').value = src.model || '';
      $('llmTemperature').value = src.temperature ?? 0.2;
      $('llmTimeout').value = src.timeout ?? 120;
      $('llmMaxTokens').value = src.max_tokens ?? 4096;
      $('llmBaseUrl').value = src.base_url || env.LLM_BASE_URL || env.LLM_ENDPOINT || '';
      const keyStatus = $('llmKeyStatus');
      const usingPlatform = src.api_key_source !== 'user' && src.api_key_source !== 'none';
      keyStatus.textContent = _llmScopeKeyStatusText(src.api_key_source, usingPlatform);
      keyStatus.className = 'text-xs badge ' + (src.api_key_source === 'none' ? 'draft' : 'active');
      // 只回显「我的」key；跟随平台默认的显示占位提示，不暴露平台 key
      state.llmKeyLoaded = '';
      $('llmApiKey').value = '';
      if (src.api_key_source === 'user') {
        try {
          const rev = await api('/api/llm/settings/reveal?scope=user', { projectId: null });
          state.llmKeyLoaded = (rev.data && rev.data.api_key) || '';
          $('llmApiKey').value = state.llmKeyLoaded;
        } catch (_) { state.llmKeyLoaded = ''; }
      } else if (src.api_key_source !== 'none') {
        $('llmApiKey').placeholder = '当前跟随平台默认 key；填值即改用我的 key';
      } else {
        $('llmApiKey').placeholder = '保持不变表示不修改';
      }
    }
    const prompts = (src && src.prompts) || {};
    $('promptOntologyGeneration').value = prompts.ontology_generation || '';
    $('promptInstanceExtraction').value = prompts.instance_extraction || '';
    $('promptReverseEngineering').value = prompts.reverse_engineering || '';
    $('promptKgConstruction').value = prompts.kg_construction || '';
    const effBase = (llmData.effective && llmData.effective.base_url) || env.LLM_BASE_URL || env.LLM_ENDPOINT || '';
    if ($('ingestLlmEndpoint')) $('ingestLlmEndpoint').value = effBase;
    if ($('ingestLlmModel')) $('ingestLlmModel').value = (llmData.effective && llmData.effective.model) || '';
  } catch (e) { toast('加载 LLM 设置失败: ' + e.message, 'err'); }
}

function toggleApiKeyVisibility() {
  const input = $('llmApiKey');
  const eye = $('apiKeyEye');
  if (input.type === 'password') {
    input.type = 'text';
    eye.textContent = '🙈';
  } else {
    input.type = 'password';
    eye.textContent = '👁';
  }
}

async function saveLLMSettings() {
  const keyVal = $('llmApiKey').value.trim();
  const keyChanged = keyVal && keyVal !== state.llmKeyLoaded;
  const payload = {
    scope: llmScope,
    provider: $('llmProvider').value,
    model: $('llmModel').value.trim(),
    base_url: $('llmBaseUrl').value.trim(),
    temperature: parseFloat($('llmTemperature').value),
    timeout: parseInt($('llmTimeout').value, 10),
    max_tokens: parseInt($('llmMaxTokens').value, 10),
    // key 仅当用户确实修改过（非空且不同于预填值）才发送；否则 null = 不修改
    api_key: keyChanged ? keyVal : null,
    prompts: {
      ontology_generation: $('promptOntologyGeneration').value,
      instance_extraction: $('promptInstanceExtraction').value,
      reverse_engineering: $('promptReverseEngineering').value,
      kg_construction: $('promptKgConstruction').value,
    }
  };
  try {
    await api('/api/llm/settings', { method: 'PUT', body: JSON.stringify(payload), projectId: null });
    await loadLLMSettings();
    toast(llmScope === 'platform' ? '平台默认 LLM 设置已保存' : '我的 LLM 设置已保存', 'ok');
  } catch (e) { toast('保存失败: ' + e.message, 'err'); }
}

async function testLLMConnection() {
  const el = $('llmTestResult');
  el.classList.remove('hidden');
  el.textContent = '测试中…';
  try {
    const keyVal = $('llmApiKey').value.trim();
    const payload = {
      scope: llmScope,
      base_url: $('llmBaseUrl').value.trim() || undefined,
      model: $('llmModel').value.trim() || undefined,
      // 用户改过 key 时用新值测（否则后端用已保存的旧 key，测的不是要保存的配置）
      api_key: (keyVal && keyVal !== state.llmKeyLoaded) ? keyVal : undefined,
      timeout: 30
    };
    const j = await api('/api/llm/test', { method: 'POST', body: JSON.stringify(payload), projectId: null });
    const d = j.data || {};
    el.textContent = d.ok
      ? '连通成功\n模型: ' + d.model + '\n延迟: ' + d.latency_ms + 'ms\nURL: ' + d.url + '\n预览: ' + (d.content_preview || '')
      : '连通失败\n' + (d.error || '');
    el.className = d.ok ? 'text-xs ok' : 'text-xs bad';
  } catch (e) {
    el.textContent = '请求失败: ' + e.message;
    el.className = 'text-xs bad';
  }
}

// ---- Action ----
const ACTION_TEMPLATES = [
  {
    name: '同步采购订单到 ERP', category: '数据同步', description: '将审批通过的采购订单推送到 ERP 系统生成正式订单。',
    target_connection: 'erp_system', invoke: { kind: 'webhook', url: 'https://erp.example.com/api/purchase-orders', method: 'POST' },
    input_map: { 'poNumber': '$.PurchaseOrder.poNumber', 'supplierCode': '$.PurchaseOrder.supplierCode', 'poQty': '$.PurchaseOrder.poQty', 'originalRequiredDate': '$.PurchaseOrder.originalRequiredDate' },
    idempotency_key: 'po::{poNumber}', confirmation: 'human_required', dry_run_supported: true
  },
  {
    name: '发送审批通知', category: '通知推送', description: '当采购计划提交审批时，向钉钉/企业微信发送待办通知。',
    target_connection: 'notify_bot', invoke: { kind: 'mcp_tool', tool: 'send_approval_notice' },
    input_map: { 'planCode': '$.PurchasePlan.planCode', 'planName': '$.PurchasePlan.planName', 'approver': '$.PurchasePlan.approver' },
    idempotency_key: 'notice::{planCode}', confirmation: 'auto', dry_run_supported: true
  },
  {
    name: '新建客户到 CRM', category: '客户管理', description: '将潜在供应商或客户信息同步到 CRM，避免销售重复录入。',
    target_connection: 'crm_saas', invoke: { kind: 'rest', url: 'https://crm.example.com/api/customers', method: 'POST' },
    input_map: { 'customerName': '$.Supplier.supplierName', 'contactPhone': '$.Supplier.contactPhone', 'certStatus': '$.Supplier.certStatus' },
    idempotency_key: 'customer::{customerName}', confirmation: 'human_required', dry_run_supported: true
  },
  {
    name: '更新库存状态', category: '库存更新', description: '根据入库单同步仓库库存数量。',
    target_connection: 'wms_system', invoke: { kind: 'webhook', url: 'https://wms.example.com/api/inventory', method: 'PUT' },
    input_map: { 'materialCode': '$.Material.materialCode', 'warehouse': '$.Inventory.warehouseCode', 'qty': '$.Inventory.qty' },
    idempotency_key: 'inv::{materialCode}::{warehouse}', confirmation: 'human_required', dry_run_supported: true
  }
];

function _actionKindLabel(kind) {
  return { mcp_tool: 'MCP Tool', webhook: 'Webhook', rest: 'REST' }[kind] || kind;
}

function _actionCategoryBadge(category) {
  const cat = category || '未分类';
  const colors = {
    '数据同步': 'text-blue-400 border-blue-500/30 bg-blue-500/10',
    '审批触发': 'text-amber-400 border-amber-500/30 bg-amber-500/10',
    '通知推送': 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10',
    '客户管理': 'text-purple-400 border-purple-500/30 bg-purple-500/10',
    '库存更新': 'text-cyan-400 border-cyan-500/30 bg-cyan-500/10'
  };
  return '<span class="badge ' + (colors[cat] || '') + '">' + esc(cat) + '</span>';
}

function _actionIcon(category) {
  const map = { '数据同步': '↔', '审批触发': '✓', '通知推送': '🔔', '客户管理': '👤', '库存更新': '📦' };
  return map[category] || '⚡';
}

async function loadActions() {
  try {
    const j = await api('/api/actions?page=1&pageSize=100');
    state.actions = j.data.items || [];
    renderActionCategoryFilter();
    renderActionList();
    renderActionTemplateCards();
    if (state.currentAction) selectAction(state.currentAction.id);
  } catch (e) { toast('加载业务动作失败: ' + e.message, 'err'); }
}

function renderActionCategoryFilter() {
  const sel = $('actionCategoryFilter');
  if (!sel) return;
  const cats = Array.from(new Set(state.actions.map(a => a.category).filter(Boolean))).sort();
  const current = sel.value;
  sel.innerHTML = '<option value="">全部分类</option>' + cats.map(c => '<option value="' + esc(c) + '">' + esc(c) + '</option>').join('');
  if (cats.includes(current)) sel.value = current;
}

function renderActionList() {
  const el = $('actionList');
  const filter = $('actionCategoryFilter')?.value || '';
  const items = filter ? state.actions.filter(a => a.category === filter) : state.actions;
  if (!items.length) {
    el.innerHTML = '<div class="text-sm text-slate-500">' + (filter ? '该分类下暂无动作' : '暂无业务动作，可从右侧模板快速创建') + '</div>';
    return;
  }
  el.innerHTML = items.map(a => {
    const active = state.currentAction && state.currentAction.id === a.id;
    return '<div class="object-card cursor-pointer ' + (active ? 'border-blue-500/60' : '') + '" onclick="selectAction(\'' + a.id + '\')">' +
      '<div class="flex justify-between items-start">' +
        '<div class="flex gap-3">' +
          '<div class="w-9 h-9 rounded-lg bg-slate-800 border border-slate-700 flex items-center justify-center text-lg">' + _actionIcon(a.category) + '</div>' +
          '<div>' +
            '<div class="font-medium">' + esc(a.name || a.action_id) + ' ' + _actionRiskBadge(a.risk_level || 'high') + '</div>' +
            '<div class="text-xs text-slate-400 mt-1">' + _actionCategoryBadge(a.category) + ' · ' + esc(_actionKindLabel(a.invoke?.kind)) + ' · ' + esc(a.target_connection || '无连接') + '</div>' +
            (a.description ? '<div class="text-xs text-slate-500 mt-1">' + esc(a.description) + '</div>' : '') +
          '</div>' +
        '</div>' +
        '<div class="flex gap-2"><button class="text-xs text-blue-400" onclick="event.stopPropagation();editAction(\'' + a.id + '\')">编辑</button>' +
        '<button class="text-xs text-red-400" onclick="event.stopPropagation();deleteAction(\'' + a.id + '\')">删除</button></div>' +
      '</div></div>';
  }).join('');
}

function renderActionTemplateCards() {
  const el = $('actionTemplateCards');
  if (!el) return;
  el.innerHTML = ACTION_TEMPLATES.map((t, i) =>
    '<div class="card p-4 text-left hover:border-blue-500/50 transition-colors">' +
      '<div class="flex items-center gap-2 mb-2"><span class="text-xl">' + _actionIcon(t.category) + '</span><span class="font-medium">' + esc(t.name) + '</span></div>' +
      '<div class="text-xs text-slate-400 mb-3">' + esc(t.description) + '</div>' +
      '<div class="flex justify-between items-center">' + _actionCategoryBadge(t.category) +
        '<button class="btn text-xs" onclick="createActionFromTemplate(' + i + ')">使用模板</button>' +
      '</div>' +
    '</div>'
  ).join('');
}

function showActionTemplates() {
  state.currentAction = null;
  state.actionToken = null;
  $('actionEditor').classList.add('hidden');
  $('actionRunner').classList.add('hidden');
  $('actionEmpty').classList.remove('hidden');
  renderActionTemplateCards();
}

function createActionFromTemplate(i) {
  const t = ACTION_TEMPLATES[i];
  if (!t) return;
  state.currentAction = null;
  state.actionToken = null;
  $('actionEditorTitle').textContent = '从模板创建业务动作';
  $('actionName').value = t.name || '';
  $('actionCategory').value = t.category || '';
  $('actionDescription').value = t.description || '';
  $('actionTarget').value = t.target_connection || '';
  $('actionInvokeKind').value = t.invoke?.kind || 'mcp_tool';
  $('actionTool').value = t.invoke?.tool || '';
  $('actionUrl').value = t.invoke?.url || '';
  $('actionMethod').value = t.invoke?.method || 'POST';
  renderActionInputMapList(t.input_map || {});
  $('actionIdempotency').value = t.idempotency_key || '';
  $('actionConfirmation').value = t.confirmation || 'human_required';
  $('actionDryRun').checked = t.dry_run_supported !== false;
  onActionKindChange();
  $('actionEditor').classList.remove('hidden');
  $('actionRunner').classList.add('hidden');
  $('actionEmpty').classList.add('hidden');
  resetActionRunner();
}

function renderActionList() {
  const el = $('actionList');
  const filter = $('actionCategoryFilter')?.value || '';
  const items = filter ? state.actions.filter(a => a.category === filter) : state.actions;
  if (!items.length) {
    el.innerHTML = '<div class="text-sm text-slate-500">' + (filter ? '该分类下暂无动作' : '暂无业务动作，可从右侧模板快速创建') + '</div>';
    return;
  }
  el.innerHTML = items.map(a => {
    const active = state.currentAction && state.currentAction.id === a.id;
    return '<div class="object-card cursor-pointer ' + (active ? 'border-blue-500/60' : '') + '" onclick="selectAction(\'' + a.id + '\')">' +
      '<div class="flex justify-between items-start">' +
        '<div class="flex gap-3">' +
          '<div class="w-9 h-9 rounded-lg bg-slate-800 border border-slate-700 flex items-center justify-center text-lg">' + _actionIcon(a.category) + '</div>' +
          '<div>' +
            '<div class="font-medium">' + esc(a.name || a.action_id) + ' ' + _actionRiskBadge(a.risk_level || 'high') + '</div>' +
            '<div class="text-xs text-slate-400 mt-1">' + _actionCategoryBadge(a.category) + ' · ' + esc(_actionKindLabel(a.invoke?.kind)) + ' · ' + esc(a.target_connection || '无连接') + '</div>' +
            (a.description ? '<div class="text-xs text-slate-500 mt-1">' + esc(a.description) + '</div>' : '') +
          '</div>' +
        '</div>' +
        '<div class="flex gap-2"><button class="text-xs text-blue-400" onclick="event.stopPropagation();editAction(\'' + a.id + '\')">编辑</button>' +
        '<button class="text-xs text-red-400" onclick="event.stopPropagation();deleteAction(\'' + a.id + '\')">删除</button></div>' +
      '</div></div>';
  }).join('');
}

function onActionKindChange() {
  const kind = $('actionInvokeKind').value;
  $('actionToolWrap').classList.toggle('hidden', kind !== 'mcp_tool');
  $('actionUrlWrap').classList.toggle('hidden', kind !== 'webhook' && kind !== 'rest');
  $('actionMethodWrap').classList.toggle('hidden', kind !== 'webhook' && kind !== 'rest');
}

// ---- V2-13 回写风险分级（M3-E） ----
const _RISK_META = {
  low:    { label: '低风险', cls: 'ok', desc: '映射门禁通过即自动回写' },
  medium: { label: '中风险', cls: 'warn', desc: 'AI 三条件评估通过自动执行，否则升级人工确认' },
  high:   { label: '高风险', cls: 'err', desc: '必须人工确认（签核标识=身份+时间戳）' },
};
function _actionRiskBadge(level) {
  const m = _RISK_META[level] || _RISK_META.high;
  return '<span class="badge ' + m.cls + '" title="' + esc(m.desc) + '">' + m.label + '</span>';
}
function _isAdminUser() {
  const me = _meUser();
  return !me || me.role === 'admin'; // dev/未启用鉴权：不限制（与后端 bypass 一致）
}
async function adjustActionRisk() {
  const a = state.currentAction;
  if (!a) return;
  if (!_isAdminUser()) { toast('调整风险等级需要平台管理员权限', 'err'); return; }
  const current = a.risk_level || 'high';
  const opts = Object.entries(_RISK_META).map(([k, v]) =>
    k === current ? k + '（当前）' : k + '（' + v.label + '）').join('\n');
  const ans = prompt('将回写风险等级调整为（输入 low / medium / high）：\n' + opts + '\n\n当前: ' + current);
  if (!ans) return;
  const next = ans.trim().toLowerCase();
  if (!['low', 'medium', 'high'].includes(next)) { toast('无效的风险等级', 'err'); return; }
  const reason = prompt('调整原因（留痕审计）：', '') || '';
  try {
    await api('/api/actions/' + a.id + '/risk-level', {
      method: 'PUT', body: JSON.stringify({ risk_level: next, reason })
    });
    toast('风险等级已调整为 ' + next, 'ok');
    await loadActions();
    selectAction(a.id);
  } catch (e) { toast('调整失败: ' + e.message, 'err'); }
}
async function runActionReject() {
  if (!state.currentAction || !state.actionToken) { toast('没有待确认的执行令牌', 'err'); return; }
  const reason = prompt('拒绝原因（将随签核标识留痕）：', '业务方未准备好') || '';
  try {
    const j = await api('/api/actions/' + state.currentAction.id + '/reject', {
      method: 'POST', body: JSON.stringify({ confirmation_token: state.actionToken, reason })
    });
    const d = j.data || {};
    state.actionToken = null;
    $('actionPendingBox').classList.add('hidden');
    $('actionResultBox').classList.remove('hidden');
    $('actionResult').innerHTML = renderActionResult(d);
    toast('回写已拒绝并留痕', 'ok');
    loadActionLogs();
  } catch (e) { toast('拒绝失败: ' + e.message, 'err'); }
}
async function replayActionLog(logId) {
  const a = state.currentAction;
  if (!a) return;
  if (!confirm('以原 payload/幂等键重放该失败场景的回写？')) return;
  try {
    const j = await api('/api/actions/' + a.id + '/logs/' + logId + '/replay', { method: 'POST' });
    const d = j.data || {};
    $('actionResultBox').classList.remove('hidden');
    $('actionResult').innerHTML = renderActionResult(d);
    toast(d.executed ? '重放回写成功' : '重放未完成（outcome=' + (d.outcome || '?') + '）', d.executed ? 'ok' : 'err');
    loadActionLogs();
  } catch (e) { toast('重放失败: ' + e.message, 'err'); }
}

function startCreateAction() {
  state.currentAction = null;
  state.actionToken = null;
  $('actionEditorTitle').textContent = '新建业务动作';
  $('actionName').value = '';
  $('actionCategory').value = '';
  $('actionDescription').value = '';
  $('actionTarget').value = '';
  $('actionInvokeKind').value = 'mcp_tool';
  $('actionTool').value = '';
  $('actionUrl').value = '';
  $('actionMethod').value = 'POST';
  renderActionInputMapList({});
  $('actionIdempotency').value = '';
  $('actionConfirmation').value = 'human_required';
  if ($('actionRiskLevel')) $('actionRiskLevel').value = 'high';
  $('actionDryRun').checked = true;
  onActionKindChange();
  $('actionEditor').classList.remove('hidden');
  $('actionRunner').classList.add('hidden');
  $('actionEmpty').classList.add('hidden');
  resetActionRunner();
}

function closeActionEditor() {
  $('actionEditor').classList.add('hidden');
  if (!state.currentAction) $('actionEmpty').classList.remove('hidden');
  else selectAction(state.currentAction.id);
}

function resetActionRunner() {
  state.actionToken = null;
  $('actionPendingBox').classList.add('hidden');
  $('actionResultBox').classList.add('hidden');
  $('actionLogsBox').classList.add('hidden');
  $('actionPlanned').textContent = '';
  $('actionToken').textContent = '';
  if ($('actionResult')) $('actionResult').innerHTML = '';
}

function selectAction(id) {
  const a = state.actions.find(x => x.id === id);
  if (!a) return;
  state.currentAction = a;
  state.actionToken = null;
  renderActionList();
  $('actionEditor').classList.add('hidden');
  $('actionRunner').classList.remove('hidden');
  $('actionEmpty').classList.add('hidden');
  renderActionRunnerHeader(a);
  resetActionRunner();
  renderActionForm(a);
  loadActionLogs();
}

function renderActionRunnerHeader(a) {
  const el = $('actionRunnerHeader');
  const riskBtn = _isAdminUser()
    ? '<button class="text-xs text-amber-400" onclick="adjustActionRisk()" title="V2-13：风险等级调整仅平台管理员，变更全程审计（防降级绕过）">调整风险等级</button>'
    : '';
  el.innerHTML =
    '<div class="flex items-start justify-between">' +
      '<div class="flex gap-3">' +
        '<div class="w-10 h-10 rounded-lg bg-slate-800 border border-slate-700 flex items-center justify-center text-xl">' + _actionIcon(a.category) + '</div>' +
        '<div>' +
          '<div class="font-medium text-base">' + esc(a.name || a.action_id) + ' ' + _actionRiskBadge(a.risk_level || 'high') + '</div>' +
          '<div class="text-xs text-slate-400 mt-1">' + _actionCategoryBadge(a.category) + ' · ' + esc(_actionKindLabel(a.invoke?.kind)) + ' · ' + esc(a.target_connection || '无连接') + '</div>' +
          (a.description ? '<div class="text-xs text-slate-500 mt-1">' + esc(a.description) + '</div>' : '') +
        '</div>' +
      '</div>' +
      '<div class="flex gap-3">' + riskBtn +
      '<button class="text-xs text-blue-400" onclick="editAction(\'' + a.id + '\')">编辑</button>' +
      '</div>' +
    '</div>';
}

function editAction(id) {
  const a = state.actions.find(x => x.id === id);
  if (!a) return;
  state.currentAction = a;
  $('actionEditorTitle').textContent = '编辑业务动作';
  $('actionName').value = a.name || '';
  $('actionCategory').value = a.category || '';
  $('actionDescription').value = a.description || '';
  $('actionTarget').value = a.target_connection || '';
  $('actionInvokeKind').value = a.invoke?.kind || 'mcp_tool';
  $('actionTool').value = a.invoke?.tool || '';
  $('actionUrl').value = a.invoke?.url || '';
  $('actionMethod').value = a.invoke?.method || 'POST';
  renderActionInputMapList(a.input_map || {});
  $('actionIdempotency').value = a.idempotency_key || '';
  $('actionConfirmation').value = a.confirmation || 'human_required';
  if ($('actionRiskLevel')) $('actionRiskLevel').value = a.risk_level || 'high';
  $('actionDryRun').checked = a.dry_run_supported !== false;
  onActionKindChange();
  $('actionEditor').classList.remove('hidden');
  $('actionRunner').classList.add('hidden');
  $('actionEmpty').classList.add('hidden');
}

function renderActionInputMapList(inputMap) {
  const container = $('actionInputMapList');
  container.innerHTML = '';
  const entries = Object.entries(inputMap || {});
  if (!entries.length) entries.push(['', '']);
  entries.forEach(([k, v], i) => {
    const row = document.createElement('div');
    row.className = 'flex gap-2 items-center';
    row.innerHTML =
      '<input class="flex-1" placeholder="外部字段名，如 customerName" value="' + esc(k) + '" data-idx="' + i + '" data-role="key" />' +
      '<input class="flex-1 font-mono text-xs" placeholder="$.对象.属性，如 $.Customer.name" value="' + esc(v) + '" data-idx="' + i + '" data-role="val" />' +
      '<button class="text-xs text-red-400" onclick="removeActionInputMapRow(this)">删除</button>';
    container.appendChild(row);
  });
}

function addActionInputMapRow() {
  const container = $('actionInputMapList');
  const i = container.children.length;
  const row = document.createElement('div');
  row.className = 'flex gap-2 items-center';
  row.innerHTML =
    '<input class="flex-1" placeholder="外部字段名" data-idx="' + i + '" data-role="key" />' +
    '<input class="flex-1 font-mono text-xs" placeholder="$.对象.属性" data-idx="' + i + '" data-role="val" />' +
    '<button class="text-xs text-red-400" onclick="removeActionInputMapRow(this)">删除</button>';
  container.appendChild(row);
}

function removeActionInputMapRow(btn) {
  const container = $('actionInputMapList');
  btn.parentElement.remove();
  Array.from(container.children).forEach((row, i) => {
    row.querySelectorAll('input').forEach(inp => inp.dataset.idx = String(i));
  });
}

function getActionInputMap() {
  const map = {};
  const container = $('actionInputMapList');
  Array.from(container.children).forEach(row => {
    const key = row.querySelector('[data-role="key"]').value.trim();
    const val = row.querySelector('[data-role="val"]').value.trim();
    if (key) map[key] = val;
  });
  return map;
}

async function saveAction() {
  const kind = $('actionInvokeKind').value;
  const invoke = { kind };
  if (kind === 'mcp_tool') invoke.tool = $('actionTool').value.trim();
  else { invoke.url = $('actionUrl').value.trim(); invoke.method = $('actionMethod').value; }
  const name = $('actionName').value.trim();
  if (!name) { toast('请填写动作名称', 'err'); return; }
  const payload = {
    name,
    category: $('actionCategory').value || undefined,
    description: $('actionDescription').value.trim() || undefined,
    target_connection: $('actionTarget').value.trim(),
    invoke,
    input_map: getActionInputMap(),
    idempotency_key: $('actionIdempotency').value.trim(),
    confirmation: $('actionConfirmation').value,
    risk_level: $('actionRiskLevel') ? $('actionRiskLevel').value : 'high',
    dry_run_supported: $('actionDryRun').checked,
  };
  try {
    if (state.currentAction) {
      await api('/api/actions/' + state.currentAction.id, { method: 'PUT', body: JSON.stringify(payload) });
      toast('业务动作已更新', 'ok');
    } else {
      await api('/api/actions', { method: 'POST', body: JSON.stringify(payload) });
      toast('业务动作已创建', 'ok');
    }
    await loadActions();
  } catch (e) { toast('保存失败: ' + e.message, 'err'); }
}

async function deleteAction(id) {
  if (!confirm('确认删除该业务动作？')) return;
  try {
    await api('/api/actions/' + id, { method: 'DELETE' });
    if (state.currentAction && state.currentAction.id === id) {
      state.currentAction = null;
      $('actionEditor').classList.add('hidden');
      $('actionRunner').classList.add('hidden');
      $('actionEmpty').classList.remove('hidden');
    }
    await loadActions();
  } catch (e) { toast('删除失败: ' + e.message, 'err'); }
}

function renderActionForm(a) {
  const container = $('actionForm');
  container.innerHTML = '';
  const groups = {};
  Object.entries(a.input_map || {}).forEach(([key, path]) => {
    const parts = path.replace(/^\$\./, '').split('.');
    const obj = parts.length > 1 ? parts[0] : '';
    const attr = parts.length > 1 ? parts.slice(1).join('.') : parts[0];
    if (!groups[obj]) groups[obj] = [];
    groups[obj].push({ key, obj, attr, path });
  });

  Object.keys(groups).sort().forEach(objName => {
    const fields = groups[objName];
    const wrap = document.createElement('div');
    wrap.className = 'p-3 rounded-lg border border-slate-700/50 bg-slate-800/30';
    const title = objName || '通用参数';
    let html = '<div class="text-xs font-medium text-slate-300 mb-2">' + esc(title) + '</div><div class="grid grid-cols-1 md:grid-cols-2 gap-3">';
    html += fields.map(f =>
      '<div><label class="text-xs text-slate-400">' + esc(f.key) + '</label>' +
      '<input class="w-full action-form-input" data-path="' + esc(f.path) + '" placeholder="' + esc(f.path) + '" /></div>'
    ).join('');
    html += '</div>';
    wrap.innerHTML = html;
    container.appendChild(wrap);
  });

  if (!Object.keys(groups).length) {
    container.innerHTML = '<div class="text-sm text-slate-500">该动作没有定义输入字段，可直接执行。</div>';
  }
}

function gatherActionFormInput() {
  const result = {};
  document.querySelectorAll('.action-form-input').forEach(inp => {
    const path = inp.dataset.path;
    const parts = path.replace(/^\$\./, '').split('.');
    let cur = result;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]]) cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = inp.value;
  });
  return result;
}

const _OUTCOME_META = {
  success: { label: '回写成功', cls: 'ok' },
  simulated: { label: '回写成功（展示模式模拟）', cls: 'ok' },
  idempotency_hit: { label: '幂等命中（已生效，未重复回写）', cls: 'ok' },
  failed: { label: '回写失败（可重放）', cls: 'err' },
  gate_failed: { label: '映射门禁失败（未回写）', cls: 'err' },
  cancelled: { label: '回写已取消', cls: 'warn' },
  circuit_open: { label: '熔断开启（快速失败，未回写）', cls: 'warn' },
  awaiting_confirmation: { label: '待人工确认', cls: 'warn' },
  escalated_to_human: { label: 'AI 评估未通过，已升级人工确认', cls: 'warn' },
};
function renderActionResult(d) {
  const om = _OUTCOME_META[d.outcome] || null;
  const success = om ? om.cls === 'ok' : (d.executed ? true : (d.dry_run ? null : false));
  const statusText = om ? om.label : (d.dry_run ? 'Dry Run 预览' : (d.executed ? '执行成功' : '未执行'));
  const border = success === true ? 'border-emerald-600/40 bg-emerald-900/20' : (success === false ? 'border-red-600/40 bg-red-900/10' : 'border-slate-700/50 bg-slate-800/30');
  let html = '<div class="p-3 rounded-lg border ' + border + '">';
  html += '<div class="flex items-center gap-2 mb-2 flex-wrap">';
  html += '<span class="badge ' + (om ? om.cls : (d.dry_run ? 'text-slate-400' : (success ? 'ok' : 'err'))) + '">' + statusText + '</span>';
  if (d.risk_level) html += _actionRiskBadge(d.risk_level);
  if (d.auto_executed) html += '<span class="badge ok">自动回写</span>';
  if (d.escalated) html += '<span class="badge warn">已升级人工</span>';
  if (d.idempotency_key) html += '<span class="text-xs text-slate-500">幂等键: ' + esc(d.idempotency_key) + '</span>';
  html += '</div>';
  // V2-13：映射门禁预览/失败原因
  if (d.gate && Array.isArray(d.gate.failures)) {
    html += '<div class="text-xs mb-2 ' + (d.gate.passed ? 'text-slate-500' : 'text-red-400') + '">映射门禁：' +
      (d.gate.passed ? '通过' : '未通过 → ' + d.gate.failures.map(esc).join('；')) + '</div>';
  }
  if (d.gate_failures && d.gate_failures.length) {
    html += '<div class="text-xs mb-2 text-red-400">门禁失败原因（未回写，已留痕）：' + d.gate_failures.map(esc).join('；') + '</div>';
  }
  // V2-13：AI 三条件评估报告（中危）
  if (d.evaluation) {
    const ev = d.evaluation;
    const condLabels = { no_unexpected_external_impact: '无预期外外部影响', atomicity: '原子性', completeness: '完整性' };
    const condHtml = Object.entries(condLabels).map(([k, lab]) => {
      const v = ev.conditions ? ev.conditions[k] : null;
      const t = v === true ? '<span class="ok">通过</span>' : (v === false ? '<span class="text-red-400">不通过</span>' : '<span class="text-slate-500">无法判定</span>');
      return '<div>' + esc(lab) + '：' + t + '</div>';
    }).join('');
    const verdict = { pass: '<span class="ok">通过 → 自动执行</span>', fail: '<span class="text-red-400">不通过 → 升级人工</span>', undecidable: '<span class="warn">无法判定 → 升级人工（失败≠通过）</span>' }[ev.verdict] || esc(ev.verdict);
    html += '<div class="text-xs mb-2 p-2 rounded border border-slate-700/50 bg-slate-800/40">' +
      '<div class="mb-1 text-slate-300">AI 三条件评估报告（' + esc(ev.source || '') + (ev.model ? ' / ' + esc(ev.model) : '') + '）：结论 ' + verdict + '</div>' +
      condHtml +
      (ev.rationale ? '<div class="text-slate-500 mt-1">依据：' + esc(ev.rationale) + '</div>' : '') +
      (ev.error ? '<div class="text-amber-400 mt-1">' + esc(ev.error) + '</div>' : '') +
      '</div>';
  }
  // V2-13：签核标识（身份+时间戳）
  if (d.signer) {
    html += '<div class="text-xs text-slate-400 mb-2">签核标识：' + esc(d.signer.username || '?') +
      (d.signer.role ? '（' + esc(d.signer.role) + '）' : '') + ' @ ' + esc(d.signer.signed_at || '') + '</div>';
  }
  if (d.cancel_reason) {
    html += '<div class="text-xs text-amber-400 mb-2">取消原因：' +
      (d.cancel_reason === 'confirmation_timeout' ? '确认超时（TTL 内未完成确认）' : (d.cancel_reason === 'rejected' ? '人工拒绝' : esc(d.cancel_reason))) +
      (d.reject_reason ? '：' + esc(d.reject_reason) : '') + '</div>';
  }
  if (d.identity && d.identity !== 'not_applicable' && d.identity !== 'none') {
    html += '<div class="text-xs text-slate-500 mb-2">回写身份：' + (d.identity === 'mapped' ? '身份联邦映射身份（M2-B）' : esc(d.identity)) + '</div>';
  }
  if (d.circuit_open) {
    html += '<div class="text-xs text-amber-400 mb-2">熔断开启，约 ' + esc(d.retry_after ?? '?') + 's 后自动重试（期间快速失败，已产生熔断告警）</div>';
  }
  if (d.planned_payload) {
    html += '<div class="text-xs text-slate-400 mb-1">计划发送给外部系统的数据</div>';
    html += '<pre class="text-xs mb-3">' + esc(JSON.stringify(d.planned_payload, null, 2)) + '</pre>';
  }
  if (d.external_response) {
    html += '<div class="text-xs text-slate-400 mb-1">外部系统响应</div>';
    html += '<pre class="text-xs">' + esc(JSON.stringify(d.external_response, null, 2)) + '</pre>';
  }
  html += '</div>';
  return html;
}

async function runActionDry() {
  if (!state.currentAction) return;
  const input = gatherActionFormInput();
  try {
    const j = await api('/api/actions/' + state.currentAction.id + '/execute', {
      method: 'POST', body: JSON.stringify({ input, dry_run: true })
    });
    const d = j.data || {};
    $('actionPendingBox').classList.remove('hidden');
    $('actionResultBox').classList.remove('hidden');
    $('actionToken').textContent = '';
    $('actionPlanned').textContent = JSON.stringify(d.planned_payload || {}, null, 2);
    $('actionResult').innerHTML = renderActionResult(d);
  } catch (e) { toast('Dry Run 失败: ' + e.message, 'err'); }
}

async function runActionExecute() {
  if (!state.currentAction) return;
  const input = gatherActionFormInput();
  try {
    const j = await api('/api/actions/' + state.currentAction.id + '/execute', {
      method: 'POST', body: JSON.stringify({ input, dry_run: false })
    });
    const d = j.data || {};
    state.actionToken = d.confirmation_token || null;
    $('actionPendingBox').classList.remove('hidden');
    $('actionResultBox').classList.remove('hidden');
    if (state.actionToken) {
      $('actionToken').textContent = '令牌: ' + state.actionToken.slice(0, 16) + '…';
      $('actionPlanned').textContent = JSON.stringify(d.planned_payload || {}, null, 2);
      toast('执行计划已生成，请确认后回写', 'ok');
    } else {
      $('actionToken').textContent = '已直接返回（dry-run 或 confirmation=auto）';
      $('actionPlanned').textContent = JSON.stringify(d.planned_payload || {}, null, 2);
    }
    $('actionResult').innerHTML = renderActionResult(d);
  } catch (e) { toast('触发失败: ' + e.message, 'err'); }
}

async function runActionConfirm() {
  if (!state.currentAction || !state.actionToken) {
    toast('没有待确认的执行令牌', 'err'); return;
  }
  try {
    const j = await api('/api/actions/' + state.currentAction.id + '/confirm', {
      method: 'POST', body: JSON.stringify({ confirmation_token: state.actionToken })
    });
    const d = j.data || {};
    state.actionToken = null;
    $('actionPendingBox').classList.add('hidden');
    $('actionResultBox').classList.remove('hidden');
    $('actionResult').innerHTML = renderActionResult(d);
    toast(d.executed ? '回写成功' : '回写未完成', d.executed ? 'ok' : 'err');
    loadActionLogs();
  } catch (e) { toast('确认失败: ' + e.message, 'err'); }
}

async function loadActionLogs() {
  if (!state.currentAction) return;
  try {
    const j = await api('/api/actions/' + state.currentAction.id + '/logs?page=1&pageSize=20');
    const items = j.data.items || [];
    $('actionLogsBox').classList.toggle('hidden', items.length === 0);
    $('actionLogs').innerHTML = items.length ? items.map(l => {
      const ok = l.executed !== false;
      return '<div class="p-2 rounded border border-slate-700/50 text-xs">' +
        '<div class="flex justify-between"><span class="' + (ok ? 'ok' : 'text-red-400') + '">' + (ok ? '成功' : '失败') + '</span>' +
        '<span class="text-slate-500">' + esc(l.executed_at || l.created_at || '') + '</span></div>' +
        '<div class="text-slate-400 mt-1">' + esc(JSON.stringify(l.external_response || {}).slice(0, 240)) + '</div></div>';
    }).join('') : '<div class="text-xs text-slate-500">暂无日志</div>';
  } catch (e) { /* logs 接口不存在时静默 */ }
}

// ---- global error capture ----
window.addEventListener('error', e => {
  clientLog('error', 'window error', { message: e.message, filename: e.filename, lineno: e.lineno, colno: e.colno, stack: e.error?.stack });
});
window.addEventListener('unhandledrejection', e => {
  clientLog('error', 'unhandled rejection', { message: e.reason?.message || String(e.reason), stack: e.reason?.stack });
});

// ---- 主题切换（浅色/深色：默认深色；localStorage key lattice_theme 持久化；head 预绘脚本防闪屏；图标显示当前主题） ----
function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}
function syncThemeButtons() {
  const light = currentTheme() === 'light';
  document.querySelectorAll('[data-theme-toggle]').forEach(btn => {
    const sun = btn.querySelector('.icon-sun');
    const moon = btn.querySelector('.icon-moon');
    if (sun) sun.style.display = light ? 'block' : 'none';
    if (moon) moon.style.display = light ? 'none' : 'block';
    const label = light ? '切换为深色主题' : '切换为浅色主题';
    btn.title = label;
    btn.setAttribute('aria-label', label);
  });
}
function toggleTheme() {
  const next = currentTheme() === 'light' ? 'dark' : 'light';
  if (next === 'light') document.documentElement.setAttribute('data-theme', 'light');
  else document.documentElement.removeAttribute('data-theme');
  try { localStorage.setItem('lattice_theme', next); } catch (e) {}
  syncThemeButtons();
}

// ---- init ----
let _booted = false;
async function bootApp() {
  if (_booted) return;
  _booted = true;
  clientLog('info', 'app boot');
  // 推理页业务影响推理：两行式下拉（主行语义 label，次行小字 id）
  impactInstanceLS = bindLabeledSelect({
    boxId: 'impactInstanceBox', triggerId: 'impactInstanceTrigger', panelId: 'impactInstancePanel',
    hiddenId: 'impactInstance', emptyText: '-- 选择实例 --',
    onChange: () => onImpactInstanceChange(),
  });
  impactAttributeLS = bindLabeledSelect({
    boxId: 'impactAttributeBox', triggerId: 'impactAttributeTrigger', panelId: 'impactAttributePanel',
    hiddenId: 'impactAttribute', emptyText: '-- 选择属性 --',
    onChange: () => loadImpactPreview(),
  });
  checkHealth();
  await loadProjects();
  if (!state.projects.length) {
    // 自动创建默认项目，保证向后兼容
    try { await createProject('默认项目'); } catch (e) { /* ignore */ }
    await loadProjects();
  }
  switchTab('home');
  showOnboardingWizard();  // GAP-08：首次进入（未关闭过）自动展开五步向导
  refreshTaskPanel();      // GAP-11：启动即拉取当前项目后台任务（跨页面刷新续显）
  setInterval(checkHealth, 10000);
}

// V2-05：先校验会话再加载业务页面；未登录只呈现登录页
(async function init() {
  clientLog('info', 'app init');
  syncThemeButtons();
  await loadSession();
})();

// ===================== 数据字典（M1-A / V2-01：词条 + 联邦查询 + 审计） =====================
let dictTerms = [];
let dictFmSrc = [];
let dictEditingId = null;

async function loadDictionary() {
  try { await loadConnections(); } catch (e) { /* 连接下拉可留空 */ }
  try {
    const [termsJ, fmJ] = await Promise.all([
      api('/api/dictionary/terms'),
      api('/api/dictionary/field-map-sources').catch(() => ({ data: { items: [] } }))
    ]);
    dictTerms = termsJ.data.items || [];
    dictFmSrc = fmJ.data.items || [];
    renderDictTerms();
    renderDictFmSources();
    loadDictAudit();
  } catch (e) { console.warn('loadDictionary', e); }
  loadMappingTemplates();
}

// ---- HF-14②：映射模板管理（查看 / 编辑 / 删除；套用在导入页） ----
let dictTpls = [];

async function loadMappingTemplates() {
  const body = $('dictTplBody');
  if (!body) return;
  try {
    const j = await api('/api/ingest/mapping-templates');
    dictTpls = j.data.items || [];
  } catch (e) {
    dictTpls = [];
    body.innerHTML = '<div class="text-slate-500">模板加载失败: ' + esc(e.message) + '</div>';
    return;
  }
  renderDictTpls();
}

function renderDictTpls() {
  const body = $('dictTplBody');
  if (!body) return;
  if (!dictTpls.length) {
    body.innerHTML = '<div class="text-slate-500">暂无模板。在「导入」页完成一次带字段映射的导入并审批入库后，field_map 会自动沉淀为模板。</div>';
    return;
  }
  body.innerHTML = '<table class="w-full text-xs border-collapse">' +
    '<thead><tr class="text-slate-400"><th class="border-b border-slate-700 p-1 text-left">来源</th>' +
    '<th class="border-b border-slate-700 p-1 text-left">对象类型</th>' +
    '<th class="border-b border-slate-700 p-1 text-left">字段数 / 使用</th>' +
    '<th class="border-b border-slate-700 p-1 text-left w-28">操作</th></tr></thead><tbody>' +
    dictTpls.map(t =>
      '<tr class="border-b border-slate-700/40 hover:bg-slate-800/30 align-top">' +
      '<td class="p-1.5 font-mono">' + esc(t.source_ref || t.id.slice(0, 8)) + '</td>' +
      '<td class="p-1.5">' + esc(t.object_type || '-') + '</td>' +
      '<td class="p-1.5">' + Object.keys(t.field_map || {}).length + ' / ' + (t.use_count || 0) + ' 次</td>' +
      '<td class="p-1.5 whitespace-nowrap">' +
        '<button class="btn secondary" style="padding:2px 8px;font-size:12px" onclick="openDictTplEditor(\'' + t.id + '\')">编辑</button> ' +
        '<button class="btn danger" style="padding:2px 8px;font-size:12px" onclick="deleteDictTpl(\'' + t.id + '\')">删除</button>' +
      '</td></tr>').join('') + '</tbody></table>';
}

function openDictTplEditor(tid) {
  const t = dictTpls.find(x => x.id === tid);
  const box = $('dictTplEditor');
  if (!t || !box) return;
  box.classList.remove('hidden');
  box.innerHTML =
    '<div class="text-xs text-slate-400 mb-1">编辑模板：' + esc(t.source_ref || t.id) +
    ' → ' + esc(t.object_type || '-') + '（JSON 对象：{源表头: 属性id}）</div>' +
    '<textarea id="dictTplFm" rows="6" class="w-full font-mono text-xs">' +
    esc(JSON.stringify(t.field_map, null, 2)) + '</textarea>' +
    '<div class="flex gap-2 mt-2"><button class="btn" style="padding:2px 10px;font-size:12px" onclick="saveDictTpl(\'' + t.id + '\')">保存</button>' +
    '<button class="btn secondary" style="padding:2px 10px;font-size:12px" onclick="closeDictTplEditor()">取消</button></div>';
}

function closeDictTplEditor() {
  const box = $('dictTplEditor');
  if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
}

async function saveDictTpl(tid) {
  let fm;
  try { fm = JSON.parse($('dictTplFm').value || '{}'); } catch (e) { return toast('field_map JSON 解析失败: ' + e.message, 'err'); }
  if (!fm || typeof fm !== 'object' || Array.isArray(fm) || !Object.keys(fm).length) {
    return toast('field_map 必须是非空 JSON 对象', 'err');
  }
  try {
    await api('/api/ingest/mapping-templates/' + tid, { method: 'PUT', body: JSON.stringify({ field_map: fm }) });
    toast('映射模板已保存', 'ok');
    closeDictTplEditor();
    loadMappingTemplates();
  } catch (e) { toast('保存失败: ' + e.message, 'err'); }
}

async function deleteDictTpl(tid) {
  if (!confirm('删除该映射模板？（不影响已入库实例与能力，仅清除可复用的 field_map 沉淀）')) return;
  try {
    await api('/api/ingest/mapping-templates/' + tid, { method: 'DELETE' });
    toast('映射模板已删除', 'ok');
    loadMappingTemplates();
  } catch (e) { toast('删除失败: ' + e.message, 'err'); }
}

function dictConnOpts(selectedId) {
  const conns = (typeof connList !== 'undefined' && connList.length)
    ? connList
    : [];
  return '<option value="">-- 不指定 --</option>' + conns.map(c =>
    '<option value="' + esc(c.connection_id) + '"' + (c.connection_id === selectedId ? ' selected' : '') + '>' +
    esc(c.display_name) + '（' + esc((c.connection_id || '').slice(0, 10)) + '）</option>'
  ).join('');
}

function renderDictTerms() {
  const tb = $('dictTermsBody');
  if (!tb) return;
  if (!dictTerms.length) {
    tb.innerHTML = '<tr><td colspan="6" class="p-3 text-center text-slate-500">暂无词条。点右上「＋ 新建词条」，或到「MCP」页建好连接后在词条表单里绑定各系统字段。</td></tr>';
    return;
  }
  tb.innerHTML = dictTerms.map(t => {
    const bindings = Object.entries(t.system_bindings || {})
      .map(([cid, f]) => '<div>' + esc(dictConnName(cid)) + '：<span class="font-mono">' + esc(f) + '</span></div>').join('')
      || '<span class="text-slate-600">未绑定</span>';
    return '<tr class="border-b border-slate-700/40 hover:bg-slate-800/30 align-top">' +
      '<td class="p-1.5 font-medium">' + esc(t.canonical) + '</td>' +
      '<td class="p-1.5">' + esc(t.object_type || '-') + ' / <span class="font-mono text-slate-400">' + esc(t.property_id || '-') + '</span></td>' +
      '<td class="p-1.5">' + (((t.synonyms || []).map(s => '<span class="badge text-slate-400 mr-1">' + esc(s) + '</span>').join('')) || '<span class="text-slate-600">-</span>') + '</td>' +
      '<td class="p-1.5">' + bindings + '</td>' +
      '<td class="p-1.5">' + (t.authoritative_source ? esc(dictConnName(t.authoritative_source)) : '<span class="text-slate-600">-</span>') + '</td>' +
      '<td class="p-1.5 whitespace-nowrap">' +
        '<button class="btn secondary" style="padding:2px 8px;font-size:12px" onclick="openDictTermEditor(\'' + t.id + '\')">编辑</button> ' +
        '<button class="btn danger" style="padding:2px 8px;font-size:12px" onclick="deleteDictTerm(\'' + t.id + '\')">删除</button>' +
      '</td></tr>';
  }).join('');
}

function dictConnName(cid) {
  const c = (typeof connList !== 'undefined' ? connList : []).find(x => x.connection_id === cid);
  return (c && c.display_name) || cid;
}

async function openDictTermEditor(id) {
  dictEditingId = id || null;
  try { await loadConnections(); } catch (e) { /* 连接下拉可留空 */ }
  const t = dictTerms.find(x => x.id === id) || null;
  const box = $('dictTermEditor');
  box.classList.remove('hidden');
  const bindings = (t && t.system_bindings) || {};
  box.innerHTML =
    '<div class="grid grid-cols-12 gap-2 text-sm">' +
      '<div class="col-span-3"><label class="text-xs text-slate-400">规范术语 *</label><input id="dictTCan" class="w-full" value="' + esc((t && t.canonical) || '') + '" placeholder="如：PN码"></div>' +
      '<div class="col-span-3"><label class="text-xs text-slate-400">对应对象</label><input id="dictTObj" class="w-full" value="' + esc((t && t.object_type) || '') + '" placeholder="如：Product"></div>' +
      '<div class="col-span-3"><label class="text-xs text-slate-400">对应属性</label><input id="dictTProp" class="w-full font-mono text-xs" value="' + esc((t && t.property_id) || '') + '" placeholder="如：pn"></div>' +
      '<div class="col-span-3"><label class="text-xs text-slate-400">同义词（逗号分隔）</label><input id="dictTSyn" class="w-full" value="' + esc(((t && t.synonyms) || []).join(', ')) + '" placeholder="如：PN号, PN"></div>' +
      '<div class="col-span-12">' +
        '<label class="text-xs text-slate-400">系统绑定（系统 → 该系统里的键字段名）</label>' +
        '<div id="dictTBindings" class="space-y-1"></div>' +
        '<button class="btn secondary mt-1" style="padding:2px 8px;font-size:12px" type="button" onclick="addDictBindingRow()">＋ 绑定一个系统</button>' +
      '</div>' +
      '<div class="col-span-6"><label class="text-xs text-slate-400">权威来源（冲突时取该系统的值）</label><select id="dictTAuth" class="w-full">' + dictConnOpts((t && t.authoritative_source) || '') + '</select></div>' +
      '<div class="col-span-6 flex items-end gap-2">' +
        '<button class="btn" type="button" onclick="saveDictTerm()">保存</button>' +
        '<button class="btn secondary" type="button" onclick="closeDictTermEditor()">取消</button>' +
      '</div>' +
    '</div>';
  const bindBox = $('dictTBindings');
  if (!Object.keys(bindings).length) {
    bindBox.innerHTML = '<div class="text-xs text-slate-500">尚未绑定任何系统（未绑定的系统查询时会显式列入未覆盖）。</div>';
  } else {
    Object.entries(bindings).forEach(([cid, f]) => addDictBindingRow(cid, f));
  }
}

function addDictBindingRow(cid, field) {
  const box = $('dictTBindings');
  if (!box) return;
  const note = box.querySelector('.text-slate-500');
  if (note) note.remove();
  const row = document.createElement('div');
  row.className = 'dict-bind-row grid grid-cols-12 gap-2 items-center';
  row.innerHTML =
    '<select class="col-span-7 dict-bind-conn w-full">' + dictConnOpts(cid || '') + '</select>' +
    '<input class="col-span-4 dict-bind-field w-full font-mono text-xs" value="' + esc(field || '') + '" placeholder="该系统中的键字段名，如 PN / PN码 / PN_Num">' +
    '<button class="col-span-1 btn danger" style="padding:2px 6px;font-size:12px" type="button" onclick="this.closest(\'.dict-bind-row\').remove()">×</button>';
  box.appendChild(row);
}

function closeDictTermEditor() {
  dictEditingId = null;
  $('dictTermEditor').classList.add('hidden');
  $('dictTermEditor').innerHTML = '';
}

async function saveDictTerm() {
  const bindings = {};
  document.querySelectorAll('.dict-bind-row').forEach(r => {
    const cid = r.querySelector('.dict-bind-conn').value;
    const f = (r.querySelector('.dict-bind-field').value || '').trim();
    if (cid && f) bindings[cid] = f;
  });
  const body = {
    canonical: ($('dictTCan').value || '').trim(),
    object_type: ($('dictTObj').value || '').trim(),
    property_id: ($('dictTProp').value || '').trim(),
    synonyms: ($('dictTSyn').value || '').split(/[,，]/).map(s => s.trim()).filter(Boolean),
    system_bindings: bindings,
    authoritative_source: $('dictTAuth').value || null
  };
  if (!body.canonical) return toast('规范术语不能为空', 'err');
  try {
    if (dictEditingId) {
      await api('/api/dictionary/terms/' + dictEditingId, { method: 'PUT', body: JSON.stringify(body) });
    } else {
      await api('/api/dictionary/terms', { method: 'POST', body: JSON.stringify(body) });
    }
    closeDictTermEditor();
    toast('词条已保存', 'ok');
    loadDictionary();
  } catch (e) { toast('保存失败: ' + e.message, 'err'); }
}

async function deleteDictTerm(id) {
  if (!confirm('确认删除该词条？')) return;
  try {
    await api('/api/dictionary/terms/' + id, { method: 'DELETE' });
    toast('已删除', 'ok');
    loadDictionary();
  } catch (e) { toast('删除失败: ' + e.message, 'err'); }
}

// ---- 联邦查询 ----
async function dictLookup(dryRun, confirmCost) {
  const term = ($('dictLookupTerm').value || '').trim();
  if (!term) return toast('请输入词条或同义词', 'err');
  const body = {
    term,
    value: ($('dictLookupValue').value || '').trim(),
    systems: ($('dictLookupSystems').value || '').trim(),
    limit: parseInt($('dictLookupLimit').value || '50', 10) || 50,
    dry_run: !!dryRun,
    confirm_cost: !!confirmCost
  };
  const box = $('dictResult');
  box.innerHTML = '<div class="text-xs text-slate-400">查询中…</div>';
  $('dictConfirmBtn').classList.add('hidden');
  try {
    const j = await api('/api/dictionary/term-lookup', { method: 'POST', body: JSON.stringify(body) });
    renderDictResult(j.data || {});
  } catch (e) {
    box.innerHTML = '<div class="text-xs text-rose-400">查询失败: ' + esc(e.message) + '</div>';
  }
}

function renderDictResult(res) {
  const box = $('dictResult');
  const statusLabel = {
    ok: '成功', preview: '成本预览（未执行）', needs_disambiguation: '歧义待确认',
    term_not_found: '词条未匹配', cost_confirmation_required: '成本待确认', error: '失败'
  }[res.status] || res.status;
  const statusCls = { ok: 'ok', preview: 'text-amber-300', needs_disambiguation: 'text-amber-300',
    cost_confirmation_required: 'text-amber-300', term_not_found: 'text-rose-400', error: 'text-rose-400' }[res.status] || 'text-slate-400';
  let html = '<div class="flex items-center gap-2 mb-2">' +
    '<span class="badge ' + statusCls + '">' + esc(statusLabel) + '（' + esc(res.status) + '）</span>' +
    (res.cost_ms != null ? '<span class="text-xs text-slate-500">耗时 ' + res.cost_ms + ' ms</span>' : '') +
    '</div>';
  if (res.hint) html += '<div class="text-xs text-amber-300 mb-2">' + esc(res.hint) + '</div>';
  if (res.error) html += '<div class="text-xs text-rose-400 mb-2 whitespace-pre-wrap">' + esc(res.error) + '</div>';

  // 歧义候选
  if (res.status === 'needs_disambiguation' && (res.candidates || []).length) {
    html += '<div class="mb-3"><div class="text-xs text-slate-400 mb-1">候选词条（人工选择，可将所选晋升为同义词后再查）：</div>' +
      res.candidates.map(c =>
        '<div class="mb-1 border border-slate-700/60 rounded px-2 py-1 text-xs">' +
        '<span class="font-medium">' + esc(c.canonical) + '</span> ' +
        '<span class="text-slate-500">置信度 ' + (c.confidence == null ? '-' : c.confidence.toFixed(3)) + '</span>' +
        (c.synonyms && c.synonyms.length ? ' <span class="text-slate-500">同义词: ' + c.synonyms.map(esc).join(', ') + '</span>' : '') +
        '</div>').join('') + '</div>';
  }

  // 成本预览/确认
  if (res.cost_estimate) {
    const ce = res.cost_estimate;
    html += '<div class="mb-3"><div class="text-xs text-slate-400 mb-1">成本估算（needs_confirm=' + (ce.needs_confirm ? '是' : '否') + '）</div>' +
      '<table class="w-full text-xs border-collapse mb-1"><thead><tr class="text-slate-500">' +
      '<th class="border-b border-slate-700 p-1 text-left">系统</th><th class="border-b border-slate-700 p-1 text-left">拉取模式</th><th class="border-b border-slate-700 p-1 text-right">预估行数</th></tr></thead><tbody>' +
      Object.entries(ce.systems || {}).map(([sid, s]) =>
        '<tr class="border-b border-slate-700/40"><td class="p-1">' + esc(dictConnName(sid)) + '</td>' +
        '<td class="p-1">' + esc(s.fetch_mode || 'paged') + (s.fetch_limit ? '（上限 ' + s.fetch_limit + '）' : '') + '</td>' +
        '<td class="p-1 text-right">' + (s.est_rows != null ? s.est_rows : '-') + '</td></tr>').join('') +
      '</tbody></table>' +
      (ce.total_est_rows != null ? '<div class="text-xs text-slate-500">合计预估 ' + ce.total_est_rows + ' 行</div>' : '') +
      '</div>';
    if (res.status === 'cost_confirmation_required') $('dictConfirmBtn').classList.remove('hidden');
  }

  // 未覆盖系统
  if ((res.uncovered || []).length) {
    html += '<div class="text-xs text-amber-300 mb-2">未覆盖系统（显式列出，不隐藏）：' +
      res.uncovered.map(sid => esc(dictConnName(sid))).join('、') + '</div>';
  }

  // 各系统明细
  if (res.per_system && Object.keys(res.per_system).length) {
    html += '<div class="mb-3"><div class="text-xs text-slate-400 mb-1">各系统明细</div>' +
      '<table class="w-full text-xs border-collapse"><thead><tr class="text-slate-500">' +
      '<th class="border-b border-slate-700 p-1 text-left">系统</th><th class="border-b border-slate-700 p-1 text-left">状态</th>' +
      '<th class="border-b border-slate-700 p-1 text-right">行数</th><th class="border-b border-slate-700 p-1 text-left">模式</th>' +
      '<th class="border-b border-slate-700 p-1 text-right">耗时(ms)</th><th class="border-b border-slate-700 p-1 text-left">错误</th></tr></thead><tbody>' +
      Object.entries(res.per_system).map(([sid, s]) =>
        '<tr class="border-b border-slate-700/40"><td class="p-1">' + esc(dictConnName(sid)) + '</td>' +
        '<td class="p-1 ' + (s.status === 'ok' ? 'text-emerald-400' : 'text-rose-400') + '">' + esc(s.status) + (s.code ? '（' + esc(s.code) + '）' : '') + '</td>' +
        '<td class="p-1 text-right">' + (s.row_count != null ? s.row_count : '-') + '</td>' +
        '<td class="p-1">' + esc(s.fetch_mode || '-') + (s.truncated ? '（截断）' : '') + '</td>' +
        '<td class="p-1 text-right">' + (s.latency_ms != null ? s.latency_ms : '-') + '</td>' +
        '<td class="p-1 text-rose-400 break-all">' + esc(s.error || '') + '</td></tr>').join('') +
      '</tbody></table></div>';
  }

  // 合并结果
  if ((res.merged || []).length) {
    html += '<div class="mb-1"><div class="text-xs text-slate-400 mb-1">合并结果（' + res.merged.length + ' 条；同 key 值冲突并存并带来源标记，权威来源取权威值）</div>' +
      '<div class="overflow-x-auto"><table class="w-full text-xs border-collapse"><thead><tr class="text-slate-500">' +
      '<th class="border-b border-slate-700 p-1 text-left">属性</th><th class="border-b border-slate-700 p-1 text-left">值</th>' +
      '<th class="border-b border-slate-700 p-1 text-left">冲突</th><th class="border-b border-slate-700 p-1 text-left">来源</th></tr></thead><tbody>' +
      res.merged.map(m => Object.entries(m.fields || {}).map(([prop, f]) => {
        // V2-11 TP-11-02/EP-11-03：schema 漂移字段显式标记（不静默放行、不当作有效旧值）
        const marks = (f.drift_marks || []).map(mk =>
          '<div class="text-amber-300 text-[11px] mt-0.5" title="' + esc(mk.message || '') + '">[漂移] ' + esc(mk.connection) + ' · ' + esc(mk.field) + '（' + esc(DRIFT_KIND_LABELS[mk.kind] || mk.kind || '') + '）</div>').join('');
        return '<tr class="border-b border-slate-700/40 align-top"><td class="p-1 font-mono">' + esc(prop) + '</td>' +
        '<td class="p-1">' + (f.conflict ? '-' : esc(f.value == null ? '（空）' : String(f.value))) + (f.authoritative ? ' <span class="text-emerald-400 text-[11px]">[权威]</span>' : '') + marks + '</td>' +
        '<td class="p-1 ' + (f.conflict ? 'text-amber-300' : 'text-slate-600') + '">' + (f.conflict ? '是' : '') + '</td>' +
        '<td class="p-1 text-slate-400">' + Object.entries(f.sources || {}).map(([src, v]) =>
          esc(src) + '=' + esc(v == null ? '（空）' : String(v))).join('<br>') + '</td></tr>';
      }).join('')).join('') +
      '</tbody></table></div></div>';
  }
  if (!res.per_system && !res.cost_estimate && !res.candidates) {
    html += '<div class="text-xs text-slate-500">（无更多明细）</div>';
  }
  box.innerHTML = html;
}

function renderDictFmSources() {
  const box = $('dictFmSources');
  if (!box) return;
  if (!dictFmSrc.length) { box.innerHTML = '<div class="text-slate-600">暂无连接。</div>'; return; }
  box.innerHTML = dictFmSrc.map(s =>
    '<div class="flex items-center gap-2">' +
    '<span class="w-32 truncate">' + esc(dictConnName(s.connection_id)) + '</span>' +
    '<span class="badge ' + (s.field_map_source === 'dictionary' ? 'ok' : 'text-slate-400') + '">' + esc(s.field_map_source) + '</span>' +
    '<span class="text-slate-500">' + s.field_map_size + ' 字段映射</span>' +
    '</div>').join('');
}

async function loadDictAudit() {
  const tb = $('dictAuditBody');
  if (!tb) return;
  try {
    const j = await api('/api/dictionary/term-lookup-audit?page=1&pageSize=20');
    const items = j.data.items || [];
    if (!items.length) {
      tb.innerHTML = '<tr><td colspan="8" class="p-3 text-center text-slate-500">暂无审计记录。</td></tr>';
      return;
    }
    tb.innerHTML = items.map(a => {
      const r = a.resolution || {};
      const ps = a.per_system || {};
      const psText = Object.entries(ps).map(([sid, s]) =>
        dictConnName(sid) + ':' + (s.status === 'ok' ? (s.row_count != null ? s.row_count : 'ok') : s.status)).join(', ');
      return '<tr class="border-b border-slate-700/40 align-top">' +
        '<td class="p-1.5 whitespace-nowrap text-slate-400">' + esc((a.created_at || '').replace('T', ' ').slice(0, 19)) + '</td>' +
        '<td class="p-1.5">' + esc(a.input_term || '') + '</td>' +
        '<td class="p-1.5 font-mono">' + esc(a.value || '') + '</td>' +
        '<td class="p-1.5">' + (r.canonical ? esc(r.canonical) + ' <span class="text-slate-500">(' + esc(r.match || '-') + (r.confidence != null ? ', ' + r.confidence.toFixed(2) : '') + ')</span>' : '-') + '</td>' +
        '<td class="p-1.5 ' + (a.status === 'ok' ? 'text-emerald-400' : 'text-amber-300') + '">' + esc(a.status) + '</td>' +
        '<td class="p-1.5 text-slate-400">' + esc(psText) + '</td>' +
        '<td class="p-1.5 text-right">' + (a.cost_ms != null ? a.cost_ms : '-') + '</td>' +
        '<td class="p-1.5">' + esc(a.actor || '') + '</td></tr>';
    }).join('');
  } catch (e) {
    tb.innerHTML = '<tr><td colspan="8" class="p-3 text-center text-rose-400">加载失败: ' + esc(e.message) + '</td></tr>';
  }
}

/* ================= 能力层（M1-B / V2-04 首片：能力注册 + 公式引擎 + 执行 + 溯源） =================
   能力 = 绑定 object_type 的表达式（derive×expression）。
   公式语言：赋值块 / this.<attr> / lookup(对象类型, {维度}, 属性) / ref('能力名'[,'x.y.z']) /
   if(a,b,c) / if_null(a,b) / 三元 ?: / && ||（and or 别名）。null 传播（禁止当 0）。
   版本化：draft→publish 锁定引用版本；active 内容变更自动 minor+1 发新版（旧版可溯源）。 */
const capState = { list: [], editingId: null };

// 能力层子tab：表单建模 / AI 生成（与本体页 setEditorMode 保持一致）
function setCapMode(mode) {
  ['form', 'ai'].forEach(m => {
    const pan = $('capMode' + m[0].toUpperCase() + m.slice(1));
    const tab = $('capSubtab' + m[0].toUpperCase() + m.slice(1));
    if (pan) pan.classList.toggle('hidden', m !== mode);
    if (tab) tab.classList.toggle('active', m === mode);
  });
}

// 能力页 AI 生成：结合业务描述 + 已选本体的对象模型，调用后端生成能力并落盘，
// 成功后刷新列表 + 弹窗展示 created/skipped 明细（LLM 不可用降级为 fallback 不报错）。
async function generateCapabilitiesFromText() {
  const oid = ($('capOntology') && $('capOntology').value) || '';
  const text = ($('capAiText') && $('capAiText').value.trim()) || '';
  if (!oid) return toast('请先选择关联本体（作为对象模型上下文）', 'info');
  if (!text) return toast('请先输入业务描述', 'info');
  $('btnCapAiGen').disabled = true;
  toast('AI 正在生成本体的派生型能力…（思考型模型可能需要 1~3 分钟）', 'info', 5000);
  try {
    const j = await api('/api/capabilities/generate', { method: 'POST', body: JSON.stringify({ text, ontology_id: oid }) });
    const r = j.data || {};
    loadCapabilities();
    if (r.gen_mode === 'fallback') {
      toast('LLM 生成失败，已回退到确定性兜底（未生成能力）。请检查「设置 → LLM」后重试', 'err', 8000);
    } else {
      toast('已生成并落库 ' + (r.created || 0) + ' 条能力，跳过 ' + (r.skipped || []).length + ' 条', r.created ? 'ok' : 'warn');
    }
    // 弹窗展示完整明细（created + skipped）
    const createdRows = (r.items || []).map(c =>
      '<tr><td class="p-1 font-mono">' + esc(c.name || '') + '</td><td class="p-1">' + esc(c.display_name || '') + '</td><td class="p-1 font-mono text-slate-400">' + esc(c.object_type || '') + '</td><td class="p-1">v' + esc(c.version || '') + '</td><td class="p-1 text-amber-300">草稿</td></tr>'
    ).join('');
    const skippedRows = (r.skipped || []).map(s =>
      '<tr><td class="p-1 font-mono">' + esc((s && s.name) || '-') + '</td><td class="p-1 text-rose-300">' + esc((s && s.message) || (s && s.error) || '非法能力') + '</td></tr>'
    ).join('');
    const content =
      '<div class="text-xs mb-2">gen_mode=' + esc(r.gen_mode) + ' · 落库 ' + (r.created || 0) + ' 条 · 跳过 ' + (r.skipped || []).length + ' 条</div>' +
      '<div class="text-xs text-slate-400 mb-1 font-medium">已创建（' + (r.items || []).length + '）</div>' +
      '<table class="w-full text-xs border-collapse mb-3"><thead><tr class="text-slate-400"><th class="text-left p-1">name</th><th class="text-left p-1">显示名</th><th class="text-left p-1">对象类型</th><th class="text-left p-1">版本</th><th class="text-left p-1">状态</th></tr></thead><tbody>' + (createdRows || '<tr><td colspan="5" class="p-1 text-slate-500">无</td></tr>') + '</tbody></table>' +
      '<div class="text-xs text-slate-400 mb-1 font-medium">跳过（' + (r.skipped || []).length + '）</div>' +
      '<table class="w-full text-xs border-collapse"><thead><tr class="text-slate-400"><th class="text-left p-1">name</th><th class="text-left p-1">原因</th></tr></thead><tbody>' + (skippedRows || '<tr><td colspan="2" class="p-1 text-slate-500">无</td></tr>') + '</tbody></table>';
    showModal('AI 生成能力结果', content);
    return;
  } catch (e) {
    toast('生成失败: ' + e.message, 'err');
  } finally {
    $('btnCapAiGen').disabled = false;
  }
}

async function loadCapabilities() {
  const st = ($('capFilterStatus') && $('capFilterStatus').value) || '';
  try {
    const j = await api('/api/capabilities' + (st ? '?status=' + encodeURIComponent(st) : ''));
    capState.list = j.data.items || [];
    renderCapList();
  } catch (e) { console.warn('loadCapabilities', e); }
}

function capBtn(label, fn, cls) {
  return '<button class="btn ' + (cls || 'secondary') + '" style="padding:2px 8px;font-size:12px" onclick="' + fn + '">' + label + '</button> ';
}

function renderCapList() {
  const tb = $('capListBody');
  if (!tb) return;
  if (!capState.list.length) {
    tb.innerHTML = '<tr><td colspan="7" class="p-3 text-center text-slate-500">暂无能力。点「＋ 新建能力」创建派生型公式能力（如上门率 D3、人工基线 D）。</td></tr>';
    return;
  }
  const statusCls = { draft: 'text-amber-300', active: 'text-emerald-400', deprecated: 'text-slate-500' };
  const statusCn = { draft: '草稿', active: '已发布', deprecated: '已弃用' };
  tb.innerHTML = capState.list.map(c =>
    '<tr class="border-b border-slate-700/40 hover:bg-slate-800/30 align-top">' +
      '<td class="p-1.5 font-mono">' + esc(c.name) + '</td>' +
      '<td class="p-1.5">' + esc(c.display_name || '') + '</td>' +
      '<td class="p-1.5 font-mono text-slate-400">' + esc(c.object_type || '') + '</td>' +
      '<td class="p-1.5 font-mono text-slate-400">' + (c.output_attribute ? esc(c.output_attribute) : '-') + '</td>' +
      '<td class="p-1.5">' + esc(c.version || '-') + '</td>' +
      '<td class="p-1.5 ' + (statusCls[c.status] || '') + '">' + (statusCn[c.status] || esc(c.status)) + '</td>' +
      '<td class="p-1.5 whitespace-nowrap">' +
        capBtn('编辑', "openCapEditor('" + c.id + "')") +
        (c.status === 'draft' ? capBtn('发布', "capPublish('" + c.id + "')", '') : '') +
        capBtn('版本', "capShowVersions('" + c.id + "')") +
        capBtn('依赖', "capShowDependents('" + c.id + "')") +
        capBtn('删除', "capDelete('" + c.id + "')", 'danger') +
      '</td></tr>'
  ).join('');
}

function openCapEditor(id) {
  capState.editingId = id || null;
  const c = capState.list.find(x => x.id === id) || null;
  const box = $('capEditor');
  box.classList.remove('hidden');
  box.innerHTML =
    '<div class="grid grid-cols-12 gap-2 text-sm">' +
      '<div class="col-span-3"><label class="text-xs text-slate-400">name *（小写下划线，ref 定位用）</label><input id="capFName" class="w-full font-mono text-xs" value="' + esc(c ? c.name : '') + '" placeholder="如 cap_onsite_rate_d3" ' + (c ? 'readonly' : '') + '></div>' +
      '<div class="col-span-3"><label class="text-xs text-slate-400">显示名</label><input id="capFDisplayName" class="w-full" value="' + esc(c ? (c.display_name || '') : '') + '" placeholder="如 上门率 D3"></div>' +
      '<div class="col-span-3"><label class="text-xs text-slate-400">对象类型 *</label><input id="capFObjectType" class="w-full font-mono text-xs" value="' + esc(c ? (c.object_type || '') : '') + '" placeholder="如 obj_maintenance_product"></div>' +
      '<div class="col-span-3"><label class="text-xs text-slate-400">输出属性（写回目标，留空仅记元数据）</label><input id="capFOutAttr" class="w-full font-mono text-xs" value="' + esc(c ? (c.output_attribute || '') : '') + '" placeholder="如 attr_d3_rate"></div>' +
      '<div class="col-span-12"><label class="text-xs text-slate-400">公式（expression）*</label>' +
        '<textarea id="capFExpr" rows="6" class="w-full font-mono text-xs" spellcheck="false" placeholder="lookup(obj_onsite_rate_baseline, {&#10;  &quot;attr_product_line&quot;: this.attr_product_line,&#10;  &quot;attr_customer_segment&quot;: this.attr_customer_segment,&#10;  &quot;attr_domestic&quot;: this.attr_region&#10;}, &quot;attr_onsite_rate&quot;) * if(this.attr_term_years == 3, 1.0, if(this.attr_term_years == 4, 1.4, 1.88))">' + esc(c ? (c.expression || '') : '') + '</textarea>' +
        '<div class="text-xs text-slate-600 mt-1">语法：赋值块（var = expr）/ this.&lt;attr&gt; / lookup(对象类型, {维度}, 属性) / ref(&#39;能力名&#39;[,&#39;x.y.z&#39;]) / if(a,b,c) / if_null(a,b) / ?: / &amp;&amp; ||。lookup 0 命中→NOT_FOUND、多命中→AMBIGUOUS（逐实例错误，批不中断）；算术遇 null→null（用 if_null 显式守卫）。</div>' +
      '</div>' +
      '<div class="col-span-12"><label class="text-xs text-slate-400">说明</label><input id="capFDesc" class="w-full" value="' + esc(c ? (c.description || '') : '') + '" placeholder="口径/来源说明"></div>' +
      '<div class="col-span-12 flex gap-2">' +
        '<button class="btn" type="button" onclick="capSave()">保存</button>' +
        '<button class="btn secondary" type="button" onclick="capValidateDraft()">校验公式（不落库）</button>' +
        '<button class="btn ghost" type="button" onclick="closeCapEditor()">取消</button>' +
      '</div>' +
    '</div>';
}

function closeCapEditor() {
  capState.editingId = null;
  const box = $('capEditor');
  box.classList.add('hidden');
  box.innerHTML = '';
  const vb = $('capValidateBox');
  vb.classList.add('hidden');
  vb.innerHTML = '';
}

function capCollectForm() {
  return {
    name: ($('capFName').value || '').trim(),
    display_name: ($('capFDisplayName').value || '').trim() || null,
    description: ($('capFDesc').value || '').trim() || null,
    object_type: ($('capFObjectType').value || '').trim(),
    output_attribute: ($('capFOutAttr').value || '').trim() || null,
    expression: ($('capFExpr').value || '').trim(),
  };
}

async function capSave() {
  const data = capCollectForm();
  if (!data.name || !data.object_type || !data.expression) {
    toast('name / 对象类型 / 公式 必填', 'err');
    return;
  }
  try {
    if (capState.editingId) {
      const j = await api('/api/capabilities/' + capState.editingId, { method: 'PUT', body: data });
      toast('已保存' + (j.data.version ? '（版本 ' + j.data.version + '）' : ''), 'ok');
    } else {
      const j = await api('/api/capabilities', { method: 'POST', body: data });
      toast('能力已创建（草稿），可「校验」→「发布」', 'ok');
    }
    closeCapEditor();
    loadCapabilities();
  } catch (e) {
    capShowValidate({ valid: false, error_code: e.code, issues: (e.details && (e.details.issues || e.details.dependents)) || [{ message: e.message }] });
    toast('保存失败: ' + e.message, 'err');
  }
}

async function capValidateDraft() {
  const expr = ($('capFExpr').value || '').trim();
  if (!expr) { toast('先填写公式', 'err'); return; }
  try {
    let res;
    if (capState.editingId) {
      res = await api('/api/capabilities/' + capState.editingId + '/validate?draft_expression=' + encodeURIComponent(expr));
    } else {
      // 未落库能力：用临时校验端点不可用，直接提示先保存
      toast('请先保存能力（草稿），再用「校验公式」', 'err');
      return;
    }
    capShowValidate(res.data);
  } catch (e) {
    capShowValidate({ valid: false, error_code: e.code, issues: (e.details && e.details.issues) || [{ message: e.message }] });
  }
}

function capShowValidate(res) {
  const vb = $('capValidateBox');
  vb.classList.remove('hidden');
  if (res.valid) {
    vb.innerHTML = '<div class="text-emerald-400">✓ 校验通过：公式语法/白名单/常量折叠/引用均正常。</div>' +
      '<div class="text-slate-400 mt-1">引用能力：' + (res.refs && res.refs.length ? res.refs.map(r => esc(r.name) + (r.version ? '@' + esc(r.version) : '')).join('、') : '无') +
      '　·　输入属性：' + (res.attr_refs && res.attr_refs.length ? res.attr_refs.map(esc).join('、') : '无') + '</div>';
    return;
  }
  const issues = (res.issues || []).map(i => {
    const msg = typeof i === 'string' ? i : (i.message || JSON.stringify(i));
    return '<div class="text-rose-400">✗ ' + esc(msg) + '</div>';
  }).join('');
  vb.innerHTML = '<div class="text-rose-400 font-medium">校验未通过' + (res.error_code ? '（' + esc(res.error_code) + '）' : '') + '</div>' +
    (res.error_code ? '<div class="mt-1">' + capErrFriendlyHtml(res.error_code, null) + '</div>' : '') +
    '<div class="mt-1 space-y-0.5">' + (issues || '<div class="text-rose-400">详见上方 toast</div>') + '</div>';
}

async function capPublish(id) {
  if (!confirm('发布该能力？发布时锁定引用能力的当前版本（后续不自动跟随）。')) return;
  try {
    const j = await api('/api/capabilities/' + id + '/publish', { method: 'POST' });
    toast('已发布 v' + (j.data.version || '?') + '，引用版本已锁定', 'ok');
    loadCapabilities();
  } catch (e) {
    toast('发布失败: ' + e.message + (e.code ? '（' + e.code + '）' : ''), 'err');
  }
}

async function capDelete(id) {
  const c = capState.list.find(x => x.id === id);
  if (!confirm('确认删除能力 ' + (c ? c.name : id) + '？被其他能力引用时禁止删除。')) return;
  try {
    await api('/api/capabilities/' + id, { method: 'DELETE' });
    toast('已删除', 'ok');
    loadCapabilities();
  } catch (e) {
    if (e.code === 'HAS_DEPENDENTS') {
      const deps = (e.details && e.details.dependents) || [];
      capShowPanel('删除被拒：存在 ' + deps.length + ' 个依赖方（引用方）',
        deps.map(d => '<div class="mb-1">· <span class="font-mono">' + esc(d.name) + '</span> v' + esc(d.version || '?') +
          (d.locked_version ? '（锁定 ' + esc(d.locked_version) + '）' : '') + ' — ' + esc(d.display_name || '') + '</div>').join('') ||
        '<div>无依赖清单</div>', 'text-rose-400');
    } else {
      toast('删除失败: ' + e.message, 'err');
    }
  }
}

async function capShowVersions(id) {
  try {
    const j = await api('/api/capabilities/' + id + '/versions');
    const items = j.data.items || [];
    capShowPanel('版本历史（' + items.length + ' 版，最新在前）',
      items.map(v =>
        '<div class="mb-2 border-b border-slate-700/40 pb-2">' +
          '<div><span class="text-slate-200 font-mono">' + esc(v.version) + '</span> ' +
          '<span class="' + (v.status === 'active' ? 'text-emerald-400' : 'text-amber-300') + '">' + esc(v.status) + '</span>' +
          '<span class="text-slate-600 ml-2">' + esc((v.published_at || v.created_at || '').replace('T', ' ').slice(0, 19)) + '</span></div>' +
          '<pre class="font-mono text-slate-400 whitespace-pre-wrap mt-1 mb-0">' + esc(v.expression || '') + '</pre>' +
        '</div>'
      ).join('') || '<div>无历史</div>', 'text-slate-200');
  } catch (e) { toast('加载版本失败: ' + e.message, 'err'); }
}

async function capShowDependents(id) {
  try {
    const j = await api('/api/capabilities/' + id + '/dependents');
    const items = j.data.items || [];
    capShowPanel('依赖方（引用该能力的其他能力，共 ' + items.length + '）',
      items.map(d =>
        '<div class="mb-1">· <span class="font-mono">' + esc(d.name) + '</span> v' + esc(d.version || '?') +
        ' — ' + esc(d.display_name || '') +
        (d.locked_version ? ' <span class="text-slate-500">（当前锁定 ' + esc(d.locked_version) + '）</span>' : ' <span class="text-amber-300">（引用未锁定：未发布或锁定版本不一致）</span>') +
        '</div>'
      ).join('') || '<div class="text-slate-500">无依赖方，可安全删除。</div>', 'text-slate-200');
  } catch (e) { toast('加载依赖失败: ' + e.message, 'err'); }
}

function capShowPanel(title, html, cls) {
  $('capPanelTitle').textContent = title;
  $('capPanel').className = 'text-xs ' + (cls || 'text-slate-400');
  $('capPanel').innerHTML = html;
  $('capPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function capFmtValue(v) {
  if (v === null || v === undefined) return '<span class="text-amber-300">null</span>';
  if (typeof v === 'number') return esc(String(v));
  return esc(JSON.stringify(v));
}

function capTraceHtml(trace) {
  const lk = (trace && trace.lookups) || [];
  if (!lk.length) return '<span class="text-slate-600">无 lookup</span>';
  return lk.map(l =>
    '<div class="mb-1"><span class="font-mono text-slate-300">' + esc(l.object_type) + '</span> ' +
    esc(JSON.stringify(l.dims || {})) + ' → ' + esc(l.attr || '(整行)') +
    '　<span class="text-slate-500">命中 ' + esc(String(l.matched_record_id || '?')) + (l.matched_code ? '（' + esc(String(l.matched_code)) + '）' : '') +
    '，原始值 ' + capFmtValue(l.value) + '</span></div>'
  ).join('');
}

async function capResolveName() {
  const raw = ($('capExecName').value || '').trim();
  if (!raw) { toast('填写能力 name / id', 'err'); return null; }
  const hit = capState.list.find(c => c.id === raw || c.name === raw);
  return hit ? hit.id : raw;
}

// TP-04-06：联邦读成本提示（409 details / preview 共用渲染）
function capFedPreviewHtml(d) {
  d = d || {};
  const sys = (d.systems || []).map(s => esc(s.name || s.connection_id) + '（' + s.instances + ' 实例）').join('、');
  return '<div class="text-amber-300 mb-1 font-medium">联邦读成本提示</div>'
    + '<div class="text-slate-300">源系统：' + (sys || '无') + '</div>'
    + '<div class="text-slate-300">实例：本地 ' + (d.local_instances != null ? d.local_instances : 0)
    + ' · 源连接 ' + (d.federated_instances != null ? d.federated_instances : 0)
    + '（预计联邦读 ' + (d.total_federated_reads != null ? d.total_federated_reads : 0) + ' 次）</div>'
    + '<div class="text-slate-400">' + esc(d.cost_hint || '') + '</div>'
    + '<div class="text-slate-500">派生值仅落派生图（非权威），不写权威实例存储、不写回源系统；可取消。</div>';
}

// M4-A④ 成本确认流：未确认 → 409 COST_CONFIRMATION_REQUIRED → 展示提示 → 用户确认后带 cost_confirmed 重试
async function capExecuteSingle(forceConfirmed) {
  const capId = await capResolveName();
  if (!capId) return;
  const instanceId = ($('capExecInstanceId').value || '').trim();
  if (!instanceId) { toast('填写实例 record_id', 'err'); return; }
  const body = { instance_id: instanceId, channel: 'ui', trigger_source: 'manual' };
  if (forceConfirmed) body.cost_confirmed = true;
  try {
    const j = await api('/api/capabilities/' + capId + '/execute', { method: 'POST', body });
    capRenderExecResult(j.data);
  } catch (e) {
    if (e.code === 'COST_CONFIRMATION_REQUIRED' && !forceConfirmed) {
      $('capExecResult').innerHTML = capFedPreviewHtml(e.details);
      if (confirm('确认按上述成本执行？（取消则不执行）')) capExecuteSingle(true);
      return;
    }
    $('capExecResult').innerHTML = '<div class="text-rose-400">' + esc(e.message) + (e.code ? '（' + esc(e.code) + '）' : '') + '</div>';
  }
}

async function capExecuteBatch(forceConfirmed) {
  const capId = await capResolveName();
  if (!capId) return;
  const body = {
    limit: parseInt($('capBatchLimit').value, 10) || 100,
    channel: 'ui',
    trigger_source: 'batch',
    dry_run: !!($('capBatchDryRun').checked),
  };
  if (forceConfirmed) body.cost_confirmed = true;
  try {
    const j = await api('/api/capabilities/' + capId + '/execute-batch', { method: 'POST', body });
    capRenderBatch(j.data);
  } catch (e) {
    if (e.code === 'COST_CONFIRMATION_REQUIRED' && !forceConfirmed) {
      $('capBatchSummary').textContent = '';
      $('capBatchBody').innerHTML = '<tr><td colspan="6" class="p-3">' + capFedPreviewHtml(e.details) + '</td></tr>';
      if (confirm('确认按上述成本执行？（取消则不执行）')) capExecuteBatch(true);
      return;
    }
    $('capBatchSummary').textContent = '';
    $('capBatchBody').innerHTML = '<tr><td colspan="6" class="p-3 text-rose-400">' + esc(e.message) + '</td></tr>';
  }
}

async function capPreviewCost() {
  const capId = await capResolveName();
  if (!capId) return;
  const body = { limit: parseInt($('capBatchLimit').value, 10) || 100 };
  try {
    const j = await api('/api/capabilities/' + capId + '/execute/preview', { method: 'POST', body });
    $('capBatchSummary').textContent = '';
    $('capBatchBody').innerHTML = '<tr><td colspan="6" class="p-3">' + capFedPreviewHtml(j.data) + '</td></tr>';
  } catch (e) {
    $('capBatchSummary').textContent = '';
    $('capBatchBody').innerHTML = '<tr><td colspan="6" class="p-3 text-rose-400">' + esc(e.message) + '</td></tr>';
  }
}

function capRenderExecResult(r) {
  const el = $('capExecResult');
  const ok = r.status === 'success';
  el.innerHTML =
    '<div class="mb-1"><span class="text-slate-400">能力：</span><span class="font-mono">' + esc(r.capability_name || '') + '</span> v' + esc(r.capability_version || '?') +
    '　<span class="text-slate-400">实例：</span><span class="font-mono">' + esc(r.instance_id || '') + '</span></div>' +
    '<div class="mb-1 text-lg font-medium ' + (ok ? 'text-emerald-400' : 'text-rose-400') + '">' +
      (ok ? 'value = ' + capFmtValue(r.value) : 'error: ' + esc(r.error_code || '')) + '</div>' +
    (ok ? '' : '<div class="mb-1">' + capErrFriendlyHtml(r.error_code, r.error_message) + '</div>') +
    '<div class="text-slate-400 mb-1">' + capTraceHtml(r.trace) + '</div>'
    + (r.federated ? '<div class="text-amber-300 mb-1">联邦读：' + esc(r.federated.connection_name || r.federated.source_connection || '')
      + '（渠道 ' + esc(r.federated.resolved_as || '?') + '，取数 ' + esc(r.federated.fetched_at || '?') + '）</div>' : '')
    + (r.derived ? '<div class="text-sky-300 mb-1">派生值（非权威，存派生图）：' + esc(r.derived.id || '')
      + ' — ' + esc(r.derived.note || '') + '</div>' : '')
    + '<pre class="font-mono text-slate-500 whitespace-pre-wrap max-h-40 overflow-y-auto">' + esc(JSON.stringify(r.trace, null, 1)) + '</pre>';
}

function capRenderBatch(r) {
  $('capBatchSummary').innerHTML =
    'v' + esc(r.capability_version || '?') + '　共 ' + r.total + ' · 成功 ' + r.success +
    ' · 错误 ' + r.error + ' · <span class="text-amber-300">null ' + (r.null != null ? r.null : 0) + '</span>'
    + (r.federated ? ' · 联邦读 ' + r.federated.success + '/' + r.federated.required
      + (r.federated.failed ? ' <span class="text-rose-400">源失败 ' + r.federated.failed + '</span>' : '') : '')
    + (r.partial_failure ? ' <span class="text-amber-300">部分源失败（失败实例无值、不产生半口径）</span>' : '')
    + (r.dry_run ? ' · <span class="text-slate-400">dry_run 未写回</span>' : '') + ' · ' + r.duration_ms + 'ms';
  const tb = $('capBatchBody');
  if (!r.items || !r.items.length) {
    tb.innerHTML = '<tr><td colspan="6" class="p-3 text-center text-slate-500">无实例</td></tr>';
    return;
  }
  tb.innerHTML = r.items.map(it =>
    '<tr class="border-b border-slate-700/40 align-top">' +
      '<td class="p-1.5 font-mono text-slate-400">' + esc(String(it.instance_id || '').slice(0, 12)) + '…</td>' +
      '<td class="p-1.5 ' + (it.status === 'success' ? 'text-emerald-400' : 'text-rose-400') + '">' + esc(it.status)
      + (it.derived ? ' <span class="text-sky-300">派生</span>' : '') + '</td>' +
      '<td class="p-1.5 font-mono">' + capFmtValue(it.value)
      + (it.source_system ? '<div class="text-slate-600 text-[10px]">' + esc(it.source_system) + '</div>' : '') + '</td>' +
      '<td class="p-1.5 text-slate-400">' + (it.error_code ? capErrFriendlyHtml(it.error_code, it.error_message) : '-') + '</td>' +
      '<td class="p-1.5">' + esc(it.capability_version || '') + '</td>' +
      '<td class="p-1.5 text-slate-400">' + capTraceHtml(it.trace) + '</td></tr>'
  ).join('');
}

/* ================= 使用教程（frontend/tutorial/） =================
   数据结构（版本化规则参考 knowledgeOS）：
   tutorial/manifest.json      { title, systemVersion, minor, version, updatedAt, chapters[] }
   tutorial/chapters/<id>.md   每章独立 Markdown
   tutorial/assets/*.png       页面截图（与正文一一对应）
   版本规则：教程 version = 系统主版本.教程小版本（如系统 1.x → 教程 1.n）；
   系统主版本升级时教程主版本跟随并重置 minor；仅内容更新 minor+1 并重写 version。 */
const tutState = { manifest: null };

async function loadTutorial() {
  try {
    if (!tutState.manifest) {
      const res = await fetch('tutorial/manifest.json', { cache: 'no-cache' });
      if (!res.ok) throw new Error('manifest.json 加载失败 (' + res.status + ')');
      tutState.manifest = await res.json();
    }
    const m = tutState.manifest;
    $('tutVersion').textContent = m.title + ' · 教程 v' + m.version + '（系统 v' + m.systemVersion + '）· 更新 ' + m.updatedAt;
    renderTutToc(m);
    openTutChapter(m.chapters[0].id);
  } catch (e) {
    $('tutContent').innerHTML = '<p class="text-sm text-red-400">教程加载失败：' + esc(e.message) + '</p>';
  }
}

function renderTutToc(m) {
  let html = '';
  let lastPart = null;
  m.chapters.forEach((ch, i) => {
    if (ch.part && ch.part !== lastPart) {
      html += '<div class="tut-part-h">' + esc(ch.part) + '</div>';
      lastPart = ch.part;
    }
    html += '<a data-ch="' + ch.id + '" title="' + esc(ch.title) + '"><span class="n">' + (i + 1) + '</span><span>' + esc(ch.title) + '</span></a>';
  });
  $('tutToc').innerHTML = html;
  document.querySelectorAll('#tutToc a').forEach(a => { a.onclick = () => openTutChapter(a.dataset.ch); });
}

async function openTutChapter(id) {
  const m = tutState.manifest;
  if (!m) return;
  const idx = m.chapters.findIndex(c => c.id === id);
  document.querySelectorAll('#tutToc a').forEach(a => a.classList.toggle('on', a.dataset.ch === id));
  const box = $('tutContent');
  box.innerHTML = '<p class="text-sm text-slate-400">加载中…</p>';
  try {
    const res = await fetch('tutorial/chapters/' + id + '.md', { cache: 'no-cache' });
    if (!res.ok) throw new Error('章节加载失败 (' + res.status + ')');
    const md = await res.text();
    const prev = idx > 0 ? m.chapters[idx - 1] : null;
    const next = idx < m.chapters.length - 1 ? m.chapters[idx + 1] : null;
    box.innerHTML = renderTutorialMarkdown(md)
      + '<div class="tut-nav">'
      + (prev ? '<button class="btn secondary" data-ch="' + prev.id + '">← ' + esc(prev.title) + '</button>' : '<span></span>')
      + (next ? '<button class="btn" data-ch="' + next.id + '">' + esc(next.title) + ' →</button>' : '<span></span>')
      + '</div>'
      + '<div class="tut-ver">教程 v' + m.version + ' · 系统 v' + m.systemVersion + ' · 更新 ' + m.updatedAt + '</div>';
    box.querySelectorAll('[data-ch]').forEach(b => { b.onclick = () => openTutChapter(b.dataset.ch); });
    window.scrollTo({ top: 0 });
  } catch (e) {
    box.innerHTML = '<p class="text-sm text-red-400">' + esc(e.message) + '</p>';
  }
}

/* 教程 Markdown 渲染：覆盖章节用到的子集（标题/表格/代码块/引用/列表/分隔线/图片/行内样式） */
function renderTutorialMarkdown(src) {
  const attr = s => esc(s).replace(/"/g, '&quot;');
  const blocks = [];
  src = src.replace(/```[\s\S]*?```/g, m => {
    blocks.push(m.replace(/^```\w*\n?/, '').replace(/\n?```$/, ''));
    return '\u0000B' + (blocks.length - 1) + '\u0000';
  });
  const inline = s => esc(s)
    .replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g,
      (m, alt, url, cap) => {
        const abs = /^(?:[a-z]+:)?\/\//.test(url) || url.startsWith('/') || url.startsWith('data:');
        const src = abs ? url : 'tutorial/' + url;
        return '<img class="tut-img" src="' + attr(src) + '" alt="' + attr(alt) + '">' + (cap ? '<div class="tut-cap">' + attr(cap) + '</div>' : '');
      })
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const lines = src.split(/\r?\n/);
  let html = '', i = 0, list = null;
  const closeList = () => { if (list) { html += '</' + list + '>'; list = null; } };
  while (i < lines.length) {
    const t = lines[i].trim();
    if (!t) { closeList(); i++; continue; }
    if (/^\u0000B\d+\u0000$/.test(t)) {
      closeList();
      html += '<pre><code>' + esc(blocks[+t.match(/\d+/)[0]]) + '</code></pre>';
      i++; continue;
    }
    const hm = t.match(/^(#{1,4})\s+(.*)$/);
    if (hm) { closeList(); html += '<h' + hm[1].length + '>' + inline(hm[2]) + '</h' + hm[1].length + '>'; i++; continue; }
    if (/^(-{3,}|\*{3,})$/.test(t)) { closeList(); html += '<hr>'; i++; continue; }
    if (t.startsWith('|')) {
      closeList();
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) { rows.push(lines[i].trim()); i++; }
      const cells = r => r.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const isSep = r => /^[\s|:-]+$/.test(r) && r.includes('-');
      const body = rows.filter(r => !isSep(r));
      html += '<table><thead><tr>' + cells(body[0]).map(c => '<th>' + inline(c) + '</th>').join('') + '</tr></thead><tbody>'
        + body.slice(1).map(r => '<tr>' + cells(r).map(c => '<td>' + inline(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
      continue;
    }
    if (t.startsWith('>')) {
      closeList();
      const q = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) { q.push(lines[i].trim().replace(/^>\s?/, '')); i++; }
      const txt = q.join(' ');
      html += '<blockquote' + (/⚠|注意|Warning/i.test(txt) ? ' class="warn"' : '') + '>' + inline(txt) + '</blockquote>';
      continue;
    }
    if (/^[-*]\s+/.test(t)) {
      if (list !== 'ul') { closeList(); html += '<ul>'; list = 'ul'; }
      html += '<li>' + inline(t.replace(/^[-*]\s+/, '')) + '</li>'; i++; continue;
    }
    if (/^\d+[.)]\s+/.test(t)) {
      if (list !== 'ol') { closeList(); html += '<ol>'; list = 'ol'; }
      html += '<li>' + inline(t.replace(/^\d+[.)]\s+/, '')) + '</li>'; i++; continue;
    }
    closeList();
    const p = [t]; i++;
    while (i < lines.length) {
      const nt = lines[i].trim();
      if (!nt || /^#{1,4}\s/.test(nt) || nt.startsWith('|') || nt.startsWith('>') || /^[-*]\s+/.test(nt)
        || /^\d+[.)]\s+/.test(nt) || /^(-{3,}|\*{3,})$/.test(nt) || /^\u0000B\d+\u0000$/.test(nt)) break;
      p.push(nt); i++;
    }
    html += '<p>' + inline(p.join(' ')) + '</p>';
  }
  closeList();
  return html.replace(/\u0000B(\d+)\u0000/g, (m, n) => '<pre><code>' + esc(blocks[+n]) + '</code></pre>');
}

// ===================== V2-05 登录鉴权与 RBAC（M2-A） =====================
// 会话凭据为 httpOnly Cookie：JS 不接触 token；角色/授权由后端每次请求实时判定。
const WRITE_BUTTON_ACTIONS = [
  'toggleProjectForm()', 'submitNewProject()', 'startCreate()', 'saveOntology()',
  'publishCurrent()', 'deleteCurrentOntology()', 'uploadIngestFile()', 'previewIngest()',
  'openDictTermEditor()', 'openCapEditor()', 'openConnEditor()', 'saveLLMSettings()',
  "batchCandidates('delete')", 'saveAction()', 'startCreateAction()',
  // M2-B 遗留收口：凭据映射新建（建/删属 write 动作，viewer 只读）
  'openCredEditor()',
];
const REVIEW_BUTTON_ACTIONS = ["batchCandidates('approve')", "batchCandidates('reject')", "batchCandidates('restore')"];

function showLogin(message) {
  $('loginOverlay')?.classList.remove('op-hidden');
  $('appShell')?.classList.add('op-hidden');
  $('appHeader')?.classList.add('op-hidden');
  // 回到普通登录表单（隐藏强制改密面板）
  $('passwdChangeForm')?.classList.add('op-hidden');
  document.querySelector('#loginOverlay form.op-login-card:not(#passwdChangeForm)')
    ?.classList.remove('op-hidden');
  if (message) $('loginError').textContent = message;
}

function showPasswordChange() {
  $('loginOverlay')?.classList.remove('op-hidden');
  $('appShell')?.classList.add('op-hidden');
  $('appHeader')?.classList.add('op-hidden');
  // 隐藏登录表单，只显示强制改密面板
  document.querySelector('#loginOverlay form.op-login-card:not(#passwdChangeForm)')
    ?.classList.add('op-hidden');
  $('passwdChangeForm')?.classList.remove('op-hidden');
  $('passwdChangeError').textContent = '';
}

function hideLogin() {
  $('loginOverlay')?.classList.add('op-hidden');
  $('appShell')?.classList.remove('op-hidden');
  $('appHeader')?.classList.remove('op-hidden');
}

async function loadSession() {
  try {
    const j = await api('/api/auth/me', { skipAuthRedirect: true });
    state.session = j.data;
    applyPermissionMatrix(j.data.permissions || {});
    // 2026-11-23：防旧缓存 index.html 缺元素时抛 "Cannot set properties of null"
    const loginErrorEl = $('loginError');
    if (loginErrorEl) loginErrorEl.textContent = '';
    // 硬控：初始密码未修改的用户不进入主应用，强制走改密面板
    if (j.data?.user?.must_change_password) { showPasswordChange(); return; }
    hideLogin();
    // 业务页加载失败不应把已认证用户踢回登录页
    try { await bootApp(); } catch (e2) { clientLog('error', 'app boot failed', { message: e2.message }); }
  } catch (e) {
    state.session = null;
    showLogin(e.status === 401 ? '' : (e.message || '无法连接后端'));
  }
}

// GAP-10：无权限 tab 不再隐藏 → 显示＋禁点＋工具提示所需权限。
// 所需权限与后端 permission_matrix（backend/auth/__init__.py）的 tab 白名单分档一一对应。
const _TAB_ACT_LABEL = { read: '只读', write: '写入', review: '评审', admin: '管理' };
const _TAB_PERM_REQ = {
  modeling: ['write'], dictionary: ['write'], capability: ['write'], action: ['write'],
  mcp: ['write'], orchestration: ['write'],
  ingest: ['write', 'review'], approvals: ['write', 'review'],
  users: ['admin'], audit: ['admin'], usage: ['admin'],
};

function applyPermissionMatrix(perms) {
  const tabs = new Set(perms.tabs || []);
  // V2 P2-3：缓存平台级 tab 允许集，供项目角色门控叠加
  state._platformTabs = tabs;
  state._platformRoleLabel = perms.role_label || perms.role || '-';
  document.querySelectorAll('.tab[data-tab]').forEach(el => {
    const allowed = tabs.size === 0 || tabs.has(el.dataset.tab);
    el.classList.remove('op-hidden'); // GAP-10：不再隐藏
    el.classList.toggle('tab-disabled', !allowed);
    if (!allowed) {
      const req = _TAB_PERM_REQ[el.dataset.tab] || [];
      const why = req.length ? '需要「' + req.map(a => _TAB_ACT_LABEL[a] || a).join(' 或 ') + '」权限' : '无权限';
      el.title = why + '（当前角色：' + (perms.role_label || perms.role || '-') + '）';
    } else {
      el.removeAttribute('title');
    }
  });
  const actions = new Set(perms.actions || []);
  document.querySelectorAll('button[onclick]').forEach(btn => {
    const act = btn.getAttribute('onclick');
    let need = null;
    if (WRITE_BUTTON_ACTIONS.includes(act)) need = 'write';
    else if (REVIEW_BUTTON_ACTIONS.includes(act)) need = 'review';
    if (!need) return;
    btn.dataset.permission = need;
    const allowed = actions.has(need);
    btn.disabled = !allowed;
    btn.title = allowed ? '' : '当前角色无此操作权限';
  });
  const u = state.session?.user;
  // 2026-11-23：防旧缓存 index.html 缺元素时抛 "Cannot set properties of null"
  const cuLabelEl = $('currentUserLabel');
  if (cuLabelEl) cuLabelEl.textContent = u ? `${u.username}（${perms.role_label || u.role}）` : '';
  applyProjectRoleGate(); // V2 P2-3：叠加项目内角色门控
  applySmtpGate(actions); // V3.0 后续：系统邮箱子 tab 仅 admin 可见
}

// V3.0 后续：系统邮箱（SMTP）为平台级配置，仅 admin 可见「系统邮箱」子 tab。
function applySmtpGate(actions) {
  const btn = document.getElementById('settingTabSMTP');
  if (!btn) return;
  const isAdmin = (actions && actions.has('admin')) || (state.session?.user?.role === 'admin');
  btn.style.display = isAdmin ? '' : 'none';
}

// V2 P2-3：项目内角色门控——对当前项目只有 viewer 角色时，写入类 tab 禁点（平台级权限之上叠加）。
// 平台 admin 在项目内 my_role=project_admin，不会被误伤；dev/免鉴权模式后端返回 project_admin。
const _PROJECT_RO_WRITE_TABS = new Set(['modeling', 'dictionary', 'capability', 'action', 'mcp', 'orchestration', 'ingest', 'approvals']);

function applyProjectRoleGate() {
  // 取最新项目对象（homeProjects/state.projects 优先，避免 state.currentProject 陈旧 my_role）
  const id = state.currentProject ? state.currentProject.id : _currentProjectId();
  const p = (typeof homeProjects !== 'undefined' && homeProjects.find(x => x.id === id))
    || state.projects.find(x => x.id === id)
    || state.currentProject;
  const projectReadOnly = p && (p.my_role || '') === 'viewer';
  const platformTabs = state._platformTabs || new Set();
  document.querySelectorAll('.tab[data-tab]').forEach(el => {
    const t = el.dataset.tab;
    const platformOk = platformTabs.size === 0 || platformTabs.has(t);
    if (!platformOk) return; // 平台级禁用保留原工具提示
    if (projectReadOnly && _PROJECT_RO_WRITE_TABS.has(t)) {
      el.classList.add('tab-disabled');
      el.title = '该项目对你只读（项目角色：查看）';
    } else {
      el.classList.remove('tab-disabled');
      el.removeAttribute('title');
    }
  });
}

async function submitLogin() {
  const username = $('loginUsername').value.trim();
  const password = $('loginPassword').value;
  $('loginError').textContent = '';
  if (!username || !password) { $('loginError').textContent = '请输入账号与密码'; return; }
  $('loginSubmitBtn').disabled = true;
  try {
    await api('/api/auth/login', {
      method: 'POST', body: JSON.stringify({ username, password }), skipAuthRedirect: true,
    });
    $('loginPassword').value = '';
    await loadSession();
  } catch (e) {
    $('loginError').textContent = e.message || '登录失败';
  } finally {
    $('loginSubmitBtn').disabled = false;
  }
}

async function submitPasswordChange() {
  const oldPw = $('pcOldPassword').value;
  const newPw = $('pcNewPassword').value;
  const confirmPw = $('pcConfirmPassword').value;
  $('passwdChangeError').textContent = '';
  if (!oldPw || !newPw) { $('passwdChangeError').textContent = '请填写当前密码与新密码'; return; }
  if (newPw.length < 8) { $('passwdChangeError').textContent = '新密码至少 8 位'; return; }
  if (newPw !== confirmPw) { $('passwdChangeError').textContent = '两次输入的新密码不一致'; return; }
  const btn = $('pcSubmitBtn');
  btn.disabled = true;
  try {
    await api('/api/auth/change-password', {
      method: 'POST', body: JSON.stringify({ old_password: oldPw, new_password: newPw }),
      skipAuthRedirect: true,
    });
    $('pcOldPassword').value = ''; $('pcNewPassword').value = ''; $('pcConfirmPassword').value = '';
    await loadSession(); // 改密成功后端已签发新会话，此处校验通过后进入主应用
  } catch (e) {
    $('passwdChangeError').textContent = e.message || '修改失败';
  } finally { btn.disabled = false; }
}

async function logoutUser() {
  try { await api('/api/auth/logout', { method: 'POST', skipAuthRedirect: true }); } catch (e) { /* ignore */ }
  state.session = null;
  showLogin('');
}

async function loadAuthUsers() {
  try {
    const depts = authDepartmentOptions();
    const deptOpts = depts.map(d => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
    const j = await api('/api/auth/users?pageSize=200');
    const rows = j.data.items || [];
    state.authUsers = rows;
    const labels = { viewer: '只读', modeler: '建模人', reviewer: '审核人', admin: '管理员' };
    $('authUserTableBody').innerHTML = rows.map(u => {
      const gs = u.grants || [];
      const gsum = gs.length ? `${gs.length} 条授权` : '配置授权';
      const emailVal = u.email || '';
      const emailMissing = !emailVal;
      return `<tr class="border-t border-slate-700/40">
        <td class="py-2">${esc(u.username)}</td>
        <td><select id="role_${u.id}" class="bg-[#0f1627] border border-slate-700/60 rounded px-1 py-1">
          ${Object.keys(labels).map(r => `<option value="${r}" ${r === u.role ? 'selected' : ''}>${labels[r]}</option>`).join('')}
        </select></td>
        <td><select id="dept_${u.id}" class="bg-[#0f1627] border border-slate-700/60 rounded px-1 py-1 w-28">
          <option value="">（未分配）</option>${deptOpts}</select></td>
        <td class="${emailMissing ? 'text-amber-400' : 'text-slate-300'}">
          <input id="email_${u.id}" type="email" value="${esc(emailVal)}"
            placeholder="待补充（站内信/通知需要）"
            class="bg-[#0f1627] border rounded px-1 py-1 w-48 ${emailMissing ? 'border-amber-500/50' : 'border-slate-700/60'}" />
        </td>
        <td><button class="btn secondary text-xs" title="资源级授权（项目/本体，可多条）" onclick="editGrants('${u.id}')">${gsum} ›</button></td>
        <td><button class="btn secondary" onclick="saveAuthUser('${u.id}')">保存</button>
          <button class="btn secondary mr-1" onclick="toggleAuthUser('${u.id}', ${u.disabled ? 'true' : 'false'})">${u.disabled ? '恢复' : '禁用'}</button>
          <button class="btn secondary mr-1" onclick="deleteAuthUser('${u.id}')">删除</button>
        </td>
      </tr>`;
    }).join('') || `<tr><td colspan="6" class="text-slate-500 py-3">暂无用户</td></tr>`;
    // 存量用户未登记邮箱 → 提醒管理员补录（站内信/通知依赖邮箱）
    const noEmail = rows.filter(u => !u.email);
    const bar = $('authUserNoEmailBar');
    if (bar) {
      if (noEmail.length) {
        bar.textContent = `⚠ ${noEmail.length} 位用户未登记邮箱（${noEmail.map(u => u.username).join('、')}）——站内信/通知无法送达，请在「邮箱」列补录后点「保存」`;
        bar.classList.remove('hidden');
      } else {
        bar.classList.add('hidden');
      }
    }
    // 回填部门下拉选中值
    rows.forEach(u => {
      const sel = $('dept_' + u.id);
      if (sel) sel.value = u.department || '';
    });
  } catch (e) { toast('加载用户失败：' + e.message, 'err'); }
}

function authDepartmentOptions() {
  // 复用项目部门聚合（allDepartments），不另建部门表
  const depts = allDepartments();
  // 同步刷新新增用户表单的部门下拉（保留当前选中值）
  const sel = $('newAuthDept');
  if (sel) {
    const current = sel.value;
    sel.innerHTML = '<option value="">（未分配）</option>' +
      depts.map(d => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
    if (current && depts.includes(current)) sel.value = current;
  }
  return depts;
}

async function saveAuthUser(id) {
  const role = $('role_' + id).value;
  const dept = $('dept_' + id) ? $('dept_' + id).value : '';
  const emailEl = $('email_' + id);
  const email = emailEl ? emailEl.value.trim() : '';
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    toast('邮箱格式不正确（如 name@company.com）', 'err'); emailEl.focus(); return;
  }
  // 注意：只提交 role+department+email（有值时），不传 grants（后端 PUT 用 exclude_unset，
  // 不传即不动授权）。资源级授权改由「授权」弹窗单独维护，避免这里覆盖其他授权。
  // 空邮箱不传（schema 传值须合格式，空串会 422）——存量空邮箱由管理员在邮箱列补录。
  const payload = { role, department: dept };
  if (email) payload.email = email;
  try {
    await api('/api/auth/users/' + id, { method: 'PUT', body: JSON.stringify(payload) });
    toast('已保存（角色/部门/邮箱即时生效，无需重新登录）', 'ok');
    await loadAuthUsers();
    await loadAuthAudit();
  } catch (e) { toast('保存失败：' + e.message, 'err'); }
}

// ---- 资源级授权（grant）管理弹窗：支持多条 + 项目/本体两级 scope ----
const GRANT_LEVEL_LABELS = { read: '只读', write: '可写', review: '可审核', none: '显式拒绝' };

function _grantTargetOptions() {
  // 生成 datalist：项目 ID + 本体 ID（当前项目），供 target 下拉建议，同时允许手输。
  const opts = [];
  (state.projects || []).forEach(p => opts.push({ id: p.id, name: p.name || p.id, scope: 'project' }));
  (state.ontologies || []).forEach(o => opts.push({ id: o.id, name: o.name || o.id, scope: 'ontology' }));
  return opts;
}

function _grantRowHtml(g) {
  g = g || {};
  const opts = _grantTargetOptions();
  const listId = 'grantTargets';
  const targetOpts = opts.map(o => `<option value="${esc(o.id)}" label="${esc(o.name)}"></option>`).join('');
  return `<tr class="border-t border-slate-700/40 align-middle">
    <td class="py-1"><select class="g-scope bg-[#0f1627] border border-slate-700/60 rounded px-1 py-1" onchange="this.closest('tr').querySelector('.g-target').placeholder = this.value === 'ontology' ? '本体 ID' : '项目 ID'">
      <option value="project" ${g.scope === 'project' ? 'selected' : ''}>项目</option>
      <option value="ontology" ${g.scope === 'ontology' ? 'selected' : ''}>本体</option>
    </select></td>
    <td class="py-1"><input class="g-target w-full bg-[#0f1627] border border-slate-700/60 rounded px-1 py-1" list="${listId}" placeholder="${g.scope === 'ontology' ? '本体 ID' : '项目 ID'}" value="${esc(g.target || '')}" /></td>
    <td class="py-1"><select class="g-level bg-[#0f1627] border border-slate-700/60 rounded px-1 py-1">
      ${Object.keys(GRANT_LEVEL_LABELS).map(l => `<option value="${l}" ${l === (g.level || 'read') ? 'selected' : ''}>${GRANT_LEVEL_LABELS[l]}</option>`).join('')}
    </select></td>
    <td class="py-1 text-center"><button class="btn secondary text-xs" title="删除该行" onclick="this.closest('tr').remove()">✕</button></td>
  </tr>`;
}

function editGrants(id) {
  const u = (state.authUsers || []).find(x => x.id === id);
  if (!u) return;
  const grants = u.grants || [];
  const rows = grants.length ? grants.map(_grantRowHtml).join('') : _grantRowHtml(null);
  const targetOpts = _grantTargetOptions().map(o => `<option value="${esc(o.id)}" label="${esc(o.name)}"></option>`).join('');
  const content =
    `<div class="text-xs text-slate-400 mb-3">资源级授权：可配多条，按「本体 &gt; 项目」优先级取首个命中；「显式拒绝」= 不授权。target 可从下拉选择（项目/本体）或手输 ID。</div>
     <datalist id="grantTargets">${targetOpts}</datalist>
     <table class="w-full text-xs">
       <thead><tr class="text-slate-400">
         <th class="text-left py-1 w-20">范围</th><th class="text-left py-1">目标 ID</th><th class="text-left py-1 w-24">级别</th><th class="w-8"></th>
       </tr></thead>
       <tbody id="grantEditRows">${rows}</tbody>
     </table>
     <div class="mt-3 flex gap-2">
       <button class="btn secondary text-xs" onclick="grantAddRow()">＋ 新增一行</button>
     </div>
     <div class="mt-4 flex gap-2 justify-end">
       <button class="btn secondary" onclick="closeModal()">取消</button>
       <button class="btn" onclick="saveGrants('${esc(id)}')">保存授权</button>
     </div>`;
  showModal(`授权：${esc(u.username)}`, content);
}

function grantAddRow() {
  const tbody = $('grantEditRows');
  if (tbody) tbody.insertAdjacentHTML('beforeend', _grantRowHtml(null));
}

async function saveGrants(id) {
  const rows = document.querySelectorAll('#grantEditRows tr');
  const grants = [];
  for (const tr of rows) {
    const target = (tr.querySelector('.g-target').value || '').trim();
    if (!target) continue; // 跳过空行
    grants.push({
      scope: tr.querySelector('.g-scope').value,
      target,
      level: tr.querySelector('.g-level').value,
    });
  }
  // grants 传数组（含空数组=清空）；后端 PUT exclude_unset，显式传 [] 即清空
  try {
    await api('/api/auth/users/' + id, { method: 'PUT', body: JSON.stringify({ grants }) });
    toast(grants.length ? `已保存 ${grants.length} 条授权，目标用户无需重新登录即生效` : '已清空该用户全部资源级授权', 'ok');
    closeModal();
    await loadAuthUsers();
    await loadAuthAudit();
  } catch (e) { toast('保存授权失败：' + e.message, 'err'); }
}

async function toggleAuthUser(id, disabled) {
  const action = disabled ? '恢复' : '禁用';
  if (!confirm(`确定${action}该用户？${disabled ? '恢复后即可正常登录。' : '禁用后无法登录，可随时恢复。'}`)) return;
  try {
    await api('/api/auth/users/' + id, { method: 'PUT', body: JSON.stringify({ disabled }) });
    toast((disabled ? '已恢复' : '已禁用') + '该用户', 'ok');
    await loadAuthUsers();
    await loadAuthAudit();
  } catch (e) { toast('操作失败：' + e.message, 'err'); }
}

async function deleteAuthUser(id) {
  if (!confirm('确定删除该用户？将完整删除所有数据与记录，不可恢复！')) return;
  try {
    await api('/api/auth/users/' + id, { method: 'DELETE' });
    toast('已删除该用户', 'ok');
    await loadAuthUsers();
    await loadAuthAudit();
  } catch (e) { toast('删除失败：' + e.message, 'err'); }
}

async function createAuthUser() {
  const username = $('newAuthUsername').value.trim();
  const email = $('newAuthEmail') ? $('newAuthEmail').value.trim() : '';
  const password = $('newAuthPassword').value;
  const role = $('newAuthRole').value;
  const dept = $('newAuthDept') ? $('newAuthDept').value : '';
  if (!username) { toast('请填写账号', 'err'); return; }
  if (!email) { toast('请填写邮箱（站内信/通知依赖邮箱，必填）', 'err'); return; }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast('邮箱格式不正确（如 name@company.com）', 'err'); return; }
  if (password && password.length < 8) { toast('初始密码至少 8 位（留空则使用默认初始密码）', 'err'); return; }
  try {
    await api('/api/auth/users', { method: 'POST', body: JSON.stringify({ username, email, password: password || undefined, role, department: dept }) });
    $('newAuthUsername').value = ''; if ($('newAuthEmail')) $('newAuthEmail').value = ''; $('newAuthPassword').value = '';
    if ($('newAuthDept')) $('newAuthDept').value = '';
    toast(password ? '用户已创建' : '用户已创建（默认初始密码 123456a?，首次登录将强制改密）', 'ok', password ? undefined : 5000);
    await loadAuthUsers();
    await loadAuthAudit();
  } catch (e) { toast('创建失败：' + e.message, 'err'); }
}

async function importAuthUsers() {
  const input = $('authImportFile');
  if (!input || !input.files || !input.files[0]) return toast('请选择 .xlsx 文件', 'info');
  const form = new FormData();
  form.append('file', input.files[0]);
  const btn = $('btnAuthImport');
  if (btn) btn.disabled = true;
  toast('正在导入用户…', 'info', 2000);
  try {
    const j = await api('/api/auth/users/import', { method: 'POST', body: form });
    const d = j.data || {};
    let msg = `导入完成：成功 ${d.created || 0} 条`;
    if (d.failed && d.failed.length) {
      msg += '，失败 ' + d.failed.length + ' 条（' + d.failed.map(f => '第' + f.row + '行:' + f.reason).join('；') + '）';
    }
    toast(msg, d.failed && d.failed.length ? 'warn' : 'ok', 6000);
    if (input) input.value = '';
    await loadAuthUsers();
    await loadAuthAudit();
  } catch (e) { toast('导入失败：' + e.message, 'err'); }
  finally { if (btn) btn.disabled = false; }
}

async function loadAuthAudit() {
  try {
    const j = await api('/api/auth/audit?pageSize=30');
    $('authAuditBody').innerHTML = (j.data.items || []).map(a =>
      `<div class="border-b border-slate-700/40 py-1"><span class="text-slate-500">${esc((a.ts || '').slice(0, 19))}</span>
       <span class="text-slate-300">${esc(a.event)}</span> · ${esc(a.actor)} · ${esc(a.target || '')}</div>`
    ).join('') || '<div class="text-slate-500">暂无审计记录</div>';
  } catch (e) { /* 非管理员不展示 */ }
}

// ===================== V2-14i 凭据映射管理 UI（M2-B 遗留收口） =====================
// 后端契约见 docs/API-INTERFACE-DOC.md §23：/api/identity/mappings* ＋ /auth-types。
// 安全口径：secret 明文仅提交时传入一次，本地加密存储，页面/接口永不回显；
// 列表只展示 resolve-status 的 has_secret（已加密存储 / 缺失）。
// RBAC：本 tab 各角色可见（账号级能力）；建/删为 write 动作（viewer 只读），
// admin 可额外指定管理其他用户（后端 _check_owner 校验）。
let credAuthTypes = ['bearer_token', 'api_key', 'oauth2_client_credentials', 'basic'];
let credList = [];
let credStatusMap = {};   // mapping_id -> resolve-status 数据

function _credPerms() { return state.session?.permissions?.actions || []; }
function _credCanWrite() { return _credPerms().includes('write'); }
function _credIsAdmin() { return _credPerms().includes('admin'); }
function _credMeId() { return state.session?.user?.id || ''; }
function _credTargetUserId() {
  const sel = $('credUser');
  return (sel && sel.value) ? sel.value : _credMeId();
}

async function loadCredentials() {
  const me = state.session?.user;
  if (!me) return;
  const summary = $('credSummary');
  try {
    // 数据源连接（映射的绑定对象）
    let conns = connList;
    if (!conns.length) {
      try { await loadConnections(); conns = connList; } catch (e) { /* 连接加载失败不阻断映射列表 */ }
    }
    // 凭据类型下拉
    try {
      const tj = await api('/api/identity/auth-types');
      credAuthTypes = (tj.data.items && tj.data.items.length ? tj.data.items : credAuthTypes);
    } catch (e) { /* 回退内置列表 */ }
    // admin：可切换管理目标用户；非 admin 只能管理自己
    const userBox = $('credUserBox');
    if (_credIsAdmin()) {
      userBox.classList.remove('hidden');
      userBox.classList.add('flex');
      const sel = $('credUser');
      const prev = sel.value;
      let users = [];
      try {
        const uj = await api('/api/auth/users?pageSize=200');
        users = uj.data.items || [];
      } catch (e) { users = [me]; }
      sel.innerHTML = users.map(u =>
        `<option value="${esc(u.id)}" ${u.id === me.id ? 'selected' : ''}>${esc(u.username)}${u.id === me.id ? '（我）' : ''}</option>`
      ).join('');
      if (prev) sel.value = prev;
    } else {
      userBox.classList.add('hidden');
      userBox.classList.remove('flex');
    }
    const uid = _credTargetUserId();
    const j = await api('/api/identity/mappings' + (uid === me.id ? '' : '?user_id=' + encodeURIComponent(uid)));
    credList = j.data.items || [];
    // 逐行凭据状态（has_secret，无明文返回）
    const statuses = await Promise.all(credList.map(m =>
      api('/api/identity/mappings/' + m.id + '/resolve-status')
        .then(sj => [m.id, sj.data || {}])
        .catch(() => [m.id, {}])
    ));
    credStatusMap = Object.fromEntries(statuses);
    renderCredentials(conns);
  } catch (e) {
    if (summary) summary.textContent = '加载失败：' + e.message;
  }
}

function renderCredentials(conns) {
  const box = $('credTable');
  if (!box) return;
  const meId = _credMeId();
  const uid = _credTargetUserId();
  const isSelf = uid === meId;
  const summary = $('credSummary');
  if (summary) {
    summary.textContent = '共 ' + credList.length + ' 条映射' + (isSelf ? '（本人）' : '（目标用户）') +
      ' · 凭据列仅显示存储状态，不回显明文';
  }
  if (!credList.length) {
    box.innerHTML = '<div class="p-3 text-center text-slate-500 text-xs">暂无凭据映射。请先在 MCP 页创建数据源连接，再点「＋ 新建映射」。</div>';
    return;
  }
  const canWrite = _credCanWrite();
  const rows = credList.map(m => {
    const c = (conns || connList || []).find(x => x.connection_id === m.connection_id);
    const st = credStatusMap[m.id] || {};
    const badge = st.has_secret === undefined
      ? '<span class="text-slate-500">…（查询中）</span>'
      : (st.has_secret
        ? '<span class="text-emerald-400">● 已加密存储</span>'
        : '<span class="text-rose-400">● 缺失/无法解密（删除重建）</span>');
    return '<tr class="border-b border-slate-700/40 hover:bg-slate-800/30 align-top">' +
      '<td class="p-1.5">' + esc(c ? (c.display_name || c.connection_id) : (m.connection_id || '-')) +
        '<div class="text-slate-500 font-mono text-[11px]">' + esc(String(m.connection_id || '').slice(0, 14)) + '…</div></td>' +
      '<td class="p-1.5 font-mono text-xs text-slate-400">' + esc(m.auth_type || '-') + '</td>' +
      '<td class="p-1.5 text-xs">' + esc(m.principal || '—') + '</td>' +
      '<td class="p-1.5 text-xs whitespace-nowrap">' + badge + '</td>' +
      '<td class="p-1.5 text-xs text-slate-500 whitespace-nowrap">' + esc(String(m.created_at || '').replace('T', ' ').slice(0, 16)) + '</td>' +
      '<td class="p-1.5 whitespace-nowrap">' +
        '<button class="btn secondary" style="padding:2px 8px;font-size:12px" onclick="credCheckStatus(\'' + m.id + '\')">查状态</button> ' +
        (canWrite
          ? '<button class="btn danger" style="padding:2px 8px;font-size:12px" onclick="deleteCredMapping(\'' + m.id + '\')">删除</button>'
          : '<span class="text-slate-600 text-xs" title="只读角色不可删除（需建模及以上）">—</span>') +
      '</td></tr>';
  }).join('');
  box.innerHTML = '<table class="w-full text-left text-xs"><thead class="text-slate-500"><tr>' +
    '<th class="p-1.5">数据源连接</th><th class="p-1.5">凭据类型</th><th class="p-1.5">principal（外部账号）</th>' +
    '<th class="p-1.5">凭据状态</th><th class="p-1.5">创建时间</th><th class="p-1.5">操作</th></tr></thead><tbody>' + rows + '</tbody></table>';
}

function openCredEditor() {
  if (!_credCanWrite()) { toast('当前角色无映射管理权限（需建模及以上）', 'err'); return; }
  const box = $('credEditor');
  if (!box.classList.contains('hidden')) return;  // 已打开：保留用户输入
  let conns = connList;
  const doRender = () => {
    const connOpts = (conns.length ? conns : []).map(c =>
      '<option value="' + esc(c.connection_id) + '">' + esc(c.display_name || c.connection_id) + '</option>').join('');
    const typeOpts = credAuthTypes.map(t => '<option value="' + esc(t) + '">' + esc(t) + '</option>').join('');
    const sel = $('credUser');
    const targetLabel = (sel && sel.selectedOptions && sel.selectedOptions[0]) ? sel.selectedOptions[0].textContent : '本人';
    box.innerHTML = '<div class="border border-slate-700 rounded p-3 grid grid-cols-12 gap-2 text-sm">' +
      '<div class="col-span-4"><label class="text-xs text-slate-400">数据源连接 *</label>' +
        '<select id="credConn" class="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs">' +
        (connOpts || '<option value="">（暂无连接，请先在 MCP 页创建）</option>') + '</select></div>' +
      '<div class="col-span-3"><label class="text-xs text-slate-400">凭据类型 *</label>' +
        '<select id="credAuthType" class="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs">' + typeOpts + '</select></div>' +
      '<div class="col-span-2"><label class="text-xs text-slate-400">principal（外部账号）</label>' +
        '<input id="credPrincipal" class="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs" placeholder="可选，如 alice@crm"></div>' +
      '<div class="col-span-3"><label class="text-xs text-slate-400">凭据（一次性）*</label>' +
        '<input id="credSecret" type="password" class="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs" placeholder="token / api_key / 密码"></div>' +
      '<div class="col-span-12 flex items-center gap-3 flex-wrap">' +
        '<span class="text-[11px] text-slate-500">目标用户：' + esc(targetLabel) + ' · 明文仅本次保存使用，加密存储、永不回显</span>' +
        '<button class="btn text-xs" onclick="saveCredMapping()">保存</button>' +
        '<button class="btn secondary text-xs" onclick="closeCredEditor()">取消</button>' +
      '</div></div>';
    box.classList.remove('hidden');
    $('credSecret')?.focus();
  };
  if (!conns.length) {
    loadConnections().then(() => { conns = connList; doRender(); }).catch(() => doRender());
  } else {
    doRender();
  }
}

function closeCredEditor() {
  const box = $('credEditor');
  box.classList.add('hidden');
  box.innerHTML = '';
}

async function saveCredMapping() {
  const connection_id = $('credConn')?.value;
  const auth_type = $('credAuthType')?.value;
  const principal = ($('credPrincipal')?.value || '').trim();
  const secret = $('credSecret')?.value || '';
  if (!connection_id) { toast('请选择数据源连接（先在 MCP 页创建）', 'err'); return; }
  if (!auth_type) { toast('请选择凭据类型', 'err'); return; }
  if (!secret) { toast('凭据必填（仅提交一次，之后不回显）', 'err'); return; }
  try {
    await api('/api/identity/mappings', {
      method: 'POST',
      body: JSON.stringify({
        user_id: _credTargetUserId(),
        connection_id,
        auth_type,
        principal: principal || null,
        secret,
      }),
    });
    closeCredEditor();
    toast('凭据映射已保存（凭据已本地加密存储）', 'ok');
    await loadCredentials();
  } catch (e) { toast('保存失败：' + e.message, 'err'); }
}

async function deleteCredMapping(id) {
  if (!confirm('删除该凭据映射？本地加密凭据将一并删除，此后对应系统的委托代查/联邦接入将被 403 拒绝（缺映射，不回退匿名）。')) return;
  try {
    await api('/api/identity/mappings/' + id, { method: 'DELETE' });
    toast('凭据映射已删除', 'ok');
    await loadCredentials();
  } catch (e) { toast('删除失败：' + e.message, 'err'); }
}

async function credCheckStatus(id) {
  try {
    const sj = await api('/api/identity/mappings/' + id + '/resolve-status');
    credStatusMap[id] = sj.data || {};
    renderCredentials(connList);
    const st = credStatusMap[id] || {};
    toast(st.has_secret ? '凭据状态：已加密存储，可解析' : '凭据状态：缺失/无法解密，请删除后重建', st.has_secret ? 'ok' : 'err');
  } catch (e) { toast('状态查询失败：' + e.message, 'err'); }
}


/* ============================================================
 * V2-14 Action 编排（M3-F）— no-code 三面板编辑器
 * 节点库 / 画布（拖拽＋端口连线）/ 属性面板；干跑；运行/确认/拒绝/恢复；SOP 生成；片段生成
 * 执行侧零 LLM 决策（INV-3）；能力缺口不静默丢弃（EP-14-05）
 * ============================================================ */
const ORCH = {
  workflows: [], actions: [],
  wf: null, nodes: [], edges: [],
  layout: {}, selNode: null, selEdge: null, pendingPort: null,
  runs: [], selRun: null, dirty: false, nodeSeq: 0,
};

const ORCH_NODE_META = {
  start:          { label: '开始',     color: 'border-emerald-500 bg-emerald-600/20' },
  end:            { label: '结束',     color: 'border-slate-500 bg-slate-600/20' },
  action:         { label: '动作',     color: 'border-blue-500 bg-blue-600/20' },
  branch:         { label: '分支',     color: 'border-amber-500 bg-amber-600/20' },
  confirm:        { label: '人工确认', color: 'border-purple-500 bg-purple-600/20' },
  capability_gap: { label: '能力缺口', color: 'border-rose-500 bg-rose-600/20' },
};

const ORCH_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'not_contains', 'in', 'not_in'];

async function loadOrchestration() {
  try {
    const [wj, aj] = await Promise.all([
      api('/api/orchestration/workflows?page=1&pageSize=100'),
      api('/api/actions?page=1&pageSize=100'),
    ]);
    ORCH.workflows = wj.data.items || [];
    ORCH.actions = aj.data.items || [];
    if (ORCH.wf) {
      const cur = ORCH.workflows.find(w => w.id === ORCH.wf.id);
      if (!cur) ORCH.wf = null; else ORCH.wf = cur;
    }
    if (!ORCH.wf && ORCH.workflows.length) ORCH.wf = ORCH.workflows[0];
    renderOrchWfList();
    renderOrchNodeLib();
    if (ORCH.wf) await orchSelectWorkflow(ORCH.wf.id, true);
    else { ORCH.nodes = []; ORCH.edges = []; ORCH.layout = {}; orchRenderCanvas(); orchRenderProps(); orchRenderWfHead(); orchLoadRuns(); }
  } catch (e) { toast('编排加载失败：' + e.message, 'err'); }
}

function renderOrchWfList() {
  const el = $('orchWfList'); if (!el) return;
  if (!ORCH.workflows.length) { el.innerHTML = '<div class="text-xs text-slate-500">暂无工作流，点「新建」或从 SOP 生成。</div>'; return; }
  el.innerHTML = ORCH.workflows.map(w => {
    const st = w.status || 'draft';
    const stCls = st === 'published' ? 'bg-emerald-500/20 text-emerald-300' : (st === 'archived' ? 'bg-slate-500/20 text-slate-400' : 'bg-blue-500/20 text-blue-300');
    const hasGap = (w.nodes || []).some(n => n.kind === 'capability_gap');
    return `<div onclick="orchSelectWorkflow('${w.id}')" class="cursor-pointer rounded border p-2 text-xs ${w.id === (ORCH.wf && ORCH.wf.id) ? 'border-blue-500 bg-blue-500/10' : 'border-slate-700 hover:border-slate-500'}">
      <div class="flex items-center gap-1"><span class="font-medium truncate">${esc(w.name)}</span>
        <span class="ml-auto px-1.5 py-0.5 rounded text-[10px] ${stCls}">${st === 'published' ? '已发布' : st === 'archived' ? '已归档' : '草稿'}</span></div>
      <div class="text-slate-500 mt-0.5 flex items-center gap-1">${(w.nodes || []).length} 节点
        ${hasGap ? '<span class="text-rose-400">含能力缺口（阻断发布）</span>' : ''}</div>
    </div>`;
  }).join('');
}

function renderOrchNodeLib() {
  const el = $('orchNodeLib'); if (!el) return;
  el.innerHTML = Object.entries(ORCH_NODE_META).map(([kind, m]) =>
    `<div draggable="true" ondragstart="orchLibDragStart(event,'${kind}')" onclick="orchAddNode('${kind}')"
      class="cursor-grab rounded border px-2 py-1.5 text-xs text-center hover:brightness-125 ${m.color}">${m.label}</div>`
  ).join('');
}

function orchLibDragStart(e, kind) { e.dataTransfer.setData('text/orch-kind', kind); e.dataTransfer.effectAllowed = 'copy'; }

async function orchNewWorkflow() {
  try {
    const r = await api('/api/orchestration/workflows', {
      method: 'POST',
      body: JSON.stringify({ name: '工作流 ' + (ORCH.workflows.length + 1), trigger: { type: 'manual' },
        nodes: [{ id: 'start', kind: 'start' }, { id: 'end', kind: 'end' }],
        edges: [{ id: 'e1', from: 'start', to: 'end' }] }),
    });
    toast('已创建：' + (r.data.name || ''), 'ok');
    ORCH.wf = r.data;
    await orchSelectWorkflow(r.data.id, true);
    await loadOrchestration();
  } catch (e) { toast('新建失败：' + e.message, 'err'); }
}

async function orchSelectWorkflow(id, keepCanvas) {
  try {
    const r = await api('/api/orchestration/workflows/' + id);
    ORCH.wf = r.data;
    ORCH.nodes = (ORCH.wf.nodes || []).map(n => JSON.parse(JSON.stringify(n)));
    ORCH.edges = (ORCH.wf.edges || []).map(e => JSON.parse(JSON.stringify(e)));
    ORCH.layout = {}; ORCH.selNode = null; ORCH.selEdge = null; ORCH.pendingPort = null; ORCH.dirty = false;
    ORCH.nodes.forEach((n, i) => { ORCH.layout[n.id] = { x: 60 + (i % 3) * 230, y: 60 + Math.floor(i / 3) * 130 }; });
    orchAutoLayout();
    renderOrchWfList(); orchRenderWfHead(); orchRenderCanvas(); orchRenderProps(); orchLoadRuns();
  } catch (e) { toast('加载工作流失败：' + e.message, 'err'); }
}

function orchRenderWfHead() {
  const name = $('orchWfName'), st = $('orchWfStatus');
  if (!name) return;
  if (!ORCH.wf) { name.textContent = '未选择工作流'; st.innerHTML = ''; return; }
  name.textContent = ORCH.wf.name + (ORCH.dirty ? '（未保存）' : '');
  const s = ORCH.wf.status || 'draft';
  st.innerHTML = `<span class="text-xs px-1.5 py-0.5 rounded ${s === 'published' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-500/20 text-slate-400'}">${s === 'published' ? '已发布' : '草稿'}</span>`;
}

function orchAddNode(kind, x, y) {
  if (!ORCH.wf) { toast('请先新建或选择工作流', 'err'); return; }
  ORCH.nodeSeq += 1;
  let id;
  do { id = (kind === 'start' ? 'start' : kind === 'end' ? 'end' : kind + ORCH.nodeSeq); }
  while (ORCH.nodes.some(n => n.id === id));
  const node = { id, kind, label: ORCH_NODE_META[kind].label };
  if (kind === 'action') Object.assign(node, { action_id: '', params: {}, failure_policy: 'retry', retry_max: 2 });
  if (kind === 'branch') Object.assign(node, { branches: {
    p1: { label: '条件1', condition: { logic: 'AND', rules: [] } },
    d: { label: '默认', is_default: true, condition: null },
  } });
  if (kind === 'confirm') Object.assign(node, { confirm_title: '请确认是否执行' });
  if (kind === 'capability_gap') Object.assign(node, { gap_reason: '该步骤暂无已绑定 Action 可支撑（能力缺口，发布被阻断）' });
  if (kind === 'start') node = { id, kind: 'start', label: '开始' };
  if (kind === 'end') node = { id, kind: 'end', label: '结束' };
  ORCH.nodes.push(node);
  ORCH.layout[id] = { x: x != null ? x : 80 + Math.random() * 300, y: y != null ? y : 80 + Math.random() * 300 };
  ORCH.selNode = id; ORCH.dirty = true;
  orchRenderCanvas(); orchRenderProps(); orchRenderWfHead();
}

function orchDelNode(id) {
  const idx = ORCH.nodes.findIndex(n => n.id === id);
  if (idx < 0) return;
  if ((ORCH.nodes[idx].kind === 'start' || ORCH.nodes[idx].kind === 'end') && ORCH.nodes.filter(n => n.kind === ORCH.nodes[idx].kind).length <= 1) {
    toast('start/end 各须保留一个', 'err'); return;
  }
  ORCH.nodes.splice(idx, 1);
  ORCH.edges = ORCH.edges.filter(e => e.from !== id && e.to !== id);
  delete ORCH.layout[id];
  ORCH.selNode = null; ORCH.dirty = true;
  orchRenderCanvas(); orchRenderProps();
}

function orchPortClick(e, nodeId, port) {
  e.stopPropagation();
  if (ORCH.pendingPort && ORCH.pendingPort.node === nodeId && ORCH.pendingPort.port === port) { ORCH.pendingPort = null; orchRenderCanvas(); return; }
  if (!ORCH.pendingPort) { ORCH.pendingPort = { node: nodeId, port: port || 'default' }; orchRenderCanvas(); return; }
  if (ORCH.pendingPort.node === nodeId) { ORCH.pendingPort = null; orchRenderCanvas(); return; }
  const fromPort = ORCH.pendingPort.port || 'default';
  const dup = ORCH.edges.some(ed => ed.from === ORCH.pendingPort.node && ed.to === nodeId && (ed.from_port || 'default') === fromPort);
  if (dup) { toast('该连线已存在', 'err'); }
  else {
    ORCH.edgeSeq = (ORCH.edgeSeq || 0) + 1;
    ORCH.edges.push({ id: 'e' + Date.now().toString(36) + ORCH.edgeSeq, from: ORCH.pendingPort.node, to: nodeId, from_port: fromPort === 'default' ? undefined : fromPort });
    ORCH.dirty = true;
  }
  ORCH.pendingPort = null;
  orchRenderCanvas();
}

function orchDelEdge(id) {
  ORCH.edges = ORCH.edges.filter(e => e.id !== id);
  ORCH.selEdge = null; ORCH.dirty = true;
  orchRenderCanvas();
}

const ORCH_NODE_W = 170;

function orchNodePorts(node) {
  if (node.kind === 'branch') return Object.keys(node.branches || {});
  return ['default'];
}

function orchRenderCanvas() {
  const box = $('orchNodes'); if (!box) return;
  box.innerHTML = ORCH.nodes.map(n => {
    const pos = ORCH.layout[n.id] || { x: 60, y: 60 };
    const m = ORCH_NODE_META[n.kind] || ORCH_NODE_META.action;
    const ports = orchNodePorts(n);
    const outs = ports.map((p, i) => {
      const active = ORCH.pendingPort && ORCH.pendingPort.node === n.id && (ORCH.pendingPort.port || 'default') === p;
      return `<div class="orch-port absolute -right-1.5 w-3 h-3 rounded-full cursor-pointer border border-slate-300 ${active ? 'bg-emerald-400' : 'bg-slate-400'} hover:bg-emerald-300"
        style="top:${22 + i * 22 - 6}px" title="输出端口 ${esc(p)}（点击→点目标输入端口连线）"
        onclick="orchPortClick(event,${JSON.stringify(n.id).replace(/"/g, '&quot;')},${JSON.stringify(p).replace(/"/g, '&quot;')})"></div>`;
    }).join('');
    let extra = '';
    if (n.kind === 'action') {
      const a = ORCH.actions.find(x => x.action_id === n.action_id);
      extra = a ? esc(a.name) + ' <span class="text-[10px] opacity-70">(' + (a.risk_level || 'high') + ')</span>' : '<span class="text-rose-300">未选择 Action</span>';
    } else if (n.kind === 'branch') {
      extra = ports.map(p => `<div class="text-[10px] opacity-80">${esc(p)}：${esc(((n.branches || {})[p] || {}).label || p)}${(n.branches || {})[p] && (n.branches[p]).is_default ? '（默认）' : ''}</div>`).join('');
    } else if (n.kind === 'capability_gap') {
      extra = '<div class="text-[10px] text-rose-200">发布被阻断（EP-14-05）</div>';
    } else if (n.kind === 'confirm') {
      extra = `<div class="text-[10px] opacity-80">${esc(n.confirm_title || '')}</div>`;
    }
    return `<div data-oid="${n.id}" class="orch-node absolute rounded-md border-2 shadow-lg select-none ${m.color} ${ORCH.selNode === n.id ? 'ring-2 ring-blue-400' : ''}"
      style="left:${pos.x}px;top:${pos.y}px;width:${ORCH_NODE_W}px;cursor:grab">
      <div class="px-2 py-1 rounded-t text-xs font-medium flex items-center gap-1">${m.label}<span class="opacity-70 truncate">· ${esc(n.label || n.id)}</span></div>
      <div class="px-2 py-1.5 text-xs min-h-[28px]">${extra}</div>
      <div class="orch-inport absolute -left-1.5 w-3 h-3 rounded-full bg-slate-300 border border-slate-500 cursor-pointer hover:bg-emerald-300" style="top:50%;transform:translateY(-50%)" title="输入端口"
        onclick="orchPortClick(event,'${n.id}',null)"></div>
      ${outs}
    </div>`;
  }).join('');
  box.querySelectorAll('.orch-node').forEach(el => orchBindNodeDrag(el));
  orchRenderEdges();
  const sel = $('orchFragmentAfter');
  if (sel) sel.innerHTML = '<option value="">锚点：流程末尾/起点</option>' +
    ORCH.nodes.map(n => `<option value="${n.id}">${esc(n.label || n.id)}（${n.kind}）</option>`).join('');
}

function orchBindNodeDrag(el) {
  const id = el.getAttribute('data-oid');
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.classList.contains('orch-port') || e.target.classList.contains('orch-inport')) return;
    const start = ORCH.layout[id] || { x: 60, y: 60 };
    const sx = e.clientX, sy = e.clientY;
    el.style.cursor = 'grabbing';
    el.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const x = Math.max(0, Math.min(1600, start.x + ev.clientX - sx));
      const y = Math.max(0, Math.min(980, start.y + ev.clientY - sy));
      ORCH.layout[id] = { x, y };
      el.style.left = x + 'px'; el.style.top = y + 'px';
      orchRenderEdges();
    };
    const up = (ev) => {
      el.style.cursor = 'grab';
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      ORCH.dirty = true;
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    ORCH.selNode = id; ORCH.selEdge = null;
    // 仅更新选中态样式，不重渲染画布 DOM（重渲染会使 el 被移除 → 丢失 pointer capture，拖拽失效）
    const box = el.parentElement;
    if (box) box.querySelectorAll('.orch-node').forEach(x => x.classList.remove('ring-2', 'ring-blue-400'));
    el.classList.add('ring-2', 'ring-blue-400');
    orchRenderProps();
  });
}

function orchPortCenter(nodeId, port, isOut) {
  const inner = $('orchCanvasInner');
  const el = isOut
    ? inner.querySelector(`.orch-node[data-oid="${nodeId}"] .orch-port[title*="${port}"]`)
    : inner.querySelector(`.orch-node[data-oid="${nodeId}"] .orch-inport`);
  const pos = ORCH.layout[nodeId] || { x: 60, y: 60 };
  if (el && inner) {
    const r = el.getBoundingClientRect(), ir = inner.getBoundingClientRect();
    return { x: r.left - ir.left + r.width / 2, y: r.top - ir.top + r.height / 2 };
  }
  const h = 64;
  return isOut ? { x: pos.x + ORCH_NODE_W + 6, y: pos.y + h / 2 } : { x: pos.x - 6, y: pos.y + h / 2 };
}

function orchRenderEdges() {
  const svg = $('orchEdgesSvg'); if (!svg) return;
  svg.querySelectorAll('.orch-edge-g').forEach(g => g.remove());
  const NS = 'http://www.w3.org/2000/svg';
  ORCH.edges.forEach(ed => {
    const p1 = orchPortCenter(ed.from, ed.from_port || 'default', true);
    const p2 = orchPortCenter(ed.to, null, false);
    const dx = Math.max(40, Math.abs(p2.x - p1.x) / 2);
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', 'orch-edge-g');
    g.style.cursor = 'pointer';
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', `M ${p1.x} ${p1.y} C ${p1.x + dx} ${p1.y}, ${p2.x - dx} ${p2.y}, ${p2.x} ${p2.y}`);
    path.setAttribute('style', ORCH.selEdge === ed.id ? 'stroke:var(--orch-edge-sel)' : 'stroke:var(--orch-edge)');
    path.setAttribute('stroke-width', ORCH.selEdge === ed.id ? 2.5 : 1.5);
    path.setAttribute('marker-end', 'url(#orchArrow)');
    g.appendChild(path);
    if (ed.from_port) {
      const t = document.createElementNS(NS, 'text');
      t.setAttribute('x', (p1.x + p2.x) / 2); t.setAttribute('y', (p1.y + p2.y) / 2 - 6);
      t.setAttribute('style', 'fill:var(--graph-edge-label)'); t.setAttribute('font-size', '11'); t.setAttribute('text-anchor', 'middle');
      t.textContent = ed.from_port;
      g.appendChild(t);
    }
    g.addEventListener('click', (e) => { e.stopPropagation(); ORCH.selEdge = ORCH.selEdge === ed.id ? null : ed.id; ORCH.selNode = null; orchRenderCanvas(); });
    svg.appendChild(g);
  });
}

document.addEventListener('dragover', (e) => {
  const c = $('orchCanvas');
  if (c && e.dataTransfer && [...e.dataTransfer.types].includes('text/orch-kind')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
});
document.addEventListener('drop', (e) => {
  const kind = e.dataTransfer && e.dataTransfer.getData('text/orch-kind');
  const c = $('orchCanvas');
  if (!kind || !c) return;
  e.preventDefault();
  const ir = $('orchCanvasInner').getBoundingClientRect();
  orchAddNode(kind, Math.max(0, e.clientX - ir.left - ORCH_NODE_W / 2), Math.max(0, e.clientY - ir.top - 20));
});

document.addEventListener('keydown', (e) => {
  if (_lastTab !== 'orchestration' || (ORCH.selNode === null && ORCH.selEdge === null)) return;
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    if (ORCH.selNode) orchDelNode(ORCH.selNode);
    else if (ORCH.selEdge) orchDelEdge(ORCH.selEdge);
  }
});

function orchAutoLayout() {
  if (!ORCH.nodes.length) return;
  const preds = {};
  ORCH.nodes.forEach(n => { preds[n.id] = []; });
  ORCH.edges.forEach(e => { if (preds[e.to]) preds[e.to].push(e.from); });
  const layer = {}, visited = {};
  const calc = (id, depth) => {
    if (visited[id]) return;
    visited[id] = true;
    layer[id] = Math.max(layer[id] || 0, depth);
    (ORCH.edges.filter(e => e.from === id).map(e => e.to)).forEach(t => calc(t, (layer[id] || 0) + 1));
  };
  const starts = ORCH.nodes.filter(n => n.kind === 'start').map(n => n.id);
  (starts.length ? starts : ORCH.nodes.map(n => n.id)).forEach(s => calc(s, 0));
  ORCH.nodes.forEach(n => { if (layer[n.id] == null) layer[n.id] = 0; });
  const byLayer = {};
  ORCH.nodes.forEach(n => { (byLayer[layer[n.id]] = byLayer[layer[n.id]] || []).push(n); });
  Object.entries(byLayer).forEach(([ly, arr]) => arr.forEach((n, i) => {
    ORCH.layout[n.id] = { x: 60 + (+ly) * 230, y: 80 + i * 130 };
  }));
  orchRenderCanvas();
}

/* ---------- 属性面板 ---------- */
function orchRenderProps() {
  const el = $('orchProps'); if (!el) return;
  if (!ORCH.wf) { el.innerHTML = '<div class="text-xs text-slate-500">先选择/新建工作流。</div>'; return; }
  if (!ORCH.selNode) {
    const t = ORCH.wf.trigger || { type: 'manual' };
    el.innerHTML = `
      <div><label class="text-xs text-slate-400">名称</label>
        <input id="orchWfName2" class="w-full text-sm" value="${esc(ORCH.wf.name || '')}" oninput="ORCH.wf.name=this.value;ORCH.dirty=true;orchRenderWfHead()"></div>
      <div><label class="text-xs text-slate-400">描述</label>
        <input id="orchWfDesc" class="w-full text-sm" value="${esc(ORCH.wf.description || '')}" oninput="ORCH.wf.description=this.value;ORCH.dirty=true"></div>
      <div class="pt-1 border-t border-slate-800 mt-2"><label class="text-xs text-slate-400">触发器</label>
        <select class="w-full text-sm mt-1" onchange="orchTriggerTypeChange(this.value)">
          <option value="manual" ${t.type === 'manual' ? 'selected' : ''}>手动</option>
          <option value="event" ${t.type === 'event' ? 'selected' : ''}>事件（业务事件总线）</option>
          <option value="cron" ${t.type === 'cron' ? 'selected' : ''}>定时（cron）</option>
        </select></div>
      <div id="orchTriggerExtra" class="space-y-2">${orchTriggerExtraHtml(t)}</div>
      <div class="text-xs text-slate-500 pt-2 border-t border-slate-800">选中画布节点后可编辑节点属性。</div>`;
    return;
  }
  const n = ORCH.nodes.find(x => x.id === ORCH.selNode);
  if (!n) { el.innerHTML = ''; return; }
  let html = `<div class="flex items-center gap-2 mb-1">
    <span class="text-xs font-medium">${ORCH_NODE_META[n.kind].label}</span>
    <span class="text-xs text-slate-500">${esc(n.id)}</span>
    <button class="ml-auto text-xs text-rose-400" onclick="orchDelNode('${n.id}')">删除</button></div>
    <div><label class="text-xs text-slate-400">标签</label>
      <input class="w-full text-sm" value="${esc(n.label || '')}" oninput="orchNodeField('${n.id}','label',this.value)"></div>`;
  if (n.kind === 'action') {
    html += `
      <div><label class="text-xs text-slate-400">Action（白名单内）</label>
        <select class="w-full text-sm" onchange="orchNodeField('${n.id}','action_id',this.value)">
          <option value="">— 请选择 —</option>
          ${ORCH.actions.map(a => `<option value="${a.action_id}" ${n.action_id === a.action_id ? 'selected' : ''}>${esc(a.name)}（${a.risk_level || 'high'}）</option>`).join('')}
        </select></div>
      <div><label class="text-xs text-slate-400">参数（key + 值来源）</label>
        <div class="space-y-1 mt-1" id="orchParamRows">${orchParamRowsHtml(n)}</div>
        <button class="btn-ghost text-xs mt-1" onclick="orchAddParamRow('${n.id}')">＋ 参数</button></div>
      <div><label class="text-xs text-slate-400">失败策略</label>
        <div class="flex gap-1">
          <select class="flex-1 text-sm" onchange="orchNodeField('${n.id}','failure_policy',this.value)">
            <option value="retry" ${n.failure_policy === 'retry' ? 'selected' : ''}>重试</option>
            <option value="skip" ${n.failure_policy === 'skip' ? 'selected' : ''}>跳过</option>
            <option value="abort" ${n.failure_policy === 'abort' ? 'selected' : ''}>终止</option>
          </select>
          <input type="number" min="0" max="10" class="w-14 text-sm" title="重试次数" value="${n.retry_max != null ? n.retry_max : 2}"
            onchange="orchNodeField('${n.id}','retry_max',parseInt(this.value||'0',10))"></div></div>`;
  }
  if (n.kind === 'branch') {
    const ports = Object.entries(n.branches || {});
    html += `<div><label class="text-xs text-slate-400">分支端口（按序求值，默认端口兜底）</label>
      <div class="space-y-2 mt-1">` + ports.map(([pid, b]) => `
        <div class="rounded border border-slate-700 p-2 space-y-1">
          <div class="flex items-center gap-1">
            <input class="w-14 text-sm" value="${esc(pid)}" title="端口ID（唯一）" onchange="orchBranchPortRename('${n.id}','${pid}',this.value)">
            <input class="flex-1 text-sm" value="${esc(b.label || '')}" placeholder="分支标签" oninput="orchBranchField('${n.id}','${pid}','label',this.value)">
            <label class="text-xs flex items-center gap-1 cursor-pointer"><input type="checkbox" ${b.is_default ? 'checked' : ''}
              onchange="orchBranchDefault('${n.id}','${pid}',this.checked)">默认</label>
            <button class="text-rose-400 text-xs" onclick="orchBranchDelPort('${n.id}','${pid}')">×</button>
          </div>
          ${b.is_default ? '' : `
          <select class="text-xs" onchange="orchBranchField('${n.id}','${pid}','logic',this.value)">
            <option value="AND" ${(!b.condition || b.condition.logic === 'AND') ? 'selected' : ''}>AND</option>
            <option value="OR" ${b.condition && b.condition.logic === 'OR' ? 'selected' : ''}>OR</option>
          </select>
          <div class="space-y-1" id="orchRules_${n.id}_${pid}">${orchRulesHtml(n, pid, b)}</div>
          <button class="btn-ghost text-xs" onclick="orchAddRule('${n.id}','${pid}')">＋ 条件（引用 trigger.x / node:nodeId.body.字段）</button>`}
        </div>`).join('') + `</div>
      <button class="btn-ghost text-xs mt-1" onclick="orchAddPort('${n.id}')">＋ 分支端口</button></div>`;
  }
  if (n.kind === 'confirm') {
    html += `<div><label class="text-xs text-slate-400">确认标题</label>
      <input class="w-full text-sm" value="${esc(n.confirm_title || '')}" oninput="orchNodeField('${n.id}','confirm_title',this.value)"></div>
      <div class="text-xs text-slate-500">高风险 Action 自动在此暂停并等待人工签核（超时 TTL 自动取消留痕）。</div>`;
  }
  if (n.kind === 'capability_gap') {
    html += `<div><label class="text-xs text-slate-400">缺口原因</label>
      <textarea class="w-full text-sm" rows="3" oninput="orchNodeField('${n.id}','gap_reason',this.value)">${esc(n.gap_reason || '')}</textarea></div>
      <div class="text-xs text-rose-400">含能力缺口的工作流发布被阻断（EP-14-05）；绑定对应 Action 后替换为 action 节点。</div>`;
  }
  el.innerHTML = html;
}

function orchTriggerExtraHtml(t) {
  if (t.type === 'event') return `
    <div><label class="text-xs text-slate-400">事件名</label>
      <input class="w-full text-sm" value="${esc(t.event_topic || '')}" oninput="orchTriggerField('event_topic',this.value)"></div>
    <div><label class="text-xs text-slate-400">必需上下文（逗号分隔）</label>
      <input class="w-full text-sm" value="${esc((t.required_ctx || []).join(','))}" oninput="orchTriggerField('required_ctx',this.value)"></div>
    <div class="text-xs text-slate-500">payload 字段经 trigger.字段 注入节点参数。</div>`;
  if (t.type === 'cron') return `
    <div><label class="text-xs text-slate-400">cron 表达式</label>
      <input class="w-full text-sm" value="${esc(t.cron_expr || '')}" oninput="orchTriggerField('cron_expr',this.value)" placeholder="* * * * *"></div>
    <div><label class="text-xs text-slate-400">静态 payload（JSON）</label>
      <input class="w-full text-sm" value="${esc(t.static_payload || '')}" oninput="orchTriggerField('static_payload',this.value)" placeholder='{"k":"v"}'></div>`;
  return '<div class="text-xs text-slate-500">手动运行：右上「运行」按钮（payload 可选）。</div>';
}

function orchTriggerTypeChange(type) {
  const t = Object.assign({}, ORCH.wf.trigger, { type });
  if (type === 'event') Object.assign(t, { event_topic: t.event_topic || '', required_ctx: t.required_ctx || [] });
  if (type === 'cron') Object.assign(t, { cron_expr: t.cron_expr || '', static_payload: t.static_payload || '' });
  ORCH.wf.trigger = t; ORCH.dirty = true; orchRenderProps();
}
function orchTriggerField(k, v) {
  const t = ORCH.wf.trigger = Object.assign({}, ORCH.wf.trigger);
  if (k === 'required_ctx') t.required_ctx = v.split(',').map(s => s.trim()).filter(Boolean);
  else if (k === 'static_payload') {
    const s = v.trim();
    if (!s) t.static_payload = '';
    else { try { t.static_payload = JSON.parse(s); } catch (e) { t.static_payload = s; } }
  } else t[k] = v;
  ORCH.dirty = true;
}

function orchNodeField(id, k, v) {
  const n = ORCH.nodes.find(x => x.id === id); if (!n) return;
  n[k] = v; ORCH.dirty = true; orchRenderWfHead();
  if (n.kind === 'branch' || k === 'label') orchRenderCanvas();
}

function orchParamRowsHtml(n) {
  const rows = Object.entries(n.params || {});
  if (!rows.length) return '<div class="text-xs text-slate-500">无参数</div>';
  return rows.map(([k, v]) => `
    <div class="flex gap-1">
      <input class="w-20 text-xs" value="${esc(k)}" title="参数名" onchange="orchParamRename('${n.id}','${esc(k)}',this.value)">
      <select class="w-20 text-xs" onchange="orchParamVType('${n.id}','${esc(k)}',this.value)">
        <option value="literal" ${(v.value_type || 'literal') === 'literal' ? 'selected' : ''}>字面量</option>
        <option value="field_ref" ${v.value_type === 'field_ref' ? 'selected' : ''}>上游字段</option>
        <option value="trigger_ctx" ${v.value_type === 'trigger_ctx' ? 'selected' : ''}>触发上下文</option>
      </select>
      <input class="flex-1 text-xs" value="${esc(v.value != null ? v.value : '')}" placeholder="${v.value_type === 'field_ref' ? 'node:节点ID.body.字段' : v.value_type === 'trigger_ctx' ? 'trigger.字段' : '值'}"
        oninput="orchParamValue('${n.id}','${esc(k)}',this.value)">
      <button class="text-rose-400 text-xs" onclick="orchParamDel('${n.id}','${esc(k)}')">×</button>
    </div>`).join('');
}
function _orchNode(id) { const n = ORCH.nodes.find(x => x.id === id); if (!n) return null; n.params = n.params || {}; return n; }
function orchAddParamRow(id) {
  const n = _orchNode(id); if (!n) return;
  let k = 'p' + Object.keys(n.params).length; while (n.params[k]) k = k + 'x';
  n.params[k] = { value_type: 'literal', value: '' };
  ORCH.dirty = true; orchRenderProps();
}
function orchParamRename(id, oldK, newK) {
  const n = _orchNode(id); if (!n || !newK || newK === oldK || n.params[newK]) return;
  n.params[newK] = n.params[oldK]; delete n.params[oldK];
  ORCH.dirty = true; orchRenderProps();
}
function orchParamVType(id, k, vt) { const n = _orchNode(id); if (!n) return; n.params[k] = Object.assign({}, n.params[k], { value_type: vt }); ORCH.dirty = true; }
function orchParamValue(id, k, v) { const n = _orchNode(id); if (!n) return; n.params[k] = Object.assign({}, n.params[k], { value: v }); ORCH.dirty = true; orchRenderWfHead(); }
function orchParamDel(id, k) { const n = _orchNode(id); if (!n) return; delete n.params[k]; ORCH.dirty = true; orchRenderProps(); }

function orchRulesHtml(n, pid, b) {
  const rules = (b.condition && b.condition.rules) || [];
  if (!rules.length) return '<div class="text-xs text-slate-500">无条件（恒真）</div>';
  return rules.map((r, i) => `
    <div class="flex gap-1">
      <input class="flex-1 text-xs" value="${esc(r.field || '')}" placeholder="node:节点ID.body.字段" oninput="orchRuleField('${n.id}','${pid}',${i},'field',this.value)">
      <select class="w-20 text-xs" onchange="orchRuleField('${n.id}','${pid}',${i},'op',this.value)">
        ${ORCH_OPS.map(op => `<option ${r.op === op ? 'selected' : ''}>${op}</option>`).join('')}
      </select>
      <input class="w-16 text-xs" value="${esc(r.value != null ? r.value : '')}" oninput="orchRuleField('${n.id}','${pid}',${i},'value',this.value)">
      <button class="text-rose-400 text-xs" onclick="orchRuleDel('${n.id}','${pid}',${i})">×</button>
    </div>`).join('');
}
function _orchBranch(n, pid) { if (!n) return null; n.branches = n.branches || {}; if (!n.branches[pid]) n.branches[pid] = { label: pid, condition: { logic: 'AND', rules: [] } }; return n.branches[pid]; }
function orchAddRule(id, pid) {
  const n = ORCH.nodes.find(x => x.id === id); const b = _orchBranch(n, pid); if (!b) return;
  b.condition = b.condition || { logic: 'AND', rules: [] };
  b.condition.rules.push({ field: '', op: 'eq', value: '' });
  ORCH.dirty = true; orchRenderProps();
}
function orchRuleField(id, pid, i, k, v) {
  const n = ORCH.nodes.find(x => x.id === id); const b = _orchBranch(n, pid); if (!b) return;
  b.condition = b.condition || { logic: 'AND', rules: [] };
  b.condition.rules[i] = Object.assign({}, b.condition.rules[i], { [k]: v });
  ORCH.dirty = true; orchRenderWfHead();
}
function orchRuleDel(id, pid, i) {
  const n = ORCH.nodes.find(x => x.id === id); const b = _orchBranch(n, pid); if (!b) return;
  b.condition = b.condition || { logic: 'AND', rules: [] };
  b.condition.rules.splice(i, 1);
  ORCH.dirty = true; orchRenderProps();
}
function orchBranchField(id, pid, k, v) {
  const n = ORCH.nodes.find(x => x.id === id); const b = _orchBranch(n, pid); if (!b) return;
  if (k === 'logic') { b.condition = Object.assign({}, b.condition, { logic: v }); }
  else b[k] = v;
  ORCH.dirty = true;
}
function orchBranchDefault(id, pid, isDefault) {
  const n = ORCH.nodes.find(x => x.id === id); if (!n) return;
  if (isDefault) Object.keys(n.branches).forEach(p => { n.branches[p].is_default = false; });
  n.branches[pid].is_default = isDefault;
  ORCH.dirty = true; orchRenderProps(); orchRenderCanvas();
}
function orchBranchPortRename(id, oldPid, newPid) {
  const n = ORCH.nodes.find(x => x.id === id); if (!n || !newPid || newPid === oldPid || n.branches[newPid]) return;
  n.branches[newPid] = n.branches[oldPid]; delete n.branches[oldPid];
  ORCH.edges.forEach(e => { if (e.from === id && e.from_port === oldPid) e.from_port = newPid; });
  ORCH.dirty = true; orchRenderProps(); orchRenderCanvas();
}
function orchBranchDelPort(id, pid) {
  const n = ORCH.nodes.find(x => x.id === id); if (!n) return;
  if (Object.keys(n.branches).length <= 1) { toast('至少保留一个分支端口', 'err'); return; }
  delete n.branches[pid];
  ORCH.edges = ORCH.edges.filter(e => !(e.from === id && e.from_port === pid));
  ORCH.dirty = true; orchRenderProps(); orchRenderCanvas();
}
function orchAddPort(id) {
  const n = ORCH.nodes.find(x => x.id === id); if (!n) return;
  let pid = 'p' + (Object.keys(n.branches).length + 1);
  while (n.branches[pid]) pid = pid + 'x';
  n.branches[pid] = { label: pid, condition: { logic: 'AND', rules: [] } };
  ORCH.dirty = true; orchRenderProps(); orchRenderCanvas();
}

/* ---------- 保存 / 干跑 / 发布 / 运行 ---------- */
function _orchSpec() {
  const t = ORCH.wf.trigger || { type: 'manual' };
  const trigger = { type: t.type };
  if (t.type === 'event') { trigger.event_topic = t.event_topic; trigger.required_ctx = t.required_ctx; }
  if (t.type === 'cron') {
    trigger.cron_expr = t.cron_expr;
    let sp = t.static_payload;
    if (typeof sp === 'string') {
      const s = sp.trim();
      try { sp = s ? JSON.parse(s) : {}; } catch (e) { sp = {}; }
    }
    trigger.static_payload = sp || {};
  }
  return { name: ORCH.wf.name, description: ORCH.wf.description || '', nodes: ORCH.nodes, edges: ORCH.edges, trigger };
}

async function orchSaveWorkflow() {
  if (!ORCH.wf) { toast('未选择工作流', 'err'); return; }
  try {
    const r = await api('/api/orchestration/workflows/' + ORCH.wf.id, { method: 'PUT', body: JSON.stringify(_orchSpec()) });
    ORCH.wf = r.data; ORCH.dirty = false;
    toast('已保存（DAG 校验通过）', 'ok');
    orchRenderWfHead(); renderOrchWfList();
  } catch (e) { toast('保存失败：' + e.message, 'err'); }
}

async function orchDryRun() {
  if (!ORCH.wf) { toast('未选择工作流', 'err'); return; }
  let payload = {};
  const raw = ($('orchRunPayload') || {}).value;
  if (raw && raw.trim()) { try { payload = JSON.parse(raw); } catch (e) { toast('payload 不是合法 JSON', 'err'); return; } }
  try {
    const r = await api('/api/orchestration/workflows/' + ORCH.wf.id + '/dry-run', { method: 'POST', body: JSON.stringify({ payload }) });
    const d = r.data || {};
    const box = $('orchDryRunBox'); box.classList.remove('hidden');
    const stCls = { ok: 'bg-emerald-500/20 text-emerald-300', preview: 'bg-emerald-500/20 text-emerald-300', preview_ok: 'bg-emerald-500/20 text-emerald-300',
      awaiting_confirmation: 'bg-amber-500/20 text-amber-300', gate_failed: 'bg-rose-500/20 text-rose-300',
      error: 'bg-rose-500/20 text-rose-300', capability_gap: 'bg-rose-500/20 text-rose-300', not_reached: 'bg-slate-600/40 text-slate-400' };
    $('orchDryRunResult').innerHTML = (d.nodes || []).map(n => {
      const out = n.output_preview !== undefined ? n.output_preview : (n.output !== undefined ? n.output : (n.ports ? { selected_port: n.selected_port || null } : null));
      const extra = [
        n.error ? '错误：' + n.error : '',
        n.note ? n.note : '',
        (n.unresolved_params || []).length ? '未解析参数：' + n.unresolved_params.join('、') : '',
      ].filter(Boolean).join(' · ');
      return `<div class="flex items-start gap-2 border-b border-slate-800/60 py-1">
        <span class="w-20 truncate text-slate-300">${esc(n.label || n.node_id || '')}</span>
        <span class="px-1.5 py-0.5 rounded text-[10px] shrink-0 ${stCls[n.status] || 'bg-slate-600/40 text-slate-300'}">${esc(n.status || '')}</span>
        <span class="text-slate-400 break-all">${esc(out ? JSON.stringify(out).slice(0, 160) : '-')}${extra ? '<div class="text-rose-300">' + esc(extra) + '</div>' : ''}</span>
      </div>`;
    }).join('') || '<div class="text-slate-500">无节点</div>';
    toast(d.valid === false ? '干跑：工作流校验未通过（见下方错误）' : '干跑完成（零外部调用）', d.valid === false ? 'err' : 'ok');
  } catch (e) { toast('干跑失败：' + e.message, 'err'); }
}

async function orchPublishToggle() {
  if (!ORCH.wf) return;
  const st = ORCH.wf.status || 'draft';
  try {
    const url = st === 'published'
      ? '/api/orchestration/workflows/' + ORCH.wf.id + '/un-publish'
      : '/api/orchestration/workflows/' + ORCH.wf.id + '/publish';
    const r = await api(url, { method: 'POST' });
    toast(((r.data || {}).status || '') === 'published' ? '已发布' : '已撤销发布', 'ok');
    ORCH.wf = Object.assign({}, ORCH.wf, r.data);
    orchRenderWfHead(); renderOrchWfList();
  } catch (e) { toast('操作失败：' + e.message, 'err'); }
}

async function orchRun() {
  if (!ORCH.wf) { toast('未选择工作流', 'err'); return; }
  let payload = {};
  const raw = ($('orchRunPayload') || {}).value;
  if (raw && raw.trim()) { try { payload = JSON.parse(raw); } catch (e) { toast('payload 不是合法 JSON', 'err'); return; } }
  try {
    const r = await api('/api/orchestration/workflows/' + ORCH.wf.id + '/run', { method: 'POST', body: JSON.stringify({ payload }) });
    toast('运行已提交：' + ((r.data || {}).status || ''), 'ok');
    ORCH.selRun = (r.data || {}).run_id || null;
    await orchLoadRuns();
  } catch (e) { toast('运行失败：' + e.message, 'err'); }
}

async function orchLoadRuns() {
  if (!ORCH.wf) { $('orchRunList').innerHTML = ''; return; }
  try {
    const r = await api('/api/orchestration/workflows/' + ORCH.wf.id + '/runs?page=1&pageSize=30');
    ORCH.runs = (r.data && r.data.items) || [];
    if (!ORCH.selRun && ORCH.runs.length) ORCH.selRun = ORCH.runs[0].run_id;
    renderOrchRunList();
    if (ORCH.selRun) orchShowRun(ORCH.selRun);
  } catch (e) { toast('运行记录加载失败：' + e.message, 'err'); }
}

function renderOrchRunList() {
  const el = $('orchRunList'); if (!el) return;
  if (!ORCH.runs.length) { el.innerHTML = '<div class="text-slate-500">暂无运行</div>'; return; }
  el.innerHTML = ORCH.runs.map(r => {
    const c = { succeeded: 'text-emerald-300', failed: 'text-rose-300', awaiting_confirmation: 'text-amber-300', interrupted: 'text-purple-300', cancelled: 'text-slate-400', aborted: 'text-rose-300' }[r.status] || 'text-slate-300';
    return `<div onclick="orchShowRun('${r.run_id}')" class="cursor-pointer rounded border px-2 py-1 ${r.run_id === ORCH.selRun ? 'border-blue-500 bg-blue-500/10' : 'border-slate-700'}">
      <span class="${c}">${esc(r.status)}</span> <span class="text-slate-500">${esc((r.started_at || '').replace('T', ' ').slice(0, 19))}</span>
      <span class="text-slate-500 ml-1">${esc(((r.trigger || {}).source || '') || '')}</span>
    </div>`;
  }).join('');
}

async function orchShowRun(runId) {
  ORCH.selRun = runId; renderOrchRunList();
  try {
    const r = await api('/api/orchestration/runs/' + runId);
    const run = r.data || {};
    $('orchRunDetail').classList.remove('hidden');
    $('orchRunMeta').textContent = `${run.status || ''} · ${((run.trigger || {}).source || '')} · ${run.started_at || ''}${run.finish_reason ? ' · ' + run.finish_reason : ''}`;
    const ns = run.node_states || {};
    const nstCls = { success: 'text-emerald-300', failed: 'text-rose-300', running: 'text-blue-300', awaiting_confirmation: 'text-amber-300' };
    $('orchRunNodes').innerHTML = Object.entries(ns).map(([nid, st]) =>
      `<div class="flex items-start gap-2 border-b border-slate-800/60 py-1">
        <span class="w-20 truncate text-slate-300">${esc(nid)}</span>
        <span class="px-1.5 py-0.5 rounded text-[10px] bg-slate-700/60 ${nstCls[st.status] || 'text-slate-300'}">${esc(st.status || '')}</span>
        <span class="text-slate-500 break-all flex-1">${esc(st.error || st.confirm_title || '').slice(0, 120)}</span>
      </div>`).join('');
    const acts = [];
    if (run.status === 'awaiting_confirmation' && run.pending_node) {
      acts.push(`<button class="btn-primary text-xs" onclick="orchConfirmRun('${run.pending_node}')">签核确认</button>
        <button class="btn-ghost text-xs" onclick="orchRejectRun('${run.pending_node}')">拒绝</button>`);
    }
    if (run.status === 'interrupted') acts.push(`<button class="btn-primary text-xs" onclick="orchResumeRun()">恢复（resume）</button>`);
    $('orchRunActions').innerHTML = acts.join('');
  } catch (e) { toast('运行详情失败：' + e.message, 'err'); }
}

async function orchConfirmRun(nodeId) {
  try {
    const r = await api(`/api/orchestration/runs/${ORCH.selRun}/confirm`, { method: 'POST', body: JSON.stringify({ node_id: nodeId, reason: '' }) });
    toast('已确认：' + ((r.data || {}).status || ''), 'ok'); await orchShowRun(ORCH.selRun);
  } catch (e) { toast('确认失败：' + e.message, 'err'); }
}
async function orchRejectRun(nodeId) {
  const reason = prompt('拒绝原因（留痕）：') || '';
  try {
    const r = await api(`/api/orchestration/runs/${ORCH.selRun}/reject`, { method: 'POST', body: JSON.stringify({ node_id: nodeId, reason }) });
    toast('已拒绝：' + ((r.data || {}).status || ''), 'ok'); await orchShowRun(ORCH.selRun);
  } catch (e) { toast('拒绝失败：' + e.message, 'err'); }
}
async function orchResumeRun() {
  try {
    const r = await api(`/api/orchestration/runs/${ORCH.selRun}/resume`, { method: 'POST' });
    toast('已恢复：' + ((r.data || {}).status || ''), 'ok'); await orchShowRun(ORCH.selRun);
  } catch (e) { toast('恢复失败：' + e.message, 'err'); }
}

/* ---------- SOP 生成 / 片段生成 ---------- */
async function orchGenerate() {
  const text = ($('orchSopText') || {}).value || '';
  if (!text.trim()) { toast('请粘贴 SOP / skill 文本', 'err'); return; }
  const body = { text, source_type: $('orchSopType').value };
  const name = ($('orchSopName') || {}).value.trim();
  if (name) body.name = name;
  try {
    const r = await api('/api/orchestration/workflows/generate', { method: 'POST', body: JSON.stringify(body) });
    const d = r.data || {};
    toast(`草稿已生成：${(d.nodes || []).length} 节点 / 缺口 ${d.gap_count != null ? d.gap_count : '?'}`, 'ok');
    await orchSelectWorkflow(d.id, true);
    await loadOrchestration();
  } catch (e) { toast('生成失败：' + e.message, 'err'); }
}

function orchToggleFragment() {
  const box = $('orchFragmentBox'); box.classList.toggle('hidden');
}

async function orchGenerateFragment() {
  if (!ORCH.wf) { toast('未选择工作流', 'err'); return; }
  const intent = ($('orchFragmentIntent') || {}).value || '';
  if (!intent.trim()) { toast('请输入意图', 'err'); return; }
  const after = $('orchFragmentAfter').value || undefined;
  try {
    const r = await api(`/api/orchestration/workflows/${ORCH.wf.id}/generate-fragment`, { method: 'POST', body: JSON.stringify({ intent, after_node: after }) });
    toast('片段已并入草稿（grounding 校验通过）', 'ok');
    await orchSelectWorkflow(ORCH.wf.id, true);
  } catch (e) { toast('片段生成失败：' + e.message, 'err'); }
}

/* =============================================================
 * V2-02 跨本体对齐（M4-A②）：候选检测 / 等价声明 / 多 owner 会签 / 冲突权威源决策
 * 数据源同 MCP alignment_candidates / alignment_declarations（REST 按用户可见性过滤）
 * ============================================================= */
const ALIGN = { cands: [], decls: [], decl: null, sel: null, expanded: null };
const ALIGN_STATUS_CLS = {
  pending: 'bg-amber-500/20 text-amber-300',
  approved: 'bg-emerald-500/20 text-emerald-300',
  rejected: 'bg-rose-500/20 text-rose-300',
  withdrawn: 'bg-slate-600/40 text-slate-400',
};
const ALIGN_STATUS_CN = { pending: '待会签', approved: '已生效', rejected: '已拒绝', withdrawn: '已撤回' };
const ALIGN_SIGNAL_CN = { key_overlap: '键重叠', common_origin: '共同来源', semantic: '语义相似', structural: '结构相似' };
const ALIGN_TYPE_CLS = {
  primary_key: 'bg-rose-500/20 text-rose-300',
  required: 'bg-amber-500/20 text-amber-300',
  value_domain: 'bg-blue-500/20 text-blue-300',
};

async function alignDetect() {
  try {
    const r = await api('/api/alignment/candidates', { method: 'POST' });
    const d = r.data || {};
    ALIGN.cands = d.candidates || [];
    renderAlignCands();
  } catch (e) { toast('候选检测失败：' + e.message, 'err'); }
}

function _alignSigBar(v) {
  const pct = Math.max(0, Math.min(100, Math.round((v || 0) * 100)));
  const color = (v || 0) >= 0.6 ? 'bg-emerald-500' : (v || 0) >= 0.3 ? 'bg-amber-500' : 'bg-slate-600';
  return `<div class="h-1.5 w-full rounded bg-slate-800"><div class="h-1.5 rounded ${color}" style="width:${pct}%"></div></div>`;
}

function _alignPairRows(p) {
  return Object.keys(ALIGN_SIGNAL_CN).map(k => `
    <div class="grid grid-cols-[88px_1fr_40px] items-center gap-2">
      <span class="text-slate-400">${ALIGN_SIGNAL_CN[k]}</span>
      ${_alignSigBar(p.signals ? p.signals[k] : 0)}
      <span class="text-right text-slate-300">${Math.round(((p.signals ? p.signals[k] : 0) || 0) * 100)}%</span>
    </div>`).join('');
}

function _alignPairEvidence(p) {
  const ev = p.evidence || {};
  return Object.keys(ALIGN_SIGNAL_CN).filter(k => ev[k]).map(k => ALIGN_SIGNAL_CN[k] + '：' + esc(ev[k])).join('<br>');
}

function renderAlignCands() {
  const el = $('alignCands'); if (!el) return;
  if (!ALIGN.cands.length) {
    el.innerHTML = '<div class="text-xs text-slate-500">无候选对齐对（可能无可同时可见的本体对，或信号不足）</div>';
    return;
  }
  el.innerHTML = ALIGN.cands.map(c => {
    const id = 'alignCand_' + c.ontology_a + '_' + c.ontology_b;
    const pairs = (c.object_pairs || []).map(p => `
      <div class="rounded bg-slate-800/40 p-2 mb-1">
        <div class="flex items-center gap-2 mb-1">
          <span class="text-slate-200">${esc(p.object_a_name || p.object_a)} ⇄ ${esc(p.object_b_name || p.object_b)}</span>
          <span class="text-[10px] text-slate-500">对置信度 ${Math.round((p.confidence || 0) * 100)}%</span>
        </div>
        ${_alignPairRows(p)}
        ${_alignPairEvidence(p) ? `<div class="text-[10px] text-slate-500 mt-1 leading-relaxed">${_alignPairEvidence(p)}</div>` : ''}
      </div>`).join('');
    return `
    <div class="rounded border border-slate-700 mb-2 overflow-hidden">
      <div class="flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-slate-800/40" onclick="alignToggleCand('${id}')">
        <span class="text-slate-200 font-medium truncate">${esc(c.ontology_a_name || c.ontology_a)} ⇄ ${esc(c.ontology_b_name || c.ontology_b)}</span>
        <span class="px-1.5 py-0.5 rounded text-[10px] bg-blue-500/20 text-blue-300 shrink-0">置信度 ${Math.round((c.confidence || 0) * 100)}%</span>
        ${c.repropose ? '<span class="px-1.5 py-0.5 rounded text-[10px] bg-purple-500/20 text-purple-300 shrink-0">重提（证据显著变化）</span>' : ''}
        <span class="ml-auto flex gap-1 shrink-0">
          <button class="btn-ghost text-xs" onclick="event.stopPropagation();alignDeclareCandidate('${c.ontology_a}','${c.ontology_b}')">发起等价声明</button>
          <span class="text-slate-500 text-xs">${ALIGN.expanded === id ? '▾' : '▸'}</span>
        </span>
      </div>
      <div id="${id}_body" class="px-3 pb-2 ${ALIGN.expanded === id ? '' : 'hidden'}">${pairs}</div>
    </div>`;
  }).join('');
}

function alignToggleCand(id) {
  ALIGN.expanded = ALIGN.expanded === id ? null : id;
  renderAlignCands();
}

async function alignDeclareCandidate(ontA, ontB) {
  const c = ALIGN.cands.find(x => x.ontology_a === ontA && x.ontology_b === ontB);
  if (!c) return;
  if (!confirm('以候选对「' + (c.ontology_a_name || ontA) + ' ⇄ ' + (c.ontology_b_name || ontB) +
    '」发起等价声明？\n\n将进入多 owner 会签流程（一票否决；属性冲突须先指定权威源）。')) return;
  try {
    const r = await api('/api/alignment/declarations', {
      method: 'POST',
      body: JSON.stringify({
        ontology_a: ontA, ontology_b: ontB,
        object_pairs: (c.object_pairs || []).slice(0, 3).map(p => ({ object_a: p.object_a, object_b: p.object_b, attribute_pairs: [] })),
        candidate: { confidence: c.confidence },
        repropose: !!c.repropose,
      }),
    });
    toast('声明已创建，进入会签', 'ok');
    await alignLoadDecls();
    await alignOpen((r.data || {}).id);
  } catch (e) { toast('声明失败：' + e.message, 'err'); }
}

async function alignLoadDecls() {
  const status = ($('alignStatus') || {}).value || '';
  try {
    const r = await api('/api/alignment/declarations' + (status ? '?status=' + encodeURIComponent(status) : ''));
    ALIGN.decls = (r.data && r.data.items) || [];
    renderAlignDecls();
  } catch (e) { toast('声明加载失败：' + e.message, 'err'); }
}

function _alignCanSign(r, me) {
  if (!me) return false;
  if (me.username === r.owner) return true;
  return me.role === 'admin' && !r.present; // owner 缺位时 admin 可代行
}

function renderAlignDecls() {
  const el = $('alignDecls'); if (!el) return;
  if (!ALIGN.decls.length) { el.innerHTML = '<div class="text-xs text-slate-500">暂无声明</div>'; return; }
  el.innerHTML = ALIGN.decls.map(d => {
    const unresolved = (d.conflicts || []).filter(c => !c.resolution).length;
    const reqs = d.signers_required || [];
    const signed = (d.signatures || []).filter(s => s.decision === 'approve').length;
    return `
    <div class="rounded border px-3 py-2 mb-2 cursor-pointer ${d.id === ALIGN.sel ? 'border-blue-500 bg-blue-500/10' : 'border-slate-700'}" onclick="alignOpen('${d.id}')">
      <div class="flex items-center gap-2">
        <span class="text-slate-200 font-medium truncate">${esc(d.ontology_a_name || d.ontology_a)} ⇄ ${esc(d.ontology_b_name || d.ontology_b)}</span>
        <span class="px-1.5 py-0.5 rounded text-[10px] shrink-0 ${ALIGN_STATUS_CLS[d.status] || ''}">${ALIGN_STATUS_CN[d.status] || d.status}</span>
      </div>
      <div class="text-[10px] text-slate-500 mt-1 flex items-center gap-3">
        <span>会签 ${signed}/${reqs.length}</span>
        <span class="${unresolved ? 'text-rose-400' : ''}">${unresolved ? '冲突 ' + unresolved + ' 未决策' : '无未决冲突'}</span>
        <span>提交 ${esc(d.submitted_by || '')}</span>
      </div>
    </div>`;
  }).join('');
}

async function alignOpen(declId) {
  ALIGN.sel = declId;
  renderAlignDecls();
  try {
    const r = await api('/api/alignment/declarations/' + declId);
    ALIGN.decl = r.data;
    renderAlignDetail();
    const card = $('alignDetailCard');
    if (card) card.style.display = '';
  } catch (e) { toast('声明详情加载失败：' + e.message, 'err'); }
}

function renderAlignDetail() {
  const d = ALIGN.decl;
  const el = $('alignDetail');
  if (!d || !el) return;
  const me = _meUser() || {};
  const reqs = d.signers_required || [];
  const unresolved = (d.conflicts || []).filter(c => !c.resolution);
  let html = `
  <div class="flex items-center gap-2 mb-2 flex-wrap">
    <h3 class="font-medium text-sm text-slate-200">${esc(d.ontology_a_name || d.ontology_a)} ⇄ ${esc(d.ontology_b_name || d.ontology_b)}</h3>
    <span class="px-1.5 py-0.5 rounded text-[10px] ${ALIGN_STATUS_CLS[d.status] || ''}">${ALIGN_STATUS_CN[d.status] || d.status}</span>
    <span class="text-[10px] text-slate-500">置信度 ${Math.round((d.last_confidence || 0) * 100)}% · 提交人 ${esc(d.submitted_by || '')} · ${esc(d.submitted_at || '')}</span>
    ${d.status === 'pending' && me.username === d.submitted_by ? `<button class="btn-ghost text-xs ml-auto" onclick="alignWithdraw('${d.id}')">撤回声明</button>` : ''}
  </div>`;
  if (d.status === 'rejected' && d.reject_reason) {
    html += `<div class="text-xs text-rose-300 mb-2">拒绝原因（一票否决）：${esc(d.reject_reason)}</div>`;
  }
  html += `<div class="text-xs text-slate-400 mb-1">对象对（${(d.object_pairs || []).length}）</div>
  <div class="grid grid-cols-1 md:grid-cols-2 gap-2 mb-3">` + (d.object_pairs || []).map(p => `
    <div class="rounded bg-slate-800/40 p-2">
      <div class="flex items-center gap-2">
        <span class="text-slate-200">${esc(p.object_a || '')} ⇄ ${esc(p.object_b || '')}</span>
        <span class="text-[10px] text-slate-500">${p.confidence != null ? '对置信度 ' + Math.round((p.confidence || 0) * 100) + '%' : ''}</span>
      </div>
      ${(p.attribute_pairs || []).length
        ? `<div class="text-[10px] text-slate-500 mt-1">${p.attribute_pairs.map(a => esc(a.attr_a || '') + ' ⇄ ' + esc(a.attr_b || '')).join('；')}</div>`
        : '<div class="text-[10px] text-slate-600 mt-1">无属性级映射（对象级等价声明）</div>'}
    </div>`).join('') + '</div>';

  html += `<div class="text-xs text-slate-400 mb-1">属性冲突（${(d.conflicts || []).length}）${unresolved.length ? ` <span class="text-rose-400">${unresolved.length} 未决策——须先指定权威源才可批准（不自动合并）</span>` : ''}</div>`;
  if (!(d.conflicts || []).length) {
    html += '<div class="text-xs text-slate-500 mb-3">未检测到属性冲突（值域 / 必填 / 主键一致）</div>';
  } else {
    html += '<div class="mb-3 space-y-1">' + (d.conflicts || []).map((c, i) => `
      <div class="flex items-center gap-2 rounded bg-slate-800/40 px-2 py-1.5">
        <span class="px-1 rounded text-[10px] shrink-0 ${ALIGN_TYPE_CLS[c.type] || 'bg-slate-600/40 text-slate-300'}">${esc(c.type)}</span>
        <span class="text-slate-300 flex-1">${esc(c.detail || '')} <span class="text-slate-500">（${esc(c.attr_a || '')} ⇄ ${esc(c.attr_b || '')}）</span></span>
        ${c.resolution
          ? `<span class="text-emerald-300 text-[10px] shrink-0">已决策：以 ${c.resolution === 'a' ? 'A' : 'B'} 为准（${esc(c.resolved_by || '')}）</span>`
          : (d.status === 'pending' ? `
            <button class="btn-ghost text-xs shrink-0" onclick="alignResolve('${d.id}',${i},'a')">以 A 为准</button>
            <button class="btn-ghost text-xs shrink-0" onclick="alignResolve('${d.id}',${i},'b')">以 B 为准</button>` : '')}
      </div>`).join('') + '</div>';
  }

  html += `<div class="text-xs text-slate-400 mb-1">会签（required ${reqs.length} · 全批准生效，一票否决；owner 缺位时租户管理员可代行）</div>
  <div class="space-y-1">` + reqs.map(r => {
    const sig = (d.signatures || []).find(s => s.owner === r.owner && (s.ontology_id || '') === (r.ontology_id || ''));
    let state;
    if (sig) {
      state = sig.decision === 'approve'
        ? `<span class="text-emerald-300 text-[10px]">已批准${sig.role === 'tenant_admin_proxy' ? '（代行缺位 owner，原因：' + esc(sig.proxy_reason || '') + '）' : ''}${sig.comment ? ' · “' + esc(sig.comment) + '”' : ''}</span>`
        : `<span class="text-rose-300 text-[10px]">已拒绝${sig.comment ? ' · “' + esc(sig.comment) + '”' : ''}</span>`;
    } else {
      state = r.present
        ? (d.status === 'pending' ? '<span class="text-slate-400 text-[10px]">待会签</span>' : '<span class="text-slate-500 text-[10px]">已终态未签</span>')
        : '<span class="text-amber-300 text-[10px]">owner 账号缺位（租户管理员可代行）</span>';
    }
    const canSign = d.status === 'pending' && !sig && _alignCanSign(r, me);
    return `
    <div class="flex items-center gap-2 rounded bg-slate-800/40 px-2 py-1.5">
      <span class="text-slate-200 w-36 truncate shrink-0" title="${esc(r.ontology_id || '')}">${esc(r.owner || '')}</span>
      <span class="text-[10px] text-slate-500 truncate flex-1">本体 ${esc(r.ontology_id || '')}${(r.objects || []).length ? '（对象：' + (r.objects || []).map(esc).join('、') + '）' : ''}</span>
      ${state}
      ${canSign ? `
        <button class="btn-ghost text-xs shrink-0" onclick="alignSign('${d.id}','approve','${esc(r.owner || '')}')">批准</button>
        <button class="btn-ghost text-xs shrink-0" onclick="alignSign('${d.id}','reject','${esc(r.owner || '')}')">拒绝</button>` : ''}
    </div>`;
  }).join('') + '</div>';
  el.innerHTML = html;
}

async function alignSign(declId, decision, signerOwner) {
  const me = _meUser() || {};
  let comment = '';
  let proxyReason = '';
  const isProxy = signerOwner !== me.username; // 后端按 username 定位 signer；非 owner 即代行路径
  if (decision === 'reject') {
    comment = prompt('拒绝原因（留痕，作为一票否决理由）：') || '';
    if (comment === null) return;
  } else if (isProxy) {
    comment = prompt('意见（可选，留痕）：') || '';
    if (comment === null) return;
  }
  if (isProxy) {
    proxyReason = prompt('owner 账号缺位，租户管理员代行会签——请填写代行原因（必填，留审计）：') || '';
    if (!proxyReason.trim()) { toast('代行必须填写原因', 'err'); return; }
  }
  try {
    const r = await api('/api/alignment/declarations/' + declId + '/sign', {
      method: 'POST',
      body: JSON.stringify({ decision, comment, proxy_reason: proxyReason }),
    });
    ALIGN.decl = r.data;
    const st = (r.data || {}).status;
    toast(st === 'approved' ? '会签完成，等价声明已生效' : st === 'rejected' ? '已拒绝（一票否决）' : '会签已记录（待其余 owner）', 'ok');
    renderAlignDetail();
    await alignLoadDecls();
  } catch (e) { toast('会签失败：' + e.message, 'err'); }
}

async function alignResolve(declId, idx, resolution) {
  if (!confirm('将该属性冲突的权威源指定为「' + (resolution === 'a' ? '本体 A（' + esc((ALIGN.decl || {}).ontology_a_name || '') + '）' : '本体 B（' + esc((ALIGN.decl || {}).ontology_b_name || '') + '）') + '」？\n\n决策后不可自动合并，结果留审计。')) return;
  try {
    const r = await api('/api/alignment/declarations/' + declId + '/conflicts/' + idx + '/resolve', {
      method: 'POST', body: JSON.stringify({ resolution }),
    });
    ALIGN.decl = r.data;
    toast('冲突已决策（权威源：' + (resolution === 'a' ? 'A' : 'B') + '）', 'ok');
    renderAlignDetail();
    await alignLoadDecls();
  } catch (e) { toast('冲突决策失败：' + e.message, 'err'); }
}

async function alignWithdraw(declId) {
  if (!confirm('撤回该等价声明？（仅提交人可撤回，撤回后该本体对可重新声明）')) return;
  try {
    const r = await api('/api/alignment/declarations/' + declId + '/withdraw', { method: 'POST' });
    ALIGN.decl = r.data;
    toast('声明已撤回', 'ok');
    renderAlignDetail();
    await alignLoadDecls();
  } catch (e) { toast('撤回失败：' + e.message, 'err'); }
}

// =========================================================================
// 跨本体融合（V2-02 / M4-A③）：融合申请/会签/执行 + 虚拟融合查询 + 版本管理
// =========================================================================
const FU = { requests: [], versions: [], verOnt: null };

function fuEnsureOntologies() {
  if (state.ontologies && state.ontologies.length) return Promise.resolve(state.ontologies);
  return loadOntologies().then(() => state.ontologies);
}

function fuOntName(id) {
  const o = (state.ontologies || []).find(x => x.id === id);
  return o ? o.name : (id || '').slice(0, 8);
}

async function fuLoad() {
  const status = ($('fuStatus') || {}).value || '';
  try {
    const r = await api('/api/fusion/requests' + (status ? '?status=' + encodeURIComponent(status) : ''));
    FU.requests = (r.data && r.data.items) || [];
    renderFuRequests();
    renderFuQueryTargets();
  } catch (e) { toast('加载融合申请失败：' + e.message, 'err'); }
}

function renderFuRequests() {
  const el = $('fuRequests');
  if (!el) return;
  if (!FU.requests.length) { el.innerHTML = '<div class="text-slate-500">暂无融合申请</div>'; return; }
  const stBadge = { pending: '⏳ 待会签', approved: '✅ 已生效', rejected: '❌ 已拒绝', withdrawn: '↩ 已撤回' };
  el.innerHTML = FU.requests.map(r => {
    const st = r.status || '';
    const sreq = r.signers_required || [];
    const sigs = r.signatures || [];
    const sigOf = s => sigs.find(x => (x.owner || x.signed_for) === s.owner);
    const done = sreq.filter(s => sigOf(s) && sigOf(s).decision === 'approve').length;
    const groups = (r.object_groups || []).map(g => (g.canonical_name || '?') + '(' + (g.objects || []).length + '源/' + (g.attribute_mappings || []).length + '属性)');
    let actions = '';
    if (st === 'pending') {
      actions = '<button class="btn" type="button" onclick="fuSign(\'' + r.id + '\',\'approve\')">会签通过</button> ' +
        '<button class="btn secondary" type="button" onclick="fuSign(\'' + r.id + '\',\'reject\')">拒绝</button> ' +
        '<button class="btn secondary" type="button" onclick="fuWithdraw(\'' + r.id + '\')">撤回</button>';
    } else if (st === 'approved') {
      actions = (r.target_ontology_id
        ? '<button class="btn" type="button" onclick="fuExecute(\'' + r.id + '\')">重执行（源当前状态）</button> '
        : '<button class="btn" type="button" onclick="fuExecute(\'' + r.id + '\')">执行融合（物化派生本体）</button>') +
        '<button class="btn secondary" type="button" onclick="fuWithdraw(\'' + r.id + '\')">撤回</button>';
    }
    return '<div class="border border-slate-700/60 rounded-lg p-2 mb-2">' +
      '<div class="flex items-center justify-between flex-wrap gap-1">' +
      '<div><span class="text-slate-200 font-medium">' + esc(r.name || '') + '</span> <span class="text-slate-400">' + (stBadge[st] || st) + '</span></div>' +
      '<div class="flex gap-1 flex-wrap">' + actions + '</div></div>' +
      '<div class="text-slate-400 mt-1">源本体：' + esc((r.source_ontologies || []).map(fuOntName).join(' ＋ ')) +
      (r.target_ontology_id ? ' → 融合本体 ' + esc(String(r.target_ontology_id).slice(0, 8)) + '（版本管理见右）' : '') + '</div>' +
      '<div class="text-slate-500">等价映射：' + (groups.length ? esc(groups.join('；')) : '—') + '</div>' +
      '<div class="text-slate-500">会签 ' + done + '/' + sreq.length + '：' +
      esc(sreq.map(s => { const x = sigOf(s); return (s.owner || '(缺位)') + (x ? (x.decision === 'approve' ? ' ✓' : ' ✗') : ' ·'); }).join('  ')) + '</div>' +
      (r.reject_reason ? '<div class="text-rose-400">拒绝原因：' + esc(r.reject_reason) + '</div>' : '') +
      '</div>';
  }).join('');
}

function renderFuQueryTargets() {
  const sel = $('fuQueryTarget');
  if (!sel) return;
  const done = FU.requests.filter(r => r.status === 'approved' && r.target_ontology_id);
  sel.innerHTML = '<option value="">— 选择已物化的融合申请 —</option>' +
    done.map(r => '<option value="' + r.id + '">' + esc(r.name || r.id.slice(0, 8)) + '（融合本体 ' + String(r.target_ontology_id).slice(0, 8) + '）</option>').join('');
  if (done.length && !FU.verOnt) {
    FU.verOnt = done[0].target_ontology_id;
    fuLoadVersions(FU.verOnt);
  }
}

async function fuCreate() {
  await fuEnsureOntologies();
  const actives = (state.ontologies || []).filter(o => (o.status || 'active') === 'active');
  if (actives.length < 2) { toast('已发布（active）本体不足 2 个，融合需要至少 2 个已发布源本体', 'err'); return; }
  const sel = prompt('选择源本体（输入编号，空格分隔，至少 2 个；等价映射将自动取自已生效对齐声明）：\n\n' +
    actives.map((o, i) => (i + 1) + '. ' + o.name + (o.owner ? '（owner: ' + o.owner + '）' : '')).join('\n'), '1 2');
  if (sel === null) return;
  const ids = sel.split(/[\s,，、;；]+/).filter(Boolean)
    .map(s => parseInt(s, 10)).filter(n => n >= 1 && n <= actives.length)
    .map(n => actives[n - 1].id);
  if (new Set(ids).size < 2) { toast('请至少选择 2 个不同源本体', 'err'); return; }
  const name = prompt('融合本体名称（可留空自动生成）：', '');
  if (name === null) return;
  try {
    await api('/api/fusion/requests', { method: 'POST', body: JSON.stringify({ name: name || null, source_ontologies: ids }) });
    toast('融合申请已创建，进入会签', 'ok');
    await fuLoad();
  } catch (e) { toast('发起融合失败：' + e.message, 'err'); }
}

async function fuSign(id, decision) {
  const comment = prompt(decision === 'approve' ? '会签通过（意见可选）：' : '会签拒绝（须填写理由，一票否决）：', '');
  if (comment === null) return;
  if (decision === 'reject' && !(comment || '').trim()) { toast('拒绝须填写理由', 'err'); return; }
  try {
    let r;
    try {
      r = await api('/api/fusion/requests/' + id + '/sign', { method: 'POST', body: JSON.stringify({ decision, comment }) });
    } catch (e2) {
      if (!/代行|proxy/i.test(e2.message)) throw e2;
      const proxyReason = prompt('您不在会签方中。租户管理员可代签缺位 owner（填写代行理由）：');
      if (!proxyReason) throw e2;
      r = await api('/api/fusion/requests/' + id + '/sign', { method: 'POST', body: JSON.stringify({ decision, comment, proxy_reason: proxyReason }) });
    }
    const st = (r.data || {}).status;
    toast(st === 'approved' ? '会签完成，融合申请已生效（可执行融合物化派生本体）' : st === 'rejected' ? '已拒绝（一票否决）' : '会签已记录（待其余 owner）', 'ok');
    await fuLoad();
  } catch (e) { toast('会签失败：' + e.message, 'err'); }
}

async function fuWithdraw(id) {
  if (!confirm('撤回该融合申请？（仅发起人/管理员，撤回后可重新发起）')) return;
  try {
    await api('/api/fusion/requests/' + id + '/withdraw', { method: 'POST' });
    toast('融合申请已撤回（已物化的融合本体保留）', 'ok');
    await fuLoad();
  } catch (e) { toast('撤回失败：' + e.message, 'err'); }
}

async function fuExecute(id) {
  if (!confirm('执行融合：按源本体当前状态生成/更新融合本体（TBox 合并，实例/快照不动；无变化则版本不变）。继续？')) return;
  try {
    const r = await api('/api/fusion/requests/' + id + '/execute', { method: 'POST', body: JSON.stringify({}) });
    const d = r.data || {};
    toast(d.changed ? '融合已' + (d.initial ? '物化' : '更新') + '：版本 ' + d.version : '源本体无变化，版本保持 ' + d.version, 'ok');
    await fuLoad();
  } catch (e) { toast('执行融合失败：' + e.message, 'err'); }
}

async function fuQuery() {
  const target = ($('fuQueryTarget') || {}).value || '';
  if (!target) { toast('请选择一个已物化的融合申请', 'err'); return; }
  const body = { fusion_id: target };
  const kv = ($('fuQueryKey') || {}).value.trim();
  if (kv) body.stable_key_value = kv;
  const obj = ($('fuQueryObj') || {}).value.trim();
  if (obj) body.object_type = obj;
  const ver = ($('fuQueryVer') || {}).value.trim();
  if (ver) body.version = ver;
  try {
    const r = await api('/api/fusion/query', { method: 'POST', body: JSON.stringify(body) });
    renderFuResults(r.data || {});
  } catch (e) { toast('融合查询失败：' + e.message, 'err'); }
}

function renderFuResults(data) {
  const el = $('fuResults');
  const items = data.items || [];
  if (!items.length) { el.innerHTML = '<div class="text-slate-500">无结果（total 0）</div>'; return; }
  el.innerHTML = '<div class="text-slate-400 mb-1">total ' + data.total + '（显示 ' + items.length + '）· 版本 ' + esc(data.version || '当前') + '</div>' +
    items.map(it => {
      const merged = it.merged || {};
      const rows = Object.keys(merged).map(cid => {
        const m = merged[cid];
        let v;
        if (m.conflict) {
          const vals = m.values || {};
          v = '<span class="text-amber-400">⚠ 冲突</span> ' + Object.entries(vals).map(([oid, vv]) =>
            esc(String(oid).slice(0, 8)) + ' = ' + esc(JSON.stringify(vv)) + (m.source === oid ? ' <span class="text-emerald-400">(权威源取值)</span>' : '')
          ).join(' | ') + ' <span class="text-slate-500">(双值并存，不静默覆盖)</span>';
        } else if (m.sources) {
          v = esc(String(m.value)) + ' <span class="text-slate-500">(' + m.sources.length + ' 源同值)</span>';
        } else {
          v = esc(String(m.value)) + (m.source ? ' <span class="text-slate-500">(来源 ' + esc(String(m.source).slice(0, 8)) + ')</span>' : '');
        }
        return '<div class="py-0.5"><span class="text-slate-400">' + esc(cid) + '</span> = ' + v + '</div>';
      }).join('');
      const srcs = (it.sources || []).map(s =>
        esc((s.ontology_name || s.ontology_id).slice(0, 12)) + '/' + esc(s.object_id || '') +
        ' [' + esc(s.channel || 'upload') + (s.content_mode && s.content_mode !== 'local' ? '/' + esc(s.content_mode) : '') +
        (s.content_resolution ? '/' + esc(s.content_resolution) : '') + (s.error ? ' ⚠取数降级' : '') + ']');
      return '<div class="border border-slate-700/60 rounded-lg p-2 mb-2">' +
        '<div class="text-slate-200 font-medium">' + esc(it.object_name || it.object || '') +
        ' <span class="text-slate-500 font-normal">key=' + esc(it.stable_key_value == null ? '(无键)' : String(it.stable_key_value)) + '</span></div>' +
        (rows ? '<div class="mt-1 border-t border-slate-800 pt-1">' + rows + '</div>' : '') +
        '<div class="text-slate-500 mt-1">来源：' + srcs.join('；') + '</div></div>';
    }).join('');
}

async function fuLoadVersions(ontId) {
  FU.verOnt = ontId;
  try {
    const r = await api('/api/ontologies/' + ontId + '/versions');
    FU.versions = (r.data && r.data.items) || [];
    FU.curVersion = (r.data || {}).current || '';
    renderFuVersions();
  } catch (e) { toast('加载版本失败：' + e.message, 'err'); }
}

function renderFuVersions() {
  const el = $('fuVersions');
  if (!el) return;
  if (!FU.versions.length) { el.innerHTML = '<div class="text-slate-500">无版本历史</div>'; return; }
  const opts = FU.versions.map(v => '<option value="' + esc(v.version) + '">' + esc(v.version) + '</option>').join('');
  const fromSel = $('fuVerFrom'), toSel = $('fuVerTo');
  if (fromSel) fromSel.innerHTML = opts;
  if (toSel) toSel.innerHTML = opts;
  if (fromSel && FU.versions.length > 1) fromSel.selectedIndex = 0;
  if (toSel) toSel.selectedIndex = 0;
  el.innerHTML = FU.versions.map(v =>
    '<div class="border border-slate-700/60 rounded-lg p-2 mb-2">' +
    '<div class="flex items-center justify-between gap-2 flex-wrap">' +
    '<div><span class="text-slate-200 font-medium">' + esc(v.version) + '</span>' +
    (v.version === FU.curVersion ? ' <span class="text-emerald-400">(当前)</span>' : '') +
    ' <span class="text-slate-500">' + esc(v.published_at || '') + ' by ' + esc(v.published_by || '-') + '</span></div>' +
    '<div class="flex gap-1">' +
    '<button class="btn secondary" type="button" onclick="fuPin(\'' + esc(v.version) + '\')">固定引用</button>' +
    '<button class="btn secondary" type="button" onclick="fuRollback(\'' + esc(v.version) + '\')">回滚至此</button>' +
    '</div></div>' +
    (v.note ? '<div class="text-slate-400">' + esc(v.note) + '</div>' : '') +
    ((v.changes || []).length ? '<div class="text-slate-500">' + esc(v.changes.slice(0, 6).map(c => (c.kind || '?') + (c.target ? ':' + c.target : '')).join('、')) +
    (v.changes.length > 6 ? ' 等 ' + v.changes.length + ' 项' : '') + '</div>' : '') +
    '</div>').join('');
}

function fuPin(version) {
  const inp = $('fuQueryVer');
  if (inp) inp.value = version;
  toast('已填入固定版本 ' + version + '（融合查询将按该版本的等价映射执行）', 'ok');
}

async function fuDiff() {
  if (!FU.verOnt) { toast('尚无融合本体', 'err'); return; }
  const fromV = ($('fuVerFrom') || {}).value, toV = ($('fuVerTo') || {}).value;
  if (!fromV || !toV) { toast('请选择起止版本', 'err'); return; }
  try {
    const r = await api('/api/ontologies/' + FU.verOnt + '/versions/diff?from=' + encodeURIComponent(fromV) + '&to=' + encodeURIComponent(toV));
    const d = (r.data && r.data.diff) || {};
    const changes = d.changes || [];
    toast('diff ' + fromV + ' → ' + toV + '：' + changes.length + ' 项变更，' + (d.compatible ? '兼容' : '不兼容'), changes.length ? 'ok' : 'info');
    if (changes.length) {
      console.log('[fuDiff]', fromV, '->', toV, changes);
    }
  } catch (e) { toast('diff 失败：' + e.message, 'err'); }
}

async function fuRollback(version) {
  if (!FU.verOnt) return;
  const note = prompt('回滚融合本体到版本 ' + version + '（以该版本模型产生一个新版本，历史不删不改）。\n备注（可选）：', '');
  if (note === null) return;
  try {
    const r = await api('/api/ontologies/' + FU.verOnt + '/versions/' + encodeURIComponent(version) + '/rollback',
      { method: 'POST', body: JSON.stringify({ note: note || '' }) });
    toast('已回滚：产生新版本 ' + (r.data || {}).version + '（内容= ' + version + '）', 'ok');
    await fuLoadVersions(FU.verOnt);
  } catch (e) { toast('回滚失败：' + e.message, 'err'); }
}

// ==================== V3.0 B 批前端（FP-B01 铃铛 / FP-D01 乐观锁） ====================

// ---- FP-B01：通知铃铛 + 未读角标（每 30s 轮询，B01 需求） ----
// 2026-12-19：铃铛从侧栏移到顶栏用户名旁（index.html #notifBell，SVG 图标），
// 点击弹出前 10 条站内信（未读加粗/已读变淡 + “更多”跳列表页）。
async function refreshNotificationBadge() {
  try {
    const j = await api('/api/notifications/unread-count', { skipAuthRedirect: true });
    const n = (j.data && j.data.unread) || 0;
    const bell = document.getElementById('notifBell');
    if (!bell) return;
    let badge = document.getElementById('notifBadge');
    if (n > 0) {
      if (!badge) {
        badge = document.createElement('span');
        badge.id = 'notifBadge';
        badge.style.cssText = 'position:absolute;top:-2px;right:-2px;background:#ef4444;color:#fff;'
          + 'border-radius:9999px;font-size:10px;min-width:16px;height:16px;line-height:16px;'
          + 'text-align:center;padding:0 3px;';
        bell.appendChild(badge);
      }
      badge.textContent = n > 99 ? '99+' : String(n);
    } else if (badge) {
      badge.remove();
    }
  } catch (e) { /* 通知角标失败静默（旁路） */ }
}

// 站内信类型映射（2026-12-19：列表「类型」列；severity 决定颜色）
const NOTIF_TYPE_LABELS = {
  changeset_pending: '变更待审',
  cosign_request: '会签',
  member_change: '成员变动',
  token_expiring: '令牌提醒',
  sla_breach: 'SLA 超时',
  sensitive_alert: '敏感告警',
  breaking_release: '版本通告',
  smtp_test: '测试',
};
function _notifTypeLabel(it) {
  return NOTIF_TYPE_LABELS[it.event_type] || (it.event_type || '通知');
}
function _notifTypeBadge(it) {
  const s = it.severity || 'info';
  const color = s === 'critical' ? 'bg-red-500/15 text-red-400 border-red-500/40'
    : s === 'warning' ? 'bg-amber-500/15 text-amber-400 border-amber-500/40'
      : s === 'info' ? 'bg-sky-500/15 text-sky-400 border-sky-500/40'
        : 'bg-slate-500/15 text-slate-400 border-slate-500/40';
  return '<span class="inline-block px-1.5 py-0.5 rounded border text-[11px] whitespace-nowrap ' + color + '">'
    + esc(_notifTypeLabel(it)) + '</span>';
}

// 铃铛点击：弹出前 10 条站内信 + 「更多」超链接（跳站内信列表页）
let _notifPopItems = [];
async function showNotificationsPanel() {
  const existing = document.getElementById('notifPopWrap');
  if (existing) { closeNotifPanel(); return; }
  let items = [];
  try {
    const j = await api('/api/notifications?page=1&page_size=10');
    items = (j.data && j.data.items) || [];
  } catch (e) { toast('通知加载失败: ' + e.message, 'err'); return; }
  _notifPopItems = items;
  let html = '<div id="notifPop" class="fixed z-50 w-[420px] max-h-[60vh] overflow-auto bg-slate-900 border '
    + 'border-slate-700 rounded-lg shadow-xl p-2" style="top:52px;right:16px;">'
    + '<div class="flex justify-between items-center px-1 pb-2 border-b border-slate-800">'
    + '<b class="text-slate-200 text-sm">站内信</b>'
    + '<button class="text-slate-400 hover:text-slate-200" onclick="closeNotifPanel()">✕</button></div>';
  if (!items.length) {
    html += '<div class="text-slate-500 text-sm p-3">暂无站内信</div>';
  } else {
    items.forEach((it) => {
      const unread = !it.read;
      html += '<div data-nid="' + it.id + '" class="px-2 py-2 rounded hover:bg-slate-800/70 cursor-pointer '
        + (unread ? 'font-bold' : 'opacity-50') + '" onclick="event.stopPropagation();openNotifDetail(\'' + it.id + '\')">'
        + '<div class="flex items-center gap-2">'
        + '<span class="text-slate-200 text-sm flex-1 truncate">' + esc(it.title || _notifTypeLabel(it)) + '</span>'
        + _notifTypeBadge(it) + '</div>'
        + '<div class="text-slate-400 text-xs mt-0.5 truncate">' + esc(it.body || '') + '</div>'
        + '<div class="text-slate-500 text-[10px] mt-0.5">'
        + new Date((it.created_at || 0) * 1000).toLocaleString()
        + (it.sender ? ' · ' + esc(it.sender) : '') + '</div></div>';
    });
  }
  html += '<div class="flex justify-center pt-1.5 pb-0.5 border-t border-slate-800">'
    + '<a class="text-xs text-sky-400 hover:underline cursor-pointer" onclick="closeNotifPanel();switchTab(\'notifications\')">更多 ›</a></div></div>';
  const layer = document.createElement('div');
  layer.className = 'fixed inset-0 z-40';
  layer.id = 'notifPopWrap';
  layer.innerHTML = html;
  layer.onclick = (e) => { if (e.target === layer) closeNotifPanel(); };
  document.body.appendChild(layer);
}

function closeNotifPanel() {
  const p = document.getElementById('notifPopWrap');
  if (p) p.remove();
  refreshNotificationBadge();
}

// 点击站内信条目：查看完整内容（详情弹窗 + 标记已读）。
// 条目来源：铃铛弹层（前 10 条）或列表页（每页 30 条），均先写入 _notifPopItems 缓存。
function _cacheNotifItems(items) {
  (items || []).forEach(it => {
    const i = _notifPopItems.findIndex(x => x.id === it.id);
    if (i >= 0) _notifPopItems[i] = it; else _notifPopItems.push(it);
  });
}
async function openNotifDetail(id) {
  let it = _notifPopItems.find(x => x.id === id) || null;
  try {
    if (!it) {
      const j = await api('/api/notifications?page=1&page_size=30');
      it = ((j.data && j.data.items) || []).find(x => x.id === id) || null;
    }
    if (!it) { toast('未找到该站内信', 'err'); return; }
    const rows = [
      ['标题', esc(it.title || _notifTypeLabel(it))],
      ['类型', _notifTypeBadge(it)],
      ['发件人', esc(it.sender || '系统')],
      ['日期', new Date((it.created_at || 0) * 1000).toLocaleString()],
      ['已读状态', it.read ? '已读' : '未读'],
    ];
    let html = '<div class="text-sm">'
      + '<table class="w-full text-sm border-collapse mb-3">'
      + rows.map(r => '<tr><td class="text-slate-500 text-xs py-1 pr-4 align-top whitespace-nowrap">' + r[0] + '</td>'
        + '<td class="text-slate-200 py-1">' + r[1] + '</td></tr>').join('')
      + '</table>'
      + '<div class="text-xs text-slate-500 mb-1">内容</div>'
      + '<div class="bg-slate-800/60 rounded p-3 text-slate-200 text-sm whitespace-pre-wrap leading-relaxed">'
      + (it.body ? esc(it.body) : '<span class="text-slate-500">（无正文）</span>') + '</div></div>';
    showModal('站内信详情', html);
    if (!it.read) {
      try {
        await api('/api/notifications/' + id + '/read', { method: 'POST' });
        refreshNotificationBadge();
      } catch (e) { /* 标记已读失败不阻断查看 */ }
    }
    closeNotifPanel();
  } catch (e) { toast('加载站内信失败: ' + e.message, 'err'); }
}

setInterval(refreshNotificationBadge, 30000);
setTimeout(refreshNotificationBadge, 1500);

// ---- FP-D01：前端乐观锁（If-Match + 409 字段级 diff 合并面板，VB17/VB18） ----
// 编辑态基线：进入编辑时记录 updated_at（selectOntology/openEditor 时刷新）
let _editBaseUpdatedAt = null;

function _recordEditBase(o) {
  _editBaseUpdatedAt = (o && o.updated_at) || null;
}

// 409 STALE_ONTOLOGY → 字段级 diff 合并面板（VB18）：
// 展示 名称/描述/对象数/约束 四类字段的「我的 vs 远端」差异，三选一：
//   ①加载远端（放弃我的修改）②以远端为基合并我的对象列表（重试 PUT）③取消
async function _showStaleMergePanel(e, retryPayloadFn) {
  const remote = (e.details && e.details.remote_model) || {};
  const mine = retryPayloadFn ? retryPayloadFn() : null;
  const rows = [];
  const cmp = (label, a, b) => {
    const sa = JSON.stringify(a), sb = JSON.stringify(b);
    if (sa !== sb) rows.push({ label, mine: a, remote: b, changed: true });
  };
  if (mine) {
    cmp('名称', mine.name, remote.name);
    cmp('描述', mine.description, remote.description);
    cmp('对象', (mine.objects || []).map(o => o.id), (remote.objects || []).map(o => o.id));
    cmp('对象数', (mine.objects || []).length, (remote.objects || []).length);
  }
  let html = '<div class="fixed inset-0 bg-black/50 z-50"></div>'
    + '<div class="fixed top-20 left-1/2 -translate-x-1/2 w-[560px] max-h-[70vh] overflow-auto '
    + 'bg-slate-900 border border-amber-600 rounded-lg shadow-xl z-50 p-4">'
    + '<b class="text-amber-400">⚠ 本体已被他人更新（409 乐观锁冲突）</b>'
    + '<div class="text-slate-400 text-xs mt-1 mb-2">以下字段存在差异，请选择合并策略：</div>';
  if (!rows.length) {
    html += '<div class="text-slate-500 text-sm">（无法自动比对字段，建议加载最新版本）</div>';
  }
  for (const r of rows) {
    html += '<div class="border border-slate-700 rounded p-2 mb-2 text-xs">'
      + '<div class="text-slate-300 font-bold">' + esc(r.label) + '</div>'
      + '<div class="text-red-400 mt-1">我的：' + esc(JSON.stringify(r.mine)).slice(0, 160) + '</div>'
      + '<div class="text-emerald-400 mt-1">远端：' + esc(JSON.stringify(r.remote)).slice(0, 160) + '</div>'
      + '</div>';
  }
  html += '<div class="flex gap-2 mt-3">'
    + '<button id="staleLoadRemote" class="px-3 py-1.5 bg-sky-600 text-white rounded text-sm">加载远端（放弃我的修改）</button>'
    + (mine ? '<button id="staleMergeMine" class="px-3 py-1.5 bg-amber-600 text-white rounded text-sm">以远端为基保留我的对象（重试）</button>' : '')
    + '<button id="staleCancel" class="px-3 py-1.5 bg-slate-700 text-slate-200 rounded text-sm">取消</button>'
    + '</div></div>';
  const layer = document.createElement('div');
  layer.id = 'stalePanel';
  layer.innerHTML = html;
  document.body.appendChild(layer);
  const close = () => { const el = document.getElementById('stalePanel'); if (el) el.remove(); };
  document.getElementById('staleCancel').onclick = close;
  document.getElementById('staleLoadRemote').onclick = async () => {
    close();
    await loadOntologies();
    const t = state.ontologies.find(x => x.id === state.editingId);
    if (t) { selectOntology(t); _recordEditBase(t); }
    toast('已加载远端最新版本', 'ok');
  };
  const mergeBtn = document.getElementById('staleMergeMine');
  if (mergeBtn) mergeBtn.onclick = async () => {
    close();
    try {
      // 以远端为基：重新 GET 最新 updated_at，合并「我的对象列表」后重试
      const j = await api('/api/ontologies/' + state.editingId);
      const remoteRec = j.data || {};
      const payload = retryPayloadFn ? retryPayloadFn() : null;
      if (payload) payload.updated_at = remoteRec.updated_at;
      const headers = { 'Content-Type': 'application/json', 'If-Match': remoteRec.updated_at || '' };
      const j2 = await api('/api/ontologies/' + state.editingId,
        { method: 'PUT', body: JSON.stringify(payload), headers });
      toast('合并成功: ' + (j2.data && j2.data.name), 'ok');
      state.editingId = null;
      closeEditor();
      await loadOntologies();
    } catch (e2) {
      toast('合并重试失败: ' + _formatApiError(e2), 'err', 6000);
    }
  };
}


// ---- V3.0 通知中心独立页（站内信列表：日期/标题/发件人/类型/内容单行，每页 30 条，
//      点击行查看完整内容；2026-12-19 改版） ----
const NOTIF_PAGE_SIZE = 30;
async function renderNotificationsPage() {
  const listEl = document.getElementById('notificationsPageList');
  const footerEl = document.getElementById('notificationsPageFooter');
  if (!listEl) return;
  const onlyUnread = document.getElementById('notifOnlyUnread')?.checked || false;
  const page = Math.max(1, state.notifPage || 1);
  listEl.innerHTML = '<tr><td colspan="5" class="py-3 text-slate-500">加载中…</td></tr>';
  try {
    const j = await api('/api/notifications?page=' + page + '&page_size=' + NOTIF_PAGE_SIZE
      + (onlyUnread ? '&unread=true' : ''));
    const items = (j.data && j.data.items) || [];
    const total = (j.data && j.data.total) || 0;
    _cacheNotifItems(items);
    if (!items.length) {
      listEl.innerHTML = '<tr><td colspan="5" class="py-3 text-slate-500">暂无'
        + (onlyUnread ? '未读' : '') + '站内信</td></tr>';
    } else {
      listEl.innerHTML = items.map(it => {
        const d = new Date((it.created_at || 0) * 1000);
        const bodyOne = (it.body || '').replace(/\s+/g, ' ').trim();
        return '<tr data-nid="' + it.id + '" class="border-b border-slate-800 hover:bg-slate-800/50 cursor-pointer '
          + (it.read ? 'opacity-50' : 'font-bold') + '" onclick="openNotifDetail(\'' + it.id + '\')">'
          + '<td class="py-2 px-2 text-slate-400 text-xs whitespace-nowrap">' + d.toLocaleString() + '</td>'
          + '<td class="py-2 px-2 text-slate-200">' + esc(it.title || _notifTypeLabel(it)) + '</td>'
          + '<td class="py-2 px-2 text-slate-300 text-xs whitespace-nowrap">' + esc(it.sender || '系统') + '</td>'
          + '<td class="py-2 px-2">' + _notifTypeBadge(it) + '</td>'
          + '<td class="py-2 px-2 text-slate-400 text-xs whitespace-nowrap overflow-hidden text-ellipsis max-w-[320px]">'
          + (bodyOne ? esc(bodyOne) : '<span class="text-slate-600">…</span>') + '</td>'
          + '</tr>';
      }).join('');
    }
    // 分页控件
    const pages = Math.max(1, Math.ceil(total / NOTIF_PAGE_SIZE));
    state.notifPage = Math.min(page, pages);
    const pg = state.notifPage;
    footerEl.innerHTML =
      '<span>共 ' + total + ' 条' + (onlyUnread ? '（仅未读）' : '') + ' · 第 ' + pg + ' / ' + pages + ' 页</span>'
      + '<span class="flex items-center gap-1">'
      + '<button class="px-2 py-0.5 border border-slate-700 rounded disabled:opacity-40" '
      + 'onclick="state.notifPage=' + (pg - 1) + ';renderNotificationsPage()" ' + (pg <= 1 ? 'disabled' : '') + '>‹ 上一页</button>'
      + '<button class="px-2 py-0.5 border border-slate-700 rounded disabled:opacity-40" '
      + 'onclick="state.notifPage=' + (pg + 1) + ';renderNotificationsPage()" ' + (pg >= pages ? 'disabled' : '') + '>下一页 ›</button>'
      + '</span>';
    refreshNotificationBadge();
  } catch (e) {
    listEl.innerHTML = '<tr><td colspan="5" class="py-3 text-red-400">加载失败: ' + esc(e.message) + '</td></tr>';
  }
}

// ==================== V3.0 FP-E01/E03 用量看板（admin 专属，/api/usage） ====================
// 平台级接口需精确控制 project_id（可选，缺省=全平台）——不走 api() 封装
//（api() 无条件注入当前项目 id，会误把全平台看板过滤到当前项目），改用裸 fetch + cookie 会话。
async function _usageFetch(path) {
  const r = await fetch(API_BASE + path, { credentials: 'include' });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    const err = new Error(j.error?.message || ('HTTP ' + r.status));
    err.status = r.status;
    err.code = j.error?.code || null;
    if (r.status === 401) showLogin('登录状态已失效，请重新登录');
    throw err;
  }
  return r;
}
function _usageProjectParam() {
  const p = $('usageProject') ? $('usageProject').value : '';
  const u = $('usageUser') ? $('usageUser').value : '';
  let q = (p ? '&project_id=' + encodeURIComponent(p) : '')
         + (u ? '&username=' + encodeURIComponent(u) : '');
  return q;
}
function _usageFillProjectSelect() {
  const sel = $('usageProject');
  if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = '<option value="">全部项目</option>'
    + (homeProjects || []).map(p => `<option value="${esc(p.id)}">${esc(p.name || p.id)}</option>`).join('');
  if (cur) sel.value = cur;
}
// 按用户筛选选项：来自当前用户列表（仅用户名，admin 视角治理用途，不外泄其他字段）
async function _usageFillUserSelect() {
  const sel = $('usageUser');
  if (!sel) return;
  const cur = sel.value;
  try {
    const j = await api('/api/auth/users?pageSize=200');
    const names = (j.data.items || []).map(u => u.username).filter(Boolean).sort();
    sel.innerHTML = '<option value="">全部用户</option>'
      + names.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
    if (cur && names.includes(cur)) sel.value = cur;
  } catch (e) { /* 拉取失败保留默认「全部用户」，不阻断看板 */ }
}
function _usagePct(x) { return x == null ? '—' : (Math.round(x * 10000) / 100) + '%'; }
function _usageTopList(arr) {
  arr = arr || [];
  if (!arr.length) return '<div class="text-slate-500">—</div>';
  const max = Math.max(1, arr[0][1]);
  return arr.map(([name, n]) => {
    const w = Math.round(n / max * 100);
    return `<div class="flex items-center gap-2"><span class="w-28 truncate text-slate-300" title="${esc(name)}">${esc(name)}</span>`
      + `<div class="flex-1 h-2 rounded bg-slate-700"><div class="h-2 rounded bg-sky-500/70" style="width:${w}%"></div></div>`
      + `<span class="w-8 text-right text-slate-400">${esc(String(n))}</span></div>`;
  }).join('');
}
function _usageMeta(d, win, genAt) {
  const scope = [
    d.project_id ? '项目 ' + esc(d.project_id) : '全平台',
    d.username ? '用户 ' + esc(d.username) : '全部用户',
  ].join(' · ');
  return `<div class="col-span-12 text-[11px] text-slate-500">窗口 ${esc(win)} · 生成于 ${esc(genAt)} · ${scope}</div>`;
}
function _usageBacklogCard(pb) {
  pb = pb || {};
  return `<div class="col-span-6 md:col-span-3 card p-3"><div class="text-slate-400 text-[11px]">待审变更单</div><div class="text-2xl font-semibold mt-1">${esc(String(pb.changesets_pending || 0))}</div></div>`
    + `<div class="col-span-6 md:col-span-3 card p-3"><div class="text-slate-400 text-[11px]">待审候选</div><div class="text-2xl font-semibold mt-1">${esc(String(pb.candidates_pending || 0))}</div></div>`;
}
function _renderUsageBody(d) {
  const body = $('usageBody');
  const total = d.total_calls || 0;
  const win = d.window || '7d';
  const genAt = d.generated_at ? new Date(d.generated_at * 1000).toLocaleString() : '—';
  const pb = d.pending_backlog || {};
  if (!total) {
    body.innerHTML =
      '<div class="col-span-12 py-6 text-center text-slate-500">该窗口内暂无 MCP 调用记录（数据源=FP-A08 MCP 专项审计 JSONL）。</div>'
      + _usageBacklogCard(pb) + _usageMeta(d, win, genAt);
    return;
  }
  const cards = [
    ['活跃项目数', d.active_projects != null ? d.active_projects : 0],
    ['总调用数', total],
    ['待审变更单', pb.changesets_pending || 0],
    ['待审候选', pb.candidates_pending || 0],
  ].map(([k, v]) =>
    `<div class="col-span-6 md:col-span-3 card p-3"><div class="text-slate-400 text-[11px]">${k}</div>`
    + `<div class="text-2xl font-semibold mt-1">${esc(String(v))}</div></div>`).join('');
  const tc = d.top_consumers || {};
  const trend = d.health_trend || [];
  const maxCalls = Math.max(1, ...trend.map(t => t.calls || 0));
  const trendRows = trend.map(t => {
    const w = Math.round((t.calls || 0) / maxCalls * 100);
    return '<tr class="border-t border-slate-800">'
      + `<td class="py-1 pr-3 text-slate-400 whitespace-nowrap">${esc(t.day)}</td>`
      + `<td class="py-1 pr-3 w-32"><div class="h-2 rounded bg-sky-500/70" style="width:${w}%"></div></td>`
      + `<td class="py-1 pr-3">${esc(String(t.calls || 0))}</td>`
      + `<td class="py-1 text-emerald-400">${_usagePct(t.success_rate)}</td></tr>`;
  }).join('') || '<tr><td class="py-2 text-slate-500">无趋势数据</td></tr>';
  body.innerHTML = cards
    + '<div class="col-span-12 md:col-span-6 card p-3">'
      + '<div class="text-slate-400 text-[11px] mb-1">Top 消费方 · 按用户</div>'
      + `<div class="space-y-1">${_usageTopList(tc.by_user)}</div></div>`
    + '<div class="col-span-12 md:col-span-6 card p-3">'
      + '<div class="text-slate-400 text-[11px] mb-1">Top 消费方 · 按服务账号</div>'
      + `<div class="space-y-1">${_usageTopList(tc.by_account)}</div></div>`
    + '<div class="col-span-12 card p-3">'
      + '<div class="text-slate-400 text-[11px] mb-1">健康度趋势（按日）</div>'
      + '<table class="w-full"><thead><tr class="text-slate-500"><th class="text-left py-1">日期</th><th class="text-left"></th><th class="text-left py-1">次数</th><th class="text-left py-1">成功率</th></tr></thead>'
      + '<tbody>' + trendRows + '</tbody></table></div>'
    + _usageMeta(d, win, genAt);
}
async function loadUsageDashboard() {
  const body = $('usageBody');
  const forb = $('usageForbidden');
  if (!body) return;
  _usageFillProjectSelect();
  _usageFillUserSelect();
  const win = $('usageWindow') ? $('usageWindow').value : '7d';
  body.innerHTML = '<div class="col-span-12 py-4 text-slate-500">加载中…</div>';
  try {
    const r = await _usageFetch('/api/usage/dashboard?window=' + encodeURIComponent(win) + _usageProjectParam());
    const j = await r.json();
    if (forb) forb.classList.add('hidden');
    _renderUsageBody(j.data || {});
  } catch (e) {
    if (e.status === 403) {
      body.innerHTML = '';
      if (forb) forb.classList.remove('hidden');
    } else {
      body.innerHTML = '<div class="col-span-12 py-4 text-red-400">加载失败: ' + esc(e.message) + '</div>';
    }
  }
  // 看板筛选（项目/用户/窗口）变化时 SLA 卡同口径联动刷新（周起始仍独立）
  loadSlaReport();
}
async function loadSlaReport() {
  const body = $('slaBody');
  if (!body) return;
  const week = $('usageSlaWeek') ? $('usageSlaWeek').value : '';
  const q = 'week=' + encodeURIComponent(week || '') + _usageProjectParam() + '&format=json';
  body.innerHTML = '<div class="text-slate-500">加载中…</div>';
  try {
    const r = await _usageFetch('/api/usage/sla-report?' + q);
    const j = await r.json();
    _renderSlaBody(j.data || {});
  } catch (e) {
    body.innerHTML = '<div class="text-red-400">加载失败: ' + esc(e.message) + '</div>';
  }
}
function _renderSlaBody(d) {
  const body = $('slaBody');
  const rows = (d.daily || []).map(r =>
    `<tr class="border-t border-slate-800"><td class="py-1 pr-2 text-slate-400">${esc(r.day)}</td>`
    + `<td class="py-1 pr-2">${esc(String(r.ok != null ? r.ok : 0))} / ${esc(String(r.total != null ? r.total : 0))}</td></tr>`).join('')
    || '<tr><td class="py-2 text-slate-500">该周无调用记录</td></tr>';
  body.innerHTML =
    '<table class="w-full text-xs border-collapse mb-2">'
    + '<tr><td class="text-slate-500 pr-3 py-1">周起始</td><td class="text-slate-200">' + esc(d.week_start || '—') + '</td></tr>'
    + '<tr><td class="text-slate-500 pr-3 py-1">总调用</td><td class="text-slate-200">' + esc(String(d.total_calls != null ? d.total_calls : 0)) + '</td></tr>'
    + '<tr><td class="text-slate-500 pr-3 py-1">可用率</td><td class="text-slate-200">' + _usagePct(d.availability) + '</td></tr>'
    + '<tr><td class="text-slate-500 pr-3 py-1">P95 时延</td><td class="text-slate-200">' + (d.p95_latency_ms != null ? esc(String(Math.round(d.p95_latency_ms))) + ' ms' : '—') + '</td></tr>'
    + '</table>'
    + '<div class="text-slate-400 text-[11px] mb-1">按日（成功/总数）</div>'
    + '<table class="w-full"><thead><tr class="text-slate-500"><th class="text-left py-1">日期</th><th class="text-left py-1">成功/总数</th></tr></thead><tbody>'
    + rows + '</tbody></table>';
}
async function exportSlaReport(fmt) {
  const week = $('usageSlaWeek') ? $('usageSlaWeek').value : '';
  const q = 'week=' + encodeURIComponent(week || '') + _usageProjectParam() + '&format=' + fmt;
  try {
    const r = await fetch(API_BASE + '/api/usage/sla-report?' + q, { credentials: 'include' });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw new Error(j.error?.message || ('HTTP ' + r.status));
    }
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'sla-report.' + (fmt === 'jsonl' ? 'jsonl' : 'csv');
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast('已导出 SLA 周报（' + (fmt === 'jsonl' ? 'JSONL' : 'CSV') + '）', 'ok');
  } catch (e) {
    toast('导出失败: ' + e.message, 'err');
  }
}
