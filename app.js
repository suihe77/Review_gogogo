/* ============================================================
 * 复习系统 · 应用逻辑（app.js）
 * 依赖 parsers.js 暴露的 ParserLib
 * 数据都存本机：优先 IndexedDB，失败回退 localStorage
 * ============================================================ */
(function () {
  'use strict';

  const P = window.ParserLib;
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const trim = (s) => String(s == null ? '' : s).trim();
  const TYPE_LABEL = P.TYPE_LABEL;
  const MODE_LABEL = { random: '乱序', original: '原始顺序', similar: '选项相似度' };
  const TYPES = ['single', 'multi', 'judge', 'fill', 'short'];

  /* ---------------- 全局状态 ---------------- */
  const DB_NAME = 'review-system-db';
  const STORE = 'kv';
  const LS_KEY = 'review_system_v1';
  let state = null;
  let db = null;
  let idbOk = false;
  let saveTimer = null;
  let toastTimer = null;
  let pendingImport = null;
  const ui = { tab: 'home', subject: null, filters: { kw: '', type: '', status: '' }, reviewView: 'home' };
  let subjectFilter = '';
  const wrongFilter = { subjectExact: 'all', subjectSearch: '', type: '', kw: '' };
  let selectedQ = new Set();
  let visibleQIds = [];

  /* ---------------- 小工具 ---------------- */
  function toast(msg, ms) {
    const t = $('#toast');
    if (!t) return;
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms || 2400);
  }
  function fmtTime(t) {
    const d = new Date(t || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function tsName() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }
  function download(filename, blob) {
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 600);
  }
  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  function makeBaseId(q) {
    return fnv1a((q.subject || '') + '\u241f' + String(q.stem || '').replace(/\s+/g, ' ').trim());
  }
  function typeOptions(selected, withAll) {
    let h = withAll ? '<option value="">全部题型</option>' : '';
    TYPES.forEach((t) => { h += `<option value="${t}" ${t === selected ? 'selected' : ''}>${TYPE_LABEL[t]}</option>`; });
    return h;
  }
  function fmtLetters(ans, options) {
    const ls = String(ans || '').toUpperCase().replace(/[^A-F]/g, '').split('');
    if (!ls.length) return '—';
    return ls.map((l) => l + '. ' + ((options || [])[l.charCodeAt(0) - 65] == null ? '' : options[l.charCodeAt(0) - 65])).join('   ');
  }
  function answerDisplay(q) {
    if (q.type === 'single' || q.type === 'multi' || q.type === 'judge') return fmtLetters(q.answer, q.options);
    return q.answer || '—';
  }

  /* ---------------- 状态默认值与持久化 ---------------- */
  function freshState() {
    return {
      version: 1,
      savedAt: 0,
      questions: [],
      wrong: {},
      edits: {},
      extraSubjects: [],
      session: null,
      stats: { attempts: 0, correct: 0, rounds: [] },
      settings: {
        mode: 'random', count: 0, autoRemove: false, autoRemoveN: 2,
        api: { enabled: false, endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini', key: '', temperature: 0.2, timeout: 20000, proxy: '' },
      },
      apiStats: { calls: 0, tokens: 0 },
      lastReport: '',
    };
  }
  function hydrate(raw) {
    const base = freshState();
    const s = Object.assign(base, raw || {});
    s.questions = Array.isArray(s.questions) ? s.questions : [];
    s.wrong = s.wrong && typeof s.wrong === 'object' ? s.wrong : {};
    s.edits = s.edits && typeof s.edits === 'object' ? s.edits : {};
    s.extraSubjects = Array.isArray(s.extraSubjects) ? s.extraSubjects : [];
    s.stats = Object.assign({ attempts: 0, correct: 0, rounds: [] }, s.stats || {});
    s.settings = Object.assign(freshState().settings, s.settings || {});
    s.settings.api = Object.assign(freshState().settings.api, (raw && raw.settings && raw.settings.api) || {});
    s.apiStats = Object.assign({ calls: 0, tokens: 0 }, s.apiStats || {});
    s.questions.forEach((q) => {
      if (!q.id) q.id = makeBaseId(q);
      if (q.type === 'single' || q.type === 'multi' || q.type === 'judge') {
        if (!Array.isArray(q.options)) q.options = [];
      }
      q.status = P.computeStatus(q);
      if (q.analysisAI === undefined) q.analysisAI = false;
      if (!q.subject) q.subject = '未分类';
    });
    s.extraSubjects = s.extraSubjects.filter((x) => x && !s.questions.some((q) => q.subject === x));
    // 清理孤立的错题/改答记录
    const ids = new Set(s.questions.map((q) => q.id));
    Object.keys(s.wrong).forEach((id) => { if (!ids.has(id)) delete s.wrong[id]; });
    Object.keys(s.edits).forEach((id) => { if (!ids.has(id)) delete s.edits[id]; });
    return s;
  }

  async function openDB() {
    try {
      if (typeof indexedDB === 'undefined') return;
      db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      idbOk = true;
    } catch (e) { idbOk = false; }
  }
  function idbGet(k) {
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE, 'readonly');
        const r = tx.objectStore(STORE).get(k);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      } catch (e) { reject(e); }
    });
  }
  function idbSet(k, v) {
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(v, k);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('IndexedDB 写入失败'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务中止'));
      } catch (e) { reject(e); }
    });
  }
  async function loadStored() {
    try { if (idbOk) { const v = await idbGet('state'); if (v) return v; } } catch (e) { /* ignore */ }
    try { const s = localStorage.getItem(LS_KEY); if (s) return JSON.parse(s); } catch (e) { /* ignore */ }
    return null;
  }
  function save() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 150);
  }
  async function saveNow() {
    if (!state) return;
    state.savedAt = Date.now();
    const snap = JSON.parse(JSON.stringify(state));
    try {
      if (idbOk) { await idbSet('state', snap); try { localStorage.removeItem(LS_KEY); } catch (e) {} }
      else { localStorage.setItem(LS_KEY, JSON.stringify(snap)); }
    } catch (e) {
      try { localStorage.setItem(LS_KEY, JSON.stringify(snap)); }
      catch (e2) { toast('保存失败：' + e.message, 4000); }
    }
  }

  /* ---------------- 科目辅助 ---------------- */
  function allSubjects() {
    const out = []; const seen = new Set();
    state.questions.forEach((q) => { const s = q.subject || '未分类'; if (!seen.has(s)) { seen.add(s); out.push(s); } });
    state.extraSubjects.forEach((s) => { if (s && !seen.has(s)) { seen.add(s); out.push(s); } });
    return out;
  }
  function subjectStats(name) {
    const qs = state.questions.filter((q) => q.subject === name);
    return { total: qs.length, incomplete: qs.filter((q) => q.status !== 'ok').length, wrong: qs.filter((q) => state.wrong[q.id]).length };
  }

  /* ============================================================
   * 题库管理
   * ============================================================ */
  function qCoreHtml(q) {
    const opts = (q.options || []).map((o, i) => `<div><b>${String.fromCharCode(65 + i)}.</b> ${esc(o)}</div>`).join('');
    return `<div class="qstem">${esc(q.stem)}</div>
      ${opts ? `<div class="qopts">${opts}</div>` : ''}
      <div class="qans"><b>答案：</b>${esc(answerDisplay(q))}</div>
      ${q.analysis ? `<div class="qana"><b>解析：</b>${esc(q.analysis)}</div>` : ''}
      ${q.note ? `<div class="qnote">${esc(q.note)}</div>` : ''}`;
  }
  function qTagsHtml(q) {
    return `<span class="tag type-${esc(q.type)}">${TYPE_LABEL[q.type] || esc(q.type)}</span>
      ${q.status !== 'ok' ? '<span class="tag bad">待补全</span>' : ''}
      ${q.analysisAI ? '<span class="tag ai">AI 解析</span>' : ''}
      ${q.chapter ? `<span class="tag chap">${esc(q.chapter)}</span>` : ''}`;
  }
  function questionCardHtml(q) {
    return `<article class="qcard" data-qid="${esc(q.id)}">
      <div class="qcard-head"><label class="qsel-wrap" title="选择此题"><input type="checkbox" class="qsel" data-id="${esc(q.id)}" ${selectedQ.has(q.id) ? 'checked' : ''}></label>${qTagsHtml(q)}<span class="q-actions">
        <button data-act="editq">编辑</button><button data-act="delq" class="del">删除</button></span></div>
      ${qCoreHtml(q)}
    </article>`;
  }

  /* ---------------- 首页（入口 / 默认设置 / API / 备份与重置） ---------------- */
  function homeHtml() {
    const total = state.questions.length;
    const subs = allSubjects();
    const wrongN = state.questions.filter((q) => state.wrong[q.id]).length;
    const inc = state.questions.filter((q) => q.status !== 'ok').length;
    const s = state.settings;
    const modeNames = { random: '乱序答题', original: '按题库原始顺序', similar: '按选项相似度排序' };
    const modeOpts = ['random', 'original', 'similar'].map((m) => `<option value="${m}" ${s.mode === m ? 'selected' : ''}>${modeNames[m]}</option>`).join('');
    const autoOpts = [2, 3, 5].map((n) => `<option value="${n}" ${Number(s.autoRemoveN || 2) === n ? 'selected' : ''}>${n}</option>`).join('');
    const report = state.lastReport ? `<div class="muted small" style="margin-top:8px">最近一次导入：${esc(state.lastReport)}</div>` : '';
    return `<div class="home-wrap">
      <section class="card">
        <div class="home-head">
          <div><h2>欢迎使用复习系统</h2><p class="muted" style="margin:4px 0 0">题库、答题与错题都在本机完成；数据只保存在当前浏览器。</p></div>
          <div class="home-cta">
            <button class="btn small" id="homeGoLibrary">进入题库管理</button>
            <button class="btn small" id="homeImport">导入题库文件</button>
            <button class="btn primary small" id="homeStartReview">开始复习</button>
            <button class="btn small" id="homeWrong">错题库</button>
          </div>
        </div>
        <div class="stat-grid" style="margin-top:12px">
          <div class="stat"><div class="n">${total}</div><div class="l">题目总数</div></div>
          <div class="stat"><div class="n">${subs.length}</div><div class="l">科目</div></div>
          <div class="stat"><div class="n" style="color:${wrongN ? 'var(--danger)' : 'var(--brand)'}">${wrongN}</div><div class="l">错题</div></div>
          <div class="stat"><div class="n" style="color:${inc ? 'var(--warn)' : 'var(--brand)'}">${inc}</div><div class="l">待补全</div></div>
        </div>
        ${report}
      </section>
      <section class="card">
        <div class="card-head"><h2>默认设置</h2><span class="muted small">修改后自动保存，并作为「开始复习」的初始选项</span></div>
        <div class="form-grid">
          <label>默认复习模式<select id="homeMode">${modeOpts}</select></label>
          <label>默认每轮题数（0 或留空=全部，可输入任意数字）<input id="homeCount" type="number" min="0" step="1" value="${Number(s.count || 0)}"></label>
          <label>连续答对自动移出错题<select id="homeAutoN">${autoOpts}</select></label>
          <label>自动移出开关<div style="padding:6px 0"><label class="switch"><input type="checkbox" id="homeAutoRemove" ${s.autoRemove ? 'checked' : ''}> 连续答对所选次数后自动移出错题本</label></div></label>
        </div>
        <p class="muted small" style="margin:8px 0 0">关闭时需在错题库中手动移除已掌握的错题。</p>
      </section>
      ${apiPanelHtml()}
      ${dataPanelHtml()}
    </div>`;
  }

  function renderHome() {
    const host = $('#homeRoot');
    if (!host) return;
    host.innerHTML = homeHtml();
    $('#homeGoLibrary').onclick = () => setTab('library');
    $('#homeImport').onclick = () => $('#bankFile').click();
    $('#homeStartReview').onclick = () => { ui.reviewView = 'start'; setTab('review'); };
    $('#homeWrong').onclick = () => { ui.reviewView = 'wrong'; setTab('review'); };
    const saveDefault = () => {
      state.settings.mode = $('#homeMode').value;
      state.settings.count = Math.max(0, parseInt($('#homeCount').value, 10) || 0);
      state.settings.autoRemoveN = Number($('#homeAutoN').value) || 2;
      state.settings.autoRemove = $('#homeAutoRemove').checked;
      save();
      toast('默认设置已保存');
    };
    ['homeMode', 'homeCount', 'homeAutoN', 'homeAutoRemove'].forEach((id) => {
      const el = $('#' + id);
      if (el) el.addEventListener('change', saveDefault);
    });
    bindApiPanel();
    bindDataPanel();
  }

  function subjectRowsHtml() {
    const kw = subjectFilter.trim().toLowerCase();
    const filtered = allSubjects().filter((s) => !kw || s.toLowerCase().includes(kw));
    if (!filtered.length) {
      return kw ? '<p class="muted">没有匹配的科目，换个关键词试试。</p>'
        : '<p class="muted">还没有题目。拖入题库文件，或点「新增题目」手动添加。</p>';
    }
    return filtered.map((s) => {
      const st = subjectStats(s);
      return `<div class="subject-row">
        <button class="subject-main" data-open-subject="${esc(s)}">
          <span class="subject-name">${esc(s)}</span>
          <span class="subject-meta">${st.total} 题${st.incomplete ? ' · 待补全 ' + st.incomplete : ''}${st.wrong ? ' · 错题 ' + st.wrong : ''}</span>
        </button>
        <div class="subject-actions">
          <button data-sub-act="rename" data-s="${esc(s)}">重命名</button>
          <button data-sub-act="merge" data-s="${esc(s)}">合并</button>
          <button data-sub-act="delete" data-s="${esc(s)}">删除</button>
        </div>
      </div>`;
    }).join('');
  }
  function renderSubjectList() {
    const host = $('#subjectList');
    if (host) host.innerHTML = subjectRowsHtml();
  }

  function libraryMainHtml() {
    const report = state.lastReport ? `<div class="muted small" style="margin-top:8px">最近一次导入：${esc(state.lastReport)}</div>` : '';
    return `
    <section class="card">
      <div class="dropzone" id="dropzone">
        <div class="dz-icon">📥</div>
        <div class="dz-title">拖入题库文件，或点击选择</div>
        <div class="dz-sub">支持 JSON / CSV / TXT / DOCX（Word），可一次选多个；导入后先预览再确认</div>
      </div>
      <div class="upload-meta">
        <button class="btn small" id="btnPickFiles">选择文件</button>
        <button class="btn small" id="btnAddNew">＋ 新增题目</button>
        <span class="muted small" style="align-self:center">缺答案/选项的题会标为「待补全」，可在科目里手动补</span>
      </div>
      ${report}
    </section>
    <section class="card">
      <div class="card-head"><h2>科目列表</h2>
        <div class="row">
          <input id="subjectSearch" type="search" placeholder="搜索科目" value="${esc(subjectFilter)}" style="width: 170px">
          <button class="btn small" id="btnNewSubject">＋ 新建科目</button>
        </div>
      </div>
      <div class="subject-list" id="subjectList">${subjectRowsHtml()}</div>
    </section>
    ${formatPanelHtml()}`;
  }

  function apiPanelHtml() {
    const a = state.settings.api;
    return `<details class="card" id="apiPanel"><summary>智能增强 · 可选 API（默认关闭）</summary>
      <div class="api-note">只有勾选「启用」并保存后才会联网。Key 只保存在本机，不会写入导出的备份或 HTML 快照。接口需兼容 OpenAI /v1/chat/completions；浏览器直连被 CORS 拦截时可填写代理地址。</div>
      <label class="switch" style="margin-bottom:10px"><input type="checkbox" id="apiEnabled" ${a.enabled ? 'checked' : ''}> 启用智能增强</label>
      <div class="form-grid">
        <label>接口地址<input id="apiEndpoint" value="${esc(a.endpoint || '')}" placeholder="https://api.openai.com/v1/chat/completions"></label>
        <label>模型<input id="apiModel" value="${esc(a.model || '')}" placeholder="gpt-4o-mini"></label>
        <label>API Key（仅本机保存）<input id="apiKey" type="password" autocomplete="off" value="${esc(a.key || '')}" placeholder="sk-..."></label>
        <label>温度<input id="apiTemp" type="number" min="0" max="2" step="0.1" value="${esc(a.temperature)}"></label>
        <label>超时（毫秒）<input id="apiTimeout" type="number" min="3000" step="1000" value="${esc(a.timeout)}"></label>
        <label>代理地址（可选）<input id="apiProxy" value="${esc(a.proxy || '')}" placeholder="https://your-proxy.example/v1/chat/completions"></label>
      </div>
      <div class="api-grid">
        <button class="btn primary small" id="btnApiSave">保存设置</button>
        <button class="btn small" id="btnApiTest">测试连接</button>
        <button class="btn small" id="btnApiClassify">用 API 补全科目</button>
        <button class="btn small" id="btnApiAnalysis">用 API 补解析</button>
        <button class="btn ghost small" id="btnApiStatsClear">清除调用统计</button>
      </div>
      <div class="muted small" id="apiStatsLine" style="margin-top:8px"></div>
      <div class="muted small" id="apiMsg" style="margin-top:4px"></div>
    </details>`;
  }

  function dataPanelHtml() {
    const subOpts = allSubjects().map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
    return `<details class="card" id="dataPanel"><summary>备份与重置</summary>
      <div class="muted small" style="margin-bottom:8px">所有数据只在当前浏览器。换电脑、换浏览器或清缓存会丢；请定期导出备份。</div>
      <div class="data-actions">
        <button class="btn small" id="btnExportJson">导出备份 JSON</button>
        <button class="btn small" id="btnImportJson">导入备份</button>
        <button class="btn small" id="btnExportHtml">导出含数据 HTML</button>
        <button class="btn small" id="btnExportWrong">导出错题 JSON</button>
      </div>
      <div class="reset-area">
        <button class="btn small" data-reset="session">清空答题进度</button>
        <button class="btn small" data-reset="wrong">清空错题本</button>
        <button class="btn small" data-reset="edits">清空改答记录</button>
        <button class="btn small danger" data-reset="all">清空全部数据</button>
      </div>
      <div class="row" style="margin-top:8px">
        <select id="resetSubjectSel" style="max-width:230px">${subOpts || '<option value="">（无科目）</option>'}</select>
        <button class="btn small" id="btnResetSubject">重置该科目进度/错题</button>
      </div>
      <div class="hint-line">重置只影响本机数据且不可撤销；建议先导出备份。清空全部数据时会保留 API 设置。</div>
    </details>`;
  }

  function formatPanelHtml() {
    return `<details class="card fmt" id="formatPanel"><summary>题库文件格式说明</summary>
      <h4>JSON</h4>
      <pre>[{"题干":"1+1=?","选项":["1","2","3"],"答案":"B","解析":"基础","题型":"单选","科目":"数学"}]
（也可写成 {"questions":[...]}；题型：单选/多选/判断/填空/简答）</pre>
      <h4>CSV（首行为列名，UTF-8）</h4>
      <pre>题干,选项A,选项B,选项C,选项D,答案,解析,题型,科目
"下列哪项正确?",甲,乙,丙,丁,B,"解析文字",单选,示例科目</pre>
      <h4>TXT（用标记分块）</h4>
      <pre>【题干】下列哪项正确
【选项】A. 甲
【选项】B. 乙
【选项】C. 丙
【答案】B
【解析】解析文字
【题型】单选
【科目】示例科目</pre>
      <h4>DOCX（Word）自动识别的版式</h4>
      <pre>1) 选择题：题干行 + "A 选项" 若干行 + "答案C：选项正文" + "解析：..."；
   题号在章节内可重复，空白/目录/页眉会被跳过。
2) 简答/名词解释：编号题干后跟答案段落；"术语：定义" 会识别为名词解释；
   答案里的 "- 要点" 与 "一、小标题" 会并入上一题答案。
3) 表格：表头含 题干/选项A../答案/解析/题型/科目 会按题表导入；
   识别不到表头时，导入预览里可手动选择列映射；位于答案区的普通表格并入答案文本。
（支持 .docx；旧版 .doc 请另存为 .docx 或 TXT）</pre>
      <p class="muted small">仅支持纯文本：图片、公式不会被解析；扫描件请先用 OCR 转成文字。</p>
    </details>`;
  }

  function renderLibrary() {
    if (ui.subject && !allSubjects().includes(ui.subject)) ui.subject = null;
    if (ui.subject) {
      $('#libraryMain').hidden = true;
      $('#subjectDetail').hidden = false;
      renderSubjectDetail();
      return;
    }
    $('#subjectDetail').hidden = true;
    $('#libraryMain').hidden = false;
    $('#libraryMain').innerHTML = libraryMainHtml();
    bindLibrary();
  }

  function renderSubjectDetail() {
    const name = ui.subject;
    const host = $('#subjectDetail');
    selectedQ = new Set();
    const qs = state.questions.filter((q) => q.subject === name);
    const inc = qs.filter((q) => q.status !== 'ok').length;
    host.innerHTML = `
      <div class="detail-head">
        <button class="btn ghost small" id="btnBackLib">← 返回科目列表</button>
        <h2>${esc(name)}</h2>
        <span class="tag">${qs.length} 题</span>
        ${inc ? `<span class="tag bad">待补全 ${inc}</span>` : ''}
        <span class="spacer"></span>
        <button class="btn small" id="btnRenameSub2">重命名</button>
        <button class="btn small danger" id="btnDeleteSub2">删除科目</button>
      </div>
      <div class="detail-tools">
        <input id="qSearch" type="search" placeholder="搜索题干 / 答案 / 解析" value="${esc(ui.filters.kw)}">
        <select id="qTypeFilter">${typeOptions(ui.filters.type, true)}</select>
        <select id="qStatusFilter">
          <option value="">全部状态</option>
          <option value="ok" ${ui.filters.status === 'ok' ? 'selected' : ''}>正常</option>
          <option value="incomplete" ${ui.filters.status === 'incomplete' ? 'selected' : ''}>待补全</option>
        </select>
        <button class="btn primary small" id="btnAddInSubject">＋ 新增题目</button>
      </div>
      <div class="batchbar">
        <label class="switch"><input type="checkbox" id="selAll"> 全选</label>
        <span class="muted small" id="selCount">已选 0</span>
        <input id="batchSubject" list="batchSubList" placeholder="目标科目">
        <button class="btn small" id="btnBatchSubject">改科目</button>
        <select id="batchType">${typeOptions('')}</select>
        <button class="btn small" id="btnBatchType">改题型</button>
        <datalist id="batchSubList">${allSubjects().map((x) => `<option value="${esc(x)}"></option>`).join('')}</datalist>
      </div>
      <div id="qList" class="q-list"></div>`;
    $('#btnBackLib').onclick = () => { ui.subject = null; ui.filters = { kw: '', type: '', status: '' }; renderLibrary(); };
    $('#btnRenameSub2').onclick = () => renameSubject(name);
    $('#btnDeleteSub2').onclick = () => deleteSubject(name);
    $('#btnAddInSubject').onclick = () => openQuestionModal(null, name);
    $('#qSearch').addEventListener('input', (e) => { ui.filters.kw = e.target.value; renderQuestionList(); });
    $('#qTypeFilter').addEventListener('change', (e) => { ui.filters.type = e.target.value; renderQuestionList(); });
    $('#qStatusFilter').addEventListener('change', (e) => { ui.filters.status = e.target.value; renderQuestionList(); });
    $('#qList').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const card = btn.closest('.qcard');
      const q = state.questions.find((x) => x.id === card.dataset.qid);
      if (!q) return;
      if (btn.dataset.act === 'editq') openQuestionModal(q);
      else if (btn.dataset.act === 'delq') deleteQuestion(q.id);
    });
    $('#qList').addEventListener('change', (e) => {
      const cb = e.target.closest('.qsel');
      if (!cb) return;
      if (cb.checked) selectedQ.add(cb.dataset.id); else selectedQ.delete(cb.dataset.id);
      updateSelUI();
    });
    $('#selAll').addEventListener('change', (e) => {
      if (e.target.checked) visibleQIds.forEach((id) => selectedQ.add(id));
      else visibleQIds.forEach((id) => selectedQ.delete(id));
      renderQuestionList();
    });
    $('#btnBatchSubject').onclick = applyBatchSubject;
    $('#btnBatchType').onclick = applyBatchType;
    renderQuestionList();
  }

  function renderQuestionList() {
    const host = $('#qList');
    if (!host) return;
    const kw = ui.filters.kw.trim().toLowerCase();
    let qs = state.questions.filter((q) => q.subject === ui.subject);
    if (ui.filters.type) qs = qs.filter((q) => q.type === ui.filters.type);
    if (ui.filters.status) qs = qs.filter((q) => (ui.filters.status === 'ok' ? q.status === 'ok' : q.status !== 'ok'));
    if (kw) qs = qs.filter((q) => (q.stem + ' ' + (q.answer || '') + ' ' + (q.analysis || '') + ' ' + (q.options || []).join(' ')).toLowerCase().includes(kw));
    visibleQIds = qs.map((q) => q.id);
    host.innerHTML = qs.length ? qs.map(questionCardHtml).join('') : '<p class="muted">没有符合条件的题目。</p>';
    updateSelUI();
  }

  function updateSelUI() {
    const c = $('#selCount');
    if (c) c.textContent = '已选 ' + selectedQ.size;
    const all = $('#selAll');
    if (all) all.checked = visibleQIds.length > 0 && visibleQIds.every((id) => selectedQ.has(id));
  }

  function applyBatchSubject() {
    if (!selectedQ.size) { toast('请先勾选题目'); return; }
    const target = trim($('#batchSubject').value) || '未分类';
    let n = 0;
    state.questions.forEach((q) => { if (selectedQ.has(q.id)) { q.subject = target; n++; } });
    selectedQ = new Set();
    saveNow(); renderAll();
    toast('已将 ' + n + ' 题改到科目「' + target + '」');
  }

  function applyBatchType() {
    if (!selectedQ.size) { toast('请先勾选题目'); return; }
    const t = $('#batchType').value;
    let n = 0;
    state.questions.forEach((q) => {
      if (!selectedQ.has(q.id)) return;
      q.type = t;
      if (t === 'single' || t === 'multi' || t === 'judge') { if (!Array.isArray(q.options)) q.options = []; }
      else delete q.options;
      q.status = P.computeStatus(q);
      n++;
    });
    selectedQ = new Set();
    saveNow(); renderAll();
    toast('已将 ' + n + ' 题改为「' + TYPE_LABEL[t] + '」（缺答案/选项的会标为待补全）');
  }

  function bindLibrary() {
    const dz = $('#dropzone');
    if (dz) {
      dz.addEventListener('click', () => $('#bankFile').click());
      ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
      ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
      dz.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) handleFiles(e.dataTransfer.files); });
    }
    $('#btnPickFiles').onclick = () => $('#bankFile').click();
    $('#btnAddNew').onclick = () => openQuestionModal(null, '');
    $('#btnNewSubject').onclick = newSubject;
    const subSearch = $('#subjectSearch');
    if (subSearch) subSearch.addEventListener('input', (e) => { subjectFilter = e.target.value; renderSubjectList(); });
    const subList = $('#subjectList');
    if (subList) subList.addEventListener('click', (e) => {
      const open = e.target.closest('[data-open-subject]');
      if (open) { ui.subject = open.dataset.openSubject; ui.filters = { kw: '', type: '', status: '' }; renderLibrary(); return; }
      const act = e.target.closest('[data-sub-act]');
      if (!act) return;
      const name = act.dataset.s;
      if (act.dataset.subAct === 'rename') renameSubject(name);
      else if (act.dataset.subAct === 'merge') mergeSubject(name);
      else if (act.dataset.subAct === 'delete') deleteSubject(name);
    });

  }

  function bindApiPanel() {
    if (!$('#apiPanel')) return;
    const statsLine = $('#apiStatsLine');
    if (statsLine) statsLine.textContent = apiStatsText();
    const onSaveApi = () => { saveApiForm(); saveNow(); setApiMsg('设置已保存（仅存本机）'); toast('API 设置已保存'); };
    $('#btnApiSave').onclick = onSaveApi;
    $('#btnApiTest').onclick = async () => {
      const api = saveApiForm(); save();
      if (!api.endpoint) { setApiMsg('请填写接口地址'); return; }
      setApiMsg('测试中…');
      const t0 = Date.now();
      try {
        await callChat([{ role: 'user', content: '只回复 OK' }], 8);
        setApiMsg('连接成功，用时 ' + (Date.now() - t0) + ' ms');
        updateApiStatsLine();
      } catch (err) { setApiMsg('连接失败：' + err.message); updateApiStatsLine(); }
    };
    $('#btnApiClassify').onclick = () => { saveApiForm(); apiClassifyMissing(false); };
    $('#btnApiAnalysis').onclick = () => { saveApiForm(); apiGenerateAnalysis(); };
    $('#btnApiStatsClear').onclick = () => { state.apiStats = { calls: 0, tokens: 0 }; saveNow(); updateApiStatsLine(); setApiMsg('调用统计已清除'); };
  }

  function bindDataPanel() {
    if (!$('#dataPanel')) return;
    $('#btnExportJson').onclick = exportJsonBackup;
    $('#btnExportHtml').onclick = exportHtmlSnapshot;
    $('#btnExportWrong').onclick = exportWrongJson;
    $('#btnImportJson').onclick = () => $('#backupFile').click();
    const dp = $('#dataPanel');
    if (dp) dp.addEventListener('click', (e) => {
      const b = e.target.closest('[data-reset]');
      if (b) doReset(b.dataset.reset);
      if (e.target.closest('#btnResetSubject')) {
        const sel = $('#resetSubjectSel');
        if (sel && sel.value) resetSubjectProgress(sel.value);
      }
    });
  }

  function setApiMsg(t) { const el = $('#apiMsg'); if (el) el.textContent = t; }
  function updateApiStatsLine() { const el = $('#apiStatsLine'); if (el) el.textContent = apiStatsText(); }
  function apiStatsText() { return '已调用 ' + (state.apiStats.calls || 0) + ' 次 · 估算 ' + (state.apiStats.tokens || 0) + ' token'; }

  /* ---------------- 编辑 / 新增题目 ---------------- */
  let editingId = null;
  function openQuestionModal(q, defaultSubject) {
    editingId = q ? q.id : null;
    const isNew = !q;
    const t = q ? q.type : 'single';
    const curSub = q ? q.subject : (defaultSubject || (allSubjects()[0] || '未分类'));
    const optText = q && q.options ? q.options.map((o, i) => String.fromCharCode(65 + i) + '. ' + o).join('\n') : '';
    const subs = allSubjects();
    showModal(`
      <div class="modal-head"><h3>${isNew ? '新增题目' : '编辑题目'}</h3><button class="x" data-close>×</button></div>
      <div class="form-grid">
        <label>科目<input id="fmSubject" list="fmSubList" value="${esc(curSub)}"></label>
        <label>题型<select id="fmType">${TYPES.map((x) => `<option value="${x}" ${x === t ? 'selected' : ''}>${TYPE_LABEL[x]}</option>`).join('')}</select></label>
        <label class="col2">题干<textarea id="fmStem" rows="3">${esc(q ? q.stem : '')}</textarea></label>
        <label class="col2">选项（每行一个，可带 A. 前缀；选择题/判断题填写，简答填空留空）<textarea id="fmOptions" rows="4">${esc(optText)}</textarea></label>
        <label class="col2">答案（选择/判断填字母，如 C 或 AB；填空/简答填参考答案文本）<textarea id="fmAnswer" rows="2">${esc(q ? q.answer : '')}</textarea></label>
        <label class="col2">解析（可选）<textarea id="fmAnalysis" rows="3">${esc(q ? q.analysis : '')}</textarea></label>
      </div>
      <datalist id="fmSubList">${subs.map((s) => `<option value="${esc(s)}"></option>`).join('')}</datalist>
      <div class="modal-actions">${q && q.analysisAI ? '<button class="btn ghost" id="fmClearAI">清除 AI 解析</button>' : ''}<span class="spacer"></span><button class="btn ghost" data-close>取消</button><button class="btn primary" id="fmSave">保存</button></div>
    `);
    const clearAI = $('#fmClearAI');
    if (clearAI) clearAI.onclick = () => {
      const old = state.questions.find((x) => x.id === editingId);
      if (!old) return;
      old.analysis = ''; old.analysisAI = false;
      closeModal(); saveNow(); renderAll(); toast('已清除 AI 解析');
    };
    $('#fmSave').onclick = () => {
      const subject = trim($('#fmSubject').value) || '未分类';
      const type = $('#fmType').value;
      const stem = $('#fmStem').value.trim();
      if (!stem) { toast('题干不能为空'); return; }
      const isChoice = type === 'single' || type === 'multi' || type === 'judge';
      const options = isChoice ? P.splitOptionsText($('#fmOptions').value) : [];
      const raw = {
        subject, type, stem, options,
        answer: $('#fmAnswer').value,
        analysis: $('#fmAnalysis').value,
        source: q ? q.source : 'manual',
        chapter: q ? q.chapter : '',
      };
      if (type === 'judge') {
        if (options.length < 2) raw.options = ['正确', '错误'];
        const s = trim(raw.answer);
        if (/^(对|正确|是|T|√|A)$/i.test(s)) raw.answer = 'A';
        else if (/^(错|错误|否|F|×|B)$/i.test(s)) raw.answer = 'B';
      }
      const fin = P.finalize(raw, { subject });
      if (isNew) {
        const base = makeBaseId(fin);
        if (state.questions.some((x) => x.id === base)) { toast('已有相同科目和题干的题目，未重复添加'); return; }
        fin.id = base;
        state.questions.push(fin);
      } else {
        const old = state.questions.find((x) => x.id === editingId);
        if (!old) { closeModal(); return; }
        const sameAnalysis = trim(raw.analysis) === trim(old.analysis || '');
        const keepAI = !!old.analysisAI && sameAnalysis && !!(old.analysis || '').trim();
        Object.assign(old, fin, { id: old.id, analysisAI: keepAI });
        if (old.type !== 'single' && old.type !== 'multi' && old.type !== 'judge') delete old.options;
      }
      closeModal();
      saveNow();
      renderAll();
      toast(fin.status === 'ok' ? '已保存' : '已保存（仍缺答案/选项，已标为待补全）');
    };
  }

  function deleteQuestion(id) {
    const q = state.questions.find((x) => x.id === id);
    if (!q) return;
    if (!confirm('删除这道题？\n' + String(q.stem).slice(0, 60))) return;
    state.questions = state.questions.filter((x) => x.id !== id);
    delete state.wrong[id];
    delete state.edits[id];
    if (state.session) {
      state.session.ids = state.session.ids.filter((x) => x !== id);
      if (!state.session.ids.length) state.session = null;
      else if (state.session.idx >= state.session.ids.length) state.session.idx = state.session.ids.length - 1;
    }
    saveNow();
    renderAll();
    toast('已删除');
  }

  /* ---------------- 科目操作 ---------------- */
  function newSubject() {
    const name = prompt('新建空科目名称');
    if (name == null) return;
    const nn = name.trim();
    if (!nn) return;
    if (!allSubjects().includes(nn)) state.extraSubjects.push(nn);
    saveNow(); renderAll(); toast('已新建科目「' + nn + '」');
  }
  function renameSubject(oldName) {
    const input = prompt('新的科目名（若已存在则合并到该科目）', oldName);
    if (input == null) return;
    const nn = input.trim();
    if (!nn || nn === oldName) return;
    const affected = state.questions.filter((q) => q.subject === oldName);
    affected.forEach((q) => { q.subject = nn; });
    state.extraSubjects = state.extraSubjects.map((s) => (s === oldName ? nn : s));
    if (!state.extraSubjects.includes(nn) && !state.questions.some((q) => q.subject === nn)) state.extraSubjects.push(nn);
    state.extraSubjects = Array.from(new Set(state.extraSubjects.filter((s) => s !== oldName || state.questions.some((q) => q.subject === oldName))));
    if (ui.subject === oldName) ui.subject = nn;
    saveNow(); renderAll(); toast('已重命名为「' + nn + '」');
  }
  function mergeSubject(oldName) {
    const others = allSubjects().filter((s) => s !== oldName);
    const count = state.questions.filter((q) => q.subject === oldName).length;
    showModal(`
      <div class="modal-head"><h3>合并科目</h3><button class="x" data-close>×</button></div>
      <p class="muted small">把「${esc(oldName)}」下的 ${count} 道题合并到下面选择的科目；也可在右侧输入新科目名。</p>
      <div class="form-grid">
        <label>选择已有科目<select id="mergeSelect">${others.length ? others.map((x) => `<option value="${esc(x)}">${esc(x)}</option>`).join('') : '<option value="">（没有其他科目）</option>'}</select></label>
        <label>或输入新科目名（留空则用左边选择）<input id="mergeNew" placeholder="新科目名"></label>
      </div>
      <div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn primary" id="mergeGo">合并</button></div>
    `);
    $('#mergeGo').onclick = () => {
      const sel = $('#mergeSelect');
      const inputVal = trim($('#mergeNew').value);
      const nn = inputVal || (sel ? sel.value : '');
      if (!nn || nn === oldName) { toast('请选择或输入一个不同的目标科目'); return; }
      state.questions.filter((q) => q.subject === oldName).forEach((q) => { q.subject = nn; });
      state.extraSubjects = state.extraSubjects.map((s) => (s === oldName ? nn : s));
      state.extraSubjects = Array.from(new Set(state.extraSubjects.filter((s) => s !== oldName)));
      if (ui.subject === oldName) ui.subject = nn;
      closeModal();
      saveNow(); renderAll(); toast('已合并到「' + nn + '」');
    };
  }
  function deleteSubject(name) {
    const ids = state.questions.filter((q) => q.subject === name).map((q) => q.id);
    if (!confirm('删除科目「' + name + '」及其中 ' + ids.length + ' 道题？不可撤销。')) return;
    state.questions = state.questions.filter((q) => q.subject !== name);
    ids.forEach((id) => { delete state.wrong[id]; delete state.edits[id]; });
    if (state.session) {
      state.session.ids = state.session.ids.filter((id) => !ids.includes(id));
      if (!state.session.ids.length) state.session = null;
      else if (state.session.idx >= state.session.ids.length) state.session.idx = state.session.ids.length - 1;
    }
    state.extraSubjects = state.extraSubjects.filter((s) => s !== name);
    if (ui.subject === name) ui.subject = null;
    saveNow(); renderAll(); toast('已删除科目');
  }

  /* ============================================================
   * 导入
   * ============================================================ */
  function showModal(html, sticky) {
    $('#modalRoot').innerHTML = `<div class="modal-backdrop"><div class="modal"${sticky ? ' data-sticky="1"' : ''}>${html}</div></div>`;
    document.body.classList.add('modal-open');
  }
  function closeModal() {
    $('#modalRoot').innerHTML = '';
    document.body.classList.remove('modal-open');
    pendingImport = null; // 关闭预览即放弃本次导入
  }

  async function readFileText(f) {
    if (typeof f.text === 'function') return await f.text();
    return await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result));
      fr.onerror = () => rej(fr.error || new Error('读取文件失败'));
      fr.readAsText(f);
    });
  }
  async function readFileBuffer(f) {
    if (typeof f.arrayBuffer === 'function') return await f.arrayBuffer();
    return await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = () => rej(fr.error || new Error('读取文件失败'));
      fr.readAsArrayBuffer(f);
    });
  }

  /* 扩展名缺失或不认识时，按文件内容嗅探类型（安卓文件选择器可能返回无扩展名的临时文件） */
  async function sniffFileKind(f) {
    try {
      const buf = await readFileBuffer(f);
      const u8 = new Uint8Array(buf);
      if (u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && (u8[2] === 0x03 || u8[2] === 0x05 || u8[2] === 0x07)) return 'docx'; // ZIP 头
      let text = '';
      try { text = new TextDecoder('utf-8').decode(u8.slice(0, 4000)); } catch (e) { return ''; }
      text = text.replace(/^\uFEFF/, '').trim();
      if (!text) return '';
      if (text.startsWith('{') || text.startsWith('[')) return 'json';
      if (text.indexOf('【题干】') >= 0 || text.indexOf('【题目】') >= 0) return 'txt';
      const firstLine = text.split(/\r?\n/)[0] || '';
      if (firstLine.indexOf('题干') >= 0 && (firstLine.indexOf(',') >= 0 || firstLine.indexOf('\t') >= 0)) return 'csv';
      if (/[\u4e00-\u9fa5]/.test(text)) return 'txt';
      return '';
    } catch (e) { return ''; }
  }

  async function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) { toast('没有选择文件'); return; }
    const candidates = [], warnings = [], tableQueue = [];
    toast('正在解析 ' + files.length + ' 个文件…', 1500);
    for (const f of files) {
      const fname = String(f.name || '未命名文件');
      try {
        let ext = '';
        const em = /\.(json|csv|txt|docx)\s*$/i.exec(fname);
        if (em) ext = em[1].toLowerCase();
        else ext = await sniffFileKind(f);
        if (ext === 'json') candidates.push(...P.parseJson(await readFileText(f), fname));
        else if (ext === 'csv') candidates.push(...P.parseCsv(await readFileText(f), fname));
        else if (ext === 'txt') candidates.push(...P.parseTxt(await readFileText(f), fname));
        else if (ext === 'docx') {
          const r = await P.parseDocxFile(await readFileBuffer(f), fname);
          candidates.push(...r.questions);
          (r.warnings || []).forEach((w) => warnings.push('【' + fname + '】' + w));
          if (!r.questions.length && !(r.tables && r.tables.length)) {
            const st = r.stats || {};
            warnings.push('【' + fname + '】未识别到题目（段落 ' + (st.paragraphs || 0) + '，表格 ' + (st.tables || 0) + '，答案行 ' + (st.answers || 0) + '，编号行 ' + (st.numbered || 0) + '）'
              + (st.firstLines && st.firstLines.length ? '；开头内容：' + st.firstLines.join(' ／ ') : ''));
          }
          if (r.tables && r.tables.length) {
            tableQueue.push({ rows: r.tables[0], fileName: fname, skipped: r.tables.length - 1 });
            if (r.tables.length > 1) warnings.push('【' + fname + '】检测到 ' + r.tables.length + ' 张未识别表头的表格，仅第一张可手动映射');
          }
        } else {
          warnings.push('【' + fname + '】无法识别文件类型：不是 JSON / CSV / TXT，也不是有效的 DOCX（旧版 .doc 请另存为 .docx 或 TXT）');
        }
      } catch (err) {
        warnings.push('【' + fname + '】解析失败：' + err.message);
      }
    }
    if (!candidates.length && !tableQueue.length) {
      alert('没有解析出题目。\n' + (warnings.length ? warnings.join('\n') : '请检查文件格式，或参考页面底部的格式说明。') + '\n\n如果仍失败，请把这段提示连同原文件反馈。');
      return;
    }
    openImportModal({ candidates, warnings, table: tableQueue[0] || null, files: files.map((f) => f.name) });
  }

  function openImportModal(pending) {
    pendingImport = pending;
    const c = pending.candidates || [];
    const inc = c.filter((q) => P.computeStatus(q) !== 'ok').length;
    const dup = countImportDuplicates(c);
    const rowsHtml = c.map(importRowHtml).join('');
    const tableHtml = pending.table ? tableMapHtml(pending.table) : '';
    showModal(`
      <div class="modal-head sticky-head">
        <h3>导入预览</h3>
        <div class="row">
          <button class="btn ghost" data-close>取消</button>
          <button class="btn primary" id="btnConfirmImport" ${c.length ? '' : 'disabled'}>确认导入 ${c.length} 题</button>
          <button class="x" data-close>×</button>
        </div>
      </div>
      <div class="import-summary">
        <span>解析出 <b>${c.length}</b> 题</span>
        <span>待补全 <b>${inc}</b></span>
        <span>预计重复 <b>${dup}</b></span>
        <span class="muted small">文件：${esc(pending.files.join('、'))}</span>
      </div>
      ${pending.warnings && pending.warnings.length ? `<div class="warnbox"><b>提示</b><ul>${pending.warnings.map((w) => '<li>' + esc(w) + '</li>').join('')}</ul></div>` : ''}
      ${tableHtml}
      ${c.length ? `<details class="muted small" style="margin:6px 0"><summary>校验说明</summary>选择题答案存字母（如 C / AB）；判断题答案存 A=正确、B=错误；填空/简答答案存文本。选项解析后不可在此修改，可导入后在「编辑」里改。</details>` : ''}
      <div class="import-list">${rowsHtml || '<p class="muted">还没有题目可预览。</p>'}</div>
    `, true);
    bindImportModal(pending);
  }

  function countImportDuplicates(cands) {
    const baseSet = new Set(state.questions.map((q) => q.id));
    let dup = 0;
    for (const c of cands) {
      const q = P.finalize(Object.assign({}, c), { subject: c.subject || '未分类' });
      if (!q.stem) continue;
      const base = makeBaseId(q);
      if (baseSet.has(base)) dup++; else baseSet.add(base);
    }
    return dup;
  }

  function importRowHtml(q, i) {
    const opts = q.options && q.options.length ? `<div class="muted small" style="margin:2px 0 4px">选项：${esc(q.options.map((o, j) => String.fromCharCode(65 + j) + '. ' + o).join(' | '))}</div>` : '';
    const st = q.status !== 'ok' ? '<span class="tag bad">待补全</span>' : '';
    return `<div class="import-row" data-di="${i}">
      <div class="top"><span class="tag">#${i + 1}</span><span class="tag type-${esc(q.type)}">${TYPE_LABEL[q.type] || esc(q.type)}</span>${st}${q.note ? `<span class="tag warn">${esc(q.note)}</span>` : ''}<span class="muted small">${esc(q.source || '')}</span></div>
      <div class="grid2">
        <label>科目<input data-f="subject" value="${esc(q.subject || '')}"></label>
        <label>题型<select data-f="type">${TYPES.map((t) => `<option value="${t}" ${t === q.type ? 'selected' : ''}>${TYPE_LABEL[t]}</option>`).join('')}</select></label>
        <label class="full">题干<textarea data-f="stem" rows="2">${esc(q.stem || '')}</textarea></label>
        <label class="full">答案<textarea data-f="answer" rows="1">${esc(q.answer || '')}</textarea></label>
        <label class="full">解析<textarea data-f="analysis" rows="1">${esc(q.analysis || '')}</textarea></label>
      </div>
      ${opts}
    </div>`;
  }

  function tableMapHtml(t) {
    const rows = t.rows || [];
    const ncols = rows.reduce((m, r) => Math.max(m, r.length), 0);
    const head = rows[0] || [];
    const hint = {}; const hintOptionCols = [];
    head.forEach((cell, i) => {
      const c = P.classifyHeaderCell(P.normKey(cell));
      if (!c) return;
      if (c.f === 'option') { hintOptionCols.push(i); if (hint.option === undefined) hint.option = i; }
      else if (hint[c.f] === undefined) hint[c.f] = i;
    });
    const colOpts = (sel) => '<option value="">（不选）</option>' + Array.from({ length: ncols }, (_, i) => `<option value="${i}" ${sel === i ? 'selected' : ''}>第 ${i + 1} 列：${esc(String(head[i] || '').slice(0, 14))}</option>`).join('');
    const previewRows = rows.slice(0, 4).map((r) => '<tr>' + Array.from({ length: ncols }, (_, i) => '<td>' + esc(String(r[i] || '').slice(0, 40)) + '</td>').join('') + '</tr>').join('');
    const optChecks = Array.from({ length: ncols }, (_, i) => `<label><input type="checkbox" class="tm-opt" data-col="${i}" ${hintOptionCols.includes(i) ? 'checked' : ''}> 第${i + 1}列</label>`).join('');
    return `<div class="tablemap">
      <h4>检测到未识别表头的表格（${rows.length} 行 × ${ncols} 列，来自 ${esc(t.fileName)}）</h4>
      <div class="tbl-wrap"><table><tbody>${previewRows}</tbody></table></div>
      <div class="form-grid" style="margin-top:8px">
        <label>题干列<select id="tmStem">${colOpts(hint.stem)}</select></label>
        <label>答案列<select id="tmAnswer">${colOpts(hint.answer)}</select></label>
        <label>解析列<select id="tmAnalysis">${colOpts(hint.analysis)}</select></label>
        <label>题型列<select id="tmType">${colOpts(hint.type)}</select></label>
        <label>科目列<select id="tmSubject">${colOpts(hint.subject)}</select></label>
        <label>选项列（可多选，按列顺序对应 A、B、C…）<div class="tm-opts">${optChecks}</div></label>
      </div>
      <label class="switch"><input type="checkbox" id="tmHeader" checked> 第一行是表头</label>
      <div class="row" style="margin-top:8px"><button class="btn small primary" id="btnMapTable">解析该表格并加入预览</button>${t.skipped ? `<span class="muted small">另有 ${t.skipped} 张表格未处理</span>` : ''}</div>
    </div>`;
  }

  function bindImportModal(pending) {
    const list = $('.import-list');
    if (list) {
      const onChange = (e) => {
        const row = e.target.closest('[data-di]');
        if (!row || !e.target.dataset.f) return;
        const i = Number(row.dataset.di);
        if (pending.candidates[i]) pending.candidates[i][e.target.dataset.f] = e.target.value;
      };
      list.addEventListener('input', onChange);
      list.addEventListener('change', onChange);
    }
    const mapBtn = $('#btnMapTable');
    if (mapBtn) mapBtn.onclick = () => {
      const getCol = (id) => { const el = $(id); return !el || el.value === '' ? undefined : Number(el.value); };
      const stem = getCol('#tmStem');
      if (stem === undefined) { toast('请先选择题干列'); return; }
      const rows = pending.table.rows;
      const optCols = $$('.tm-opt').filter((c) => c.checked).map((c) => Number(c.dataset.col)).sort((a, b) => a - b)
        .map((col, i) => ({ col, letter: String.fromCharCode(65 + i) }));
      const map = {
        stem, answer: getCol('#tmAnswer'), analysis: getCol('#tmAnalysis'), type: getCol('#tmType'), subject: getCol('#tmSubject'),
        optionCols: optCols, headerRow: $('#tmHeader').checked ? 0 : -1,
      };
      const drafts = P.tableToDrafts(rows, map, { subject: P.subjectFromFile(pending.table.fileName), source: 'docx' });
      if (!drafts.length) { toast('没有解析出题目，请检查列映射'); return; }
      pending.candidates.push(...drafts);
      pending.warnings = pending.warnings || [];
      pending.warnings.push('表格「' + pending.table.fileName + '」已解析出 ' + drafts.length + ' 题');
      pending.table = null;
      openImportModal(pending);
    };
    const btn = $('#btnConfirmImport');
    if (btn) btn.onclick = () => confirmImport(pending);
  }

  function confirmImport(pending) {
    const existing = new Set(state.questions.map((q) => q.id));
    let added = 0, dup = 0, inc = 0;
    for (const c of pending.candidates) {
      const fin = P.finalize(Object.assign({}, c), { subject: c.subject || '未分类', source: c.source || 'import' });
      if (!fin.stem) continue;
      const base = makeBaseId(fin);
      if (existing.has(base)) { dup++; continue; }
      // 保留 docx 解析时给的提示，除非用户手动改过字段后不再适用
      const keepNote = (c.note && fin.status === 'incomplete') ? c.note : (c.note && c.type === fin.type ? c.note : '');
      const q = Object.assign({}, c, fin, { id: base, source: c.source || 'import', analysisAI: !!c.analysisAI, note: keepNote });
      if (!(q.type === 'single' || q.type === 'multi' || q.type === 'judge')) delete q.options;
      state.questions.push(q);
      existing.add(base);
      added++;
      if (q.status !== 'ok') inc++;
    }
    closeModal();
    state.lastReport = '导入了 ' + added + ' 题' + (dup ? '（重复跳过 ' + dup + ' 题）' : '') + (inc ? '，其中待补全 ' + inc + ' 题' : '');
    saveNow();
    renderAll();
    toast('成功导入 ' + added + ' 题' + (dup ? '，跳过重复 ' + dup + ' 题' : ''));
    // 用户显式开启 API 时，才自动把未分类/待补全交出去
    if (state.settings.api.enabled && state.questions.some((q) => q.subject === '未分类' || !q.subject)) {
      apiClassifyMissing(true);
    }
  }

  /* ============================================================
   * 备份、导出、重置
   * ============================================================ */
  function backupSnapshot() {
    const copy = JSON.parse(JSON.stringify(state));
    copy.settings.api.key = '';
    copy.savedAt = Date.now();
    return copy;
  }
  function exportJsonBackup() {
    const data = backupSnapshot();
    download('复习系统备份-' + tsName() + '.json', new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    toast('已导出备份 JSON（不含 API Key）');
  }
  function exportWrongJson() {
    const items = state.questions.filter((q) => state.wrong[q.id]).map((q) => Object.assign({}, q, {
      wrongCount: state.wrong[q.id].count || 0,
      wrongAt: state.wrong[q.id].lastAt || 0,
      edits: state.edits[q.id] || [],
    }));
    download('错题本-' + tsName() + '.json', new Blob([JSON.stringify({ exportedAt: Date.now(), count: items.length, questions: items }, null, 2)], { type: 'application/json' }));
    toast('已导出错题 ' + items.length + ' 道');
  }
  function exportHtmlSnapshot() {
    const copy = backupSnapshot();
    const clone = document.documentElement.cloneNode(true);
    ['homeRoot', 'libraryMain', 'subjectDetail', 'reviewRoot'].forEach((id) => { const el = clone.querySelector('#' + id); if (el) el.innerHTML = ''; });
    const mr = clone.querySelector('#modalRoot'); if (mr) mr.innerHTML = '';
    const t = clone.querySelector('#toast'); if (t) { t.textContent = ''; t.hidden = true; }
    const seed = clone.querySelector('#seedData');
    if (seed) seed.textContent = JSON.stringify(copy).replace(/</g, '\\u003c');
    const html = '<!DOCTYPE html>\n' + clone.outerHTML;
    download('复习系统快照-' + tsName() + '.html', new Blob([html], { type: 'text/html' }));
    toast('已导出含数据 HTML（不含 API Key）');
  }
  function onBackupFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(String(reader.result));
        if (!data || !Array.isArray(data.questions)) throw new Error('备份文件缺少 questions 数组');
        if (!confirm('将用该备份覆盖当前全部数据（' + data.questions.length + ' 题），继续？')) return;
        const keepKey = (state.settings && state.settings.api && state.settings.api.key) || '';
        state = hydrate(data);
        if (!state.settings.api.key && keepKey) state.settings.api.key = keepKey;
        ui.subject = null;
        saveNow(); renderAll();
        toast('备份已导入');
      } catch (err) { alert('导入失败：' + err.message); }
    };
    reader.onerror = () => alert('读取文件失败');
    reader.readAsText(file);
  }
  function doReset(kind) {
    const msgs = {
      session: '清空答题进度（当前未完成的一轮）？',
      wrong: '清空错题本？',
      edits: '清空改答记录？',
      all: '清空全部数据（题库、科目、错题、进度、改答记录）？API 设置会保留。',
    };
    if (!confirm(msgs[kind] + '\n建议先导出备份。')) return;
    if (kind === 'session') state.session = null;
    else if (kind === 'wrong') state.wrong = {};
    else if (kind === 'edits') state.edits = {};
    else if (kind === 'all') {
      const keep = JSON.parse(JSON.stringify(state.settings));
      state = freshState();
      state.settings = keep;
      ui.subject = null;
      ui.reviewView = 'home';
      wrongFilter.subjectExact = 'all'; wrongFilter.subjectSearch = ''; wrongFilter.type = ''; wrongFilter.kw = '';
    }
    saveNow(); renderAll(); toast('已重置');
  }
  function resetSubjectProgress(name) {
    if (!confirm('重置「' + name + '」的答题进度、错题和改答记录（保留题目）？')) return;
    const ids = state.questions.filter((q) => q.subject === name).map((q) => q.id);
    ids.forEach((id) => { delete state.wrong[id]; delete state.edits[id]; });
    if (state.session && (state.session.subject === name || (state.session.ids || []).some((id) => ids.includes(id)))) state.session = null;
    saveNow(); renderAll(); toast('已重置该科目进度');
  }

  /* ============================================================
   * 可选 API（默认关闭）
   * ============================================================ */
  function readApiForm() {
    return {
      enabled: !!( $('#apiEnabled') && $('#apiEnabled').checked),
      endpoint: (($('#apiEndpoint') && $('#apiEndpoint').value) || '').trim(),
      model: (($('#apiModel') && $('#apiModel').value) || '').trim(),
      key: (($('#apiKey') && $('#apiKey').value) || '').trim(),
      temperature: Number(($('#apiTemp') && $('#apiTemp').value)),
      timeout: Number(($('#apiTimeout') && $('#apiTimeout').value)) || 20000,
      proxy: (($('#apiProxy') && $('#apiProxy').value) || '').trim(),
    };
  }
  function saveApiForm() {
    const api = readApiForm();
    if (!isFinite(api.temperature)) api.temperature = 0.2;
    if (api.timeout < 3000) api.timeout = 3000;
    state.settings.api = api;
    save();
    return api;
  }
  function needsKey(api) { return /^https?:\/\/(api\.)?openai\.com/i.test(api.endpoint || ''); }

  async function callChat(messages, maxTokens) {
    const api = state.settings.api;
    const url = (api.proxy || '').trim() || (api.endpoint || '').trim();
    if (!url) throw new Error('未填写接口地址');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), api.timeout || 20000);
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (api.key) headers.Authorization = 'Bearer ' + api.key;
      const res = await fetch(url, {
        method: 'POST', headers,
        body: JSON.stringify({ model: api.model || 'gpt-4o-mini', messages, temperature: Number(api.temperature) || 0, max_tokens: maxTokens || 800 }),
        signal: ctrl.signal,
      });
      const txt = await res.text();
      if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + txt.slice(0, 180));
      let data;
      try { data = JSON.parse(txt); } catch (e) { throw new Error('接口返回不是 JSON（检查地址是否为 /chat/completions）'); }
      const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (!content) throw new Error('接口返回缺少 content');
      state.apiStats.calls = (state.apiStats.calls || 0) + 1;
      state.apiStats.tokens = (state.apiStats.tokens || 0) + Math.round((JSON.stringify(messages).length + String(content).length) / 4);
      save();
      return String(content);
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('请求超时（' + (api.timeout || 20000) + ' ms）');
      if (e instanceof TypeError) throw new Error('网络错误或被 CORS 拦截：' + e.message);
      throw e;
    } finally { clearTimeout(timer); }
  }

  function parseJsonLoose(text) {
    let t = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
    try { return JSON.parse(t); } catch (e) { /* 继续尝试截取 */ }
    for (const pair of [['[', ']'], ['{', '}']]) {
      const a = t.indexOf(pair[0]), b = t.lastIndexOf(pair[1]);
      if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (e2) { /* 下一个 */ } }
    }
    throw new Error('模型返回不是有效 JSON');
  }

  const KEYWORD_RULES = [
    { subject: '医学心理学', keywords: ['心理', '精神', '人格', '认知', '情绪', '应激', '弗洛伊德', '行为'] },
    { subject: '健康评估', keywords: ['评估', '体征', '症状', '发热', '黄疸', '水肿', '心电', '影像', '叩诊', '听诊', '护理'] },
  ];
  function ruleClassify(list) {
    const existing = allSubjects().filter((s) => s !== '未分类');
    let n = 0;
    list.forEach((q) => {
      let s = '';
      for (const e of existing) { if (e && q.stem.indexOf(e) >= 0) { s = e; break; } }
      if (!s) for (const r of KEYWORD_RULES) { if (r.keywords.some((k) => q.stem.indexOf(k) >= 0)) { s = r.subject; break; } }
      if (s) { q.subject = s; n++; }
    });
    return n;
  }

  async function apiClassifyMissing(auto) {
    const api = state.settings.api;
    const targets = state.questions.filter((q) => !q.subject || q.subject === '未分类');
    if (!targets.length) { if (!auto) toast('没有未分类的题目'); return; }
    if (!api.enabled || (needsKey(api) && !api.key)) {
      const n = ruleClassify(targets);
      saveNow(); renderAll();
      toast((api.enabled ? '未填 API Key' : '未启用 API') + '，已按本地规则归类 ' + n + ' 题');
      return;
    }
    const allowed = allSubjects().filter((s) => s !== '未分类');
    let done = 0;
    for (let i = 0; i < targets.length; i += 20) {
      const batch = targets.slice(i, i + 20);
      const lines = batch.map((q, idx) => idx + '. ' + String(q.stem).replace(/\s+/g, ' ').slice(0, 120)).join('\n');
      try {
        const content = await callChat([
          { role: 'system', content: '你是题库整理助手。根据题目内容把每题分到已有科目；确实不合适可以新建简短的科目名；无法归类填 未分类。只返回 JSON 数组，格式 [{"i":0,"subject":"科目名"}]，不要解释。' },
          { role: 'user', content: '已有科目：' + (allowed.join('、') || '（无）') + '\n题目：\n' + lines },
        ], 700);
        const arr = parseJsonLoose(content);
        if (!Array.isArray(arr)) throw new Error('返回不是数组');
        arr.forEach((o) => {
          const idx = Number(o && o.i);
          const s = trim(o && o.subject).slice(0, 30);
          if (Number.isInteger(idx) && batch[idx] && s) { batch[idx].subject = s; done++; }
        });
      } catch (err) {
        const n = ruleClassify(batch);
        done += n;
        toast('API 失败，本批已回退规则分类：' + err.message, 3500);
      }
    }
    saveNow(); renderAll();
    toast('分类完成：' + done + ' / ' + targets.length + ' 题');
  }

  async function apiGenerateAnalysis() {
    const api = state.settings.api;
    const targets = state.questions.filter((q) => !q.analysis || !q.analysis.trim());
    if (!targets.length) { toast('没有缺解析的题目'); return; }
    if (!api.enabled) { toast('请先启用并保存 API 设置'); return; }
    if (needsKey(api) && !api.key) { toast('请先填写 API Key'); return; }
    if (!confirm('将为 ' + targets.length + ' 道缺解析的题调用 API 生成简要解析，可能产生接口费用。继续？')) return;
    let ok = 0;
    for (let i = 0; i < targets.length; i += 8) {
      const batch = targets.slice(i, i + 8);
      const body = batch.map((q, idx) => {
        const opts = (q.options || []).map((o, j) => String.fromCharCode(65 + j) + '. ' + o).join(' | ');
        return idx + '. 题干：' + String(q.stem).slice(0, 300) + (opts ? '\n选项：' + opts : '') + '\n答案：' + (q.answer || '（无）');
      }).join('\n\n');
      try {
        const content = await callChat([
          { role: 'system', content: '你是教学辅导助手。为每道题写一段简明解析（50~150 字），只返回 JSON 数组，格式 [{"i":0,"analysis":"解析内容"}]，不要解释。' },
          { role: 'user', content: body },
        ], 1200);
        const arr = parseJsonLoose(content);
        if (!Array.isArray(arr)) throw new Error('返回不是数组');
        arr.forEach((o) => {
          const idx = Number(o && o.i);
          const a = trim(o && o.analysis);
          if (Number.isInteger(idx) && batch[idx] && a) { batch[idx].analysis = a; batch[idx].analysisAI = true; ok++; }
        });
      } catch (err) {
        toast('API 生成解析失败，已停止：' + err.message, 3500);
        break;
      }
    }
    saveNow(); renderAll();
    toast('已为 ' + ok + ' 题生成解析');
  }

  /* ============================================================
   * 复习答题
   * ============================================================ */
  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
    return a;
  }
  function charSet(str) {
    const s = new Set();
    const t = String(str || '').replace(/\s+/g, '');
    for (let i = 0; i < t.length - 1; i++) s.add(t.slice(i, i + 2));
    if (!s.size && t) s.add(t);
    return s;
  }
  function jaccard(a, b) {
    if (!a.size || !b.size) return 0;
    let inter = 0;
    const [x, y] = a.size < b.size ? [a, b] : [b, a];
    for (const v of x) if (y.has(v)) inter++;
    return inter / (a.size + b.size - inter);
  }
  function similarityOrder(list) {
    if (list.length < 3) return list.slice();
    const sets = list.map((q) => charSet((q.options && q.options.length) ? q.options.join(' ') : q.stem));
    const n = list.length;
    const used = new Uint8Array(n);
    const order = [0]; used[0] = 1;
    let cur = 0;
    for (let k = 1; k < n; k++) {
      let best = -1, bi = -1;
      for (let j = 0; j < n; j++) {
        if (used[j]) continue;
        const sim = jaccard(sets[cur], sets[j]);
        if (sim > best) { best = sim; bi = j; }
      }
      used[bi] = 1; order.push(bi); cur = bi;
    }
    return order.map((i) => list[i]);
  }

  function wrongBankHtml() {
    const list = state.questions.filter((q) => state.wrong[q.id]);
    const items = list.map((q) => {
      const w = state.wrong[q.id];
      const hist = state.edits[q.id] || [];
      return `<details class="wrong-item" data-wid="${esc(q.id)}">
        <summary>${esc(String(q.stem).slice(0, 70))}${String(q.stem).length > 70 ? '…' : ''}
          <span class="wrong-meta">· ${TYPE_LABEL[q.type] || q.type} · ${esc(q.subject)} · 错 ${w.count || 1} 次 · 最近 ${fmtTime(w.lastAt || Date.now())}</span></summary>
        ${qCoreHtml(q)}
        <div class="row" style="margin-top:8px">
          <button class="btn small" data-unwrong="${esc(q.id)}">移除（已掌握）</button>
          ${hist.length ? `<span class="muted small">改答记录 ${hist.length} 条</span>` : ''}
        </div>
        ${hist.length ? `<details class="hist"><summary>查看改答记录（${hist.length} 条）</summary><ol>${hist.map((h) => `<li><span class="ht">${fmtTime(h.at)}${h.sawAnswer ? ' · 已看参考答案后修改' : ' · 首次提交'}</span><br>${esc(h.text || '')}</li>`).join('')}</ol></details>` : ''}
      </details>`;
    }).join('');
    return `<details class="card" id="wrongBank"><summary>错题库（${list.length}）${list.length ? '' : ' · 暂无错题'}</summary>
      ${list.length ? `<div class="wrong-list">${items}</div>` : '<p class="muted">答错的题目会自动收在这里；答对不自动移出，除非开启自动移出。</p>'}
    </details>`;
  }

  function orderPool(pool, mode) {
    if (mode === 'similar') return similarityOrder(pool);
    if (mode === 'original') return pool.slice();
    return shuffle(pool);
  }

  /* ---------- 复习答题首页：两个入口 ---------- */
  function reviewHomeHtml() {
    const okCount = state.questions.filter((q) => q.status === 'ok').length;
    const wrongN = state.questions.filter((q) => state.wrong[q.id]).length;
    const inc = state.questions.length - okCount;
    return `<div class="review-wrap">
      <div class="card">
        <div class="review-head"><h2>复习答题</h2>${inc ? `<span class="tag bad">待补全 ${inc} 题不参与</span>` : ''}</div>
        <p class="muted" style="margin:4px 0 12px">先选择要做的事：开始一轮复习，或进入错题库查看与单独复习错题。</p>
        <div class="mode-cards">
          <button class="mode-card" id="rvStart"><div class="mc-title">开始复习</div><div class="mc-sub">可复习 ${okCount} 题 · 进入后选择科目、模式、题数与题型</div></button>
          <button class="mode-card" id="rvWrong"><div class="mc-title">错题库</div><div class="mc-sub">${wrongN ? wrongN + ' 道错题 · 查看详情、移除已掌握、单独复习' : '暂无错题 · 答错的题会自动收进来'}</div></button>
        </div>
      </div>
    </div>`;
  }
  function bindReviewHome() {
    $('#rvStart').onclick = () => { ui.reviewView = 'start'; renderReview(); };
    $('#rvWrong').onclick = () => { ui.reviewView = 'wrong'; renderReview(); };
  }

  /* ---------- 错题库视图 ---------- */
  function wrongFilteredList() {
    const kw = (wrongFilter.kw || '').trim().toLowerCase();
    const sub = ((wrongFilter.subjectSearch || '').trim()
      || (wrongFilter.subjectExact && wrongFilter.subjectExact !== 'all' ? wrongFilter.subjectExact : '')).toLowerCase();
    return state.questions.filter((q) => state.wrong[q.id]
      && (!sub || String(q.subject || '').toLowerCase().includes(sub))
      && (!wrongFilter.type || q.type === wrongFilter.type)
      && (!kw || (q.stem + ' ' + (q.answer || '') + ' ' + (q.analysis || '') + ' ' + (q.options || []).join(' ')).toLowerCase().includes(kw)));
  }
  function wrongItemHtml(q) {
    const w = state.wrong[q.id];
    const hist = state.edits[q.id] || [];
    return `<details class="wrong-item" data-wid="${esc(q.id)}">
      <summary>${esc(String(q.stem).slice(0, 70))}${String(q.stem).length > 70 ? '…' : ''}
        <span class="wrong-meta">· ${TYPE_LABEL[q.type] || q.type} · ${esc(q.subject)} · 错 ${w.count || 1} 次 · 最近 ${fmtTime(w.lastAt || Date.now())}</span></summary>
      ${qCoreHtml(q)}
      <div class="row" style="margin-top:8px">
        <button class="btn small" data-unwrong="${esc(q.id)}">移除（已掌握）</button>
        ${hist.length ? `<span class="muted small">改答记录 ${hist.length} 条</span>` : ''}
      </div>
      ${hist.length ? `<details class="hist"><summary>查看改答记录（${hist.length} 条）</summary><ol>${hist.map((h) => `<li><span class="ht">${fmtTime(h.at)}${h.sawAnswer ? ' · 已看参考答案后修改' : ' · 首次提交'}</span><br>${esc(h.text || '')}</li>`).join('')}</ol></details>` : ''}
    </details>`;
  }
  function wrongViewHtml() {
    const totalWrong = state.questions.filter((q) => state.wrong[q.id]).length;
    const subs = allSubjects();
    return `<div class="review-wrap">
      <div class="card">
        <div class="review-head"><button class="btn ghost small" id="wvBack">← 返回</button><h2>错题库</h2><span class="tag warn">${totalWrong} 道</span></div>
        <p class="muted small" style="margin:4px 0 0">可按科目、题型、关键词查找错题；点开题目查看题干、答案、解析和改答记录。</p>
        <div class="form-grid" style="margin-top:10px">
          <label>科目（选择已有）<select id="wsSubjectSelect">
            <option value="all">全部科目</option>
            ${subs.map((x) => `<option value="${esc(x)}" ${wrongFilter.subjectExact === x ? 'selected' : ''}>${esc(x)}</option>`).join('')}
          </select></label>
          <label>科目搜索（可输入关键字）<input id="wsSubject" type="search" placeholder="输入关键字查找科目，留空则用左边选择" value="${esc(wrongFilter.subjectSearch)}"></label>
          <label>题型<select id="wsType">${typeOptions(wrongFilter.type, true)}</select></label>
          <label>题干关键词（可输入查找）<input id="wsKw" type="search" placeholder="输入关键词查找错题" value="${esc(wrongFilter.kw)}"></label>
          <label>复习顺序<select id="wsMode">
            <option value="random">乱序答题</option>
            <option value="original">按题库原始顺序</option>
            <option value="similar">按选项相似度排序</option>
          </select></label>
          <label>每轮题数（选择或输入）<div class="row" style="gap:6px">
            <select id="wsCountPreset" style="flex:1"><option value="all">全部</option><option value="10">10 题</option><option value="20">20 题</option><option value="50">50 题</option><option value="custom">自定义…</option></select>
            <input id="wsCountIn" type="number" min="1" step="1" placeholder="输入数量" style="flex:1">
          </div></label>
        </div>
        <div class="setup-foot">
          <button class="btn primary" id="wsStart">开始复习错题</button>
          <span class="muted small" id="wsCount"></span>
        </div>
      </div>
      <div id="wrongList" class="wrong-list"></div>
    </div>`;
  }
  function renderWrongList() {
    const host = $('#wrongList');
    if (!host) return;
    const list = wrongFilteredList();
    host.innerHTML = list.length ? list.map(wrongItemHtml).join('') : '<p class="muted">没有符合条件的错题。</p>';
    const cnt = $('#wsCount');
    if (cnt) cnt.textContent = '当前筛选 ' + list.length + ' 道可复习（待补全题不参与复习）';
    const btn = $('#wsStart');
    if (btn) btn.disabled = !list.some((q) => q.status === 'ok');
  }
  function bindWrongView() {
    $('#wvBack').onclick = () => { ui.reviewView = 'home'; renderReview(); };
    const update = () => {
      wrongFilter.subjectSearch = $('#wsSubject').value;
      wrongFilter.type = $('#wsType').value;
      wrongFilter.kw = $('#wsKw').value;
      renderWrongList();
    };
    $('#wsSubject').addEventListener('input', update);
    $('#wsSubjectSelect').addEventListener('change', () => {
      wrongFilter.subjectExact = $('#wsSubjectSelect').value;
      if (wrongFilter.subjectExact !== 'all') { $('#wsSubject').value = ''; wrongFilter.subjectSearch = ''; }
      renderWrongList();
    });
    $('#wsType').addEventListener('change', update);
    $('#wsKw').addEventListener('input', update);
    const wsPreset = $('#wsCountPreset');
    const wsCount = $('#wsCountIn');
    if (wsPreset && wsCount) {
      wsPreset.addEventListener('change', () => {
        const v = wsPreset.value;
        if (v === 'all') wsCount.value = '';
        else if (v !== 'custom') wsCount.value = v;
        else wsCount.focus();
      });
      wsCount.addEventListener('input', () => {
        const v = wsCount.value.trim();
        wsPreset.value = v === '' ? 'all' : (['10', '20', '50'].includes(v) ? v : 'custom');
      });
    }
    $('#wsStart').onclick = startWrongSession;
    $('#wrongList').addEventListener('click', (e) => {
      const b = e.target.closest('[data-unwrong]');
      if (!b) return;
      const id = b.dataset.unwrong;
      if (!confirm('标记为已掌握并移出错题本？')) return;
      delete state.wrong[id];
      saveNow();
      renderReview();
      toast('已移出错题本');
    });
    renderWrongList();
  }
  function startWrongSession() {
    const pool = wrongFilteredList().filter((q) => q.status === 'ok');
    if (!pool.length) { toast('没有符合条件的可复习错题'); return; }
    const mode = $('#wsMode').value || 'random';
    const countRaw = ($('#wsCountIn') && $('#wsCountIn').value || '').trim();
    const count = countRaw === '' ? 0 : Math.max(0, parseInt(countRaw, 10) || 0);
    let ordered = orderPool(pool, mode);
    if (count > 0) ordered = ordered.slice(0, count);
    state.session = {
      ids: ordered.map((q) => q.id), idx: 0,
      subject: ((wrongFilter.subjectSearch || '').trim() || (wrongFilter.subjectExact !== 'all' ? wrongFilter.subjectExact : '') || 'all'),
      mode, count, type: wrongFilter.type || '', kw: wrongFilter.kw || '', wrongOnly: true,
      answered: {}, pending: {}, drafts: {}, startedAt: Date.now(), done: false, roundLogged: false, fromView: 'wrong',
    };
    saveNow(); renderReview(); window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ---------- 开始复习设置 ---------- */
  function setupHtml() {
    const subs = allSubjects();
    const s = state.settings;
    const okCount = state.questions.filter((q) => q.status === 'ok').length;
    const incCount = state.questions.length - okCount;
    const sel = s.mode || 'random';
    const cnt = s.count || 0;
    const presetSel = cnt === 0 ? 'all' : ([10, 20, 50].includes(cnt) ? String(cnt) : 'custom');
    return `<div class="review-wrap">
      <div class="card">
        <div class="review-head"><button class="btn ghost small" id="rsBack">← 返回</button><h2>开始复习</h2><span class="tag">可复习 ${okCount} 题</span>${incCount ? `<span class="tag bad">待补全 ${incCount} 题不参与</span>` : ''}</div>
        <p class="muted small" style="margin:4px 0 0">选择题提交后立即判分；填空/简答提交后显示参考答案，由你自行判断对错；答错自动进错题本。</p>
        <div class="setup-grid">
          <label>科目（选择已有）<select id="rsSubjectSelect">
            <option value="all">全部科目</option>
            ${subs.map((x) => `<option value="${esc(x)}">${esc(x)}</option>`).join('')}
          </select></label>
          <label>科目搜索（可输入关键字）<input id="rsSubject" type="search" placeholder="输入关键字查找科目，留空则用左边选择"></label>
          <label>模式
            <select id="rsMode">
              <option value="random" ${sel === 'random' ? 'selected' : ''}>乱序答题（随机打乱）</option>
              <option value="original" ${sel === 'original' ? 'selected' : ''}>按题库原始顺序</option>
              <option value="similar" ${sel === 'similar' ? 'selected' : ''}>按选项相似度排序</option>
            </select>
          </label>
          <label>每轮题数（选择或输入）<div class="row" style="gap:6px">
            <select id="rsCountPreset" style="flex:1">
              <option value="all" ${presetSel === 'all' ? 'selected' : ''}>全部</option>
              <option value="10" ${presetSel === '10' ? 'selected' : ''}>10 题</option>
              <option value="20" ${presetSel === '20' ? 'selected' : ''}>20 题</option>
              <option value="50" ${presetSel === '50' ? 'selected' : ''}>50 题</option>
              <option value="custom" ${presetSel === 'custom' ? 'selected' : ''}>自定义…</option>
            </select>
            <input id="rsCount" type="number" min="1" step="1" placeholder="输入数量" value="${cnt > 0 ? cnt : ''}" style="flex:1">
          </div></label>
          <label>题型<select id="rsType">${typeOptions('', true)}</select></label>
          <label class="full">题干关键词（可输入查找题目）<input id="rsKw" type="search" placeholder="只练题干/解析/选项包含这些字的题"></label>
        </div>
        <div class="setup-foot">
          <span class="muted small">默认模式与题数可在首页修改</span>
          <span class="spacer"></span>
          <button class="btn primary big" id="rsStart">开始复习</button>
        </div>
      </div>
    </div>`;
  }

  function bindSetup() {
    $('#rsBack').onclick = () => { ui.reviewView = 'home'; renderReview(); };
    $('#rsStart').onclick = startSession;
    const subSel = $('#rsSubjectSelect');
    const subInput = $('#rsSubject');
    if (subSel && subInput) subSel.addEventListener('change', () => { if (subSel.value !== 'all') subInput.value = ''; });
    const preset = $('#rsCountPreset');
    const cInput = $('#rsCount');
    if (preset && cInput) {
      preset.addEventListener('change', () => {
        const v = preset.value;
        if (v === 'all') cInput.value = '';
        else if (v !== 'custom') cInput.value = v;
        else cInput.focus();
      });
      cInput.addEventListener('input', () => {
        const v = cInput.value.trim();
        preset.value = v === '' ? 'all' : (['10', '20', '50'].includes(v) ? v : 'custom');
      });
    }
  }

  function startSession() {
    const selVal = $('#rsSubjectSelect').value;
    let rawSub = trim($('#rsSubject').value);
    if (!rawSub && selVal && selVal !== 'all') rawSub = selVal;
    if (rawSub === '全部' || rawSub === '全部科目' || rawSub.toLowerCase() === 'all') rawSub = '';
    const subject = rawSub || 'all';
    const countRaw = $('#rsCount').value.trim();
    const count = countRaw === '' ? 0 : Math.max(0, parseInt(countRaw, 10) || 0);
    const cfg = {
      subject,
      mode: $('#rsMode').value,
      count,
      type: $('#rsType').value || '',
      kw: ($('#rsKw').value || '').trim(),
      wrongOnly: false,
    };
    state.settings.mode = cfg.mode;
    state.settings.count = cfg.count;
    save();
    buildSession(cfg);
  }

  function filterPool(cfg) {
    const kw = (cfg.kw || '').toLowerCase();
    const sub = String(cfg.subject || '').toLowerCase();
    return state.questions.filter((q) => q.status === 'ok'
      && (!sub || sub === 'all' || String(q.subject || '').toLowerCase().includes(sub))
      && (!cfg.type || q.type === cfg.type)
      && (!cfg.wrongOnly || state.wrong[q.id])
      && (!kw || (q.stem + ' ' + (q.analysis || '') + ' ' + (q.options || []).join(' ')).toLowerCase().includes(kw)));
  }

  function buildSession(cfg) {
    let pool = filterPool(cfg);
    if (!pool.length) { toast(cfg.wrongOnly ? '没有符合条件的错题' : '没有符合条件的可复习题目（待补全题不参与）'); return false; }
    pool = orderPool(pool, cfg.mode);
    if (cfg.count > 0) pool = pool.slice(0, cfg.count);
    state.session = {
      ids: pool.map((q) => q.id), idx: 0,
      subject: cfg.subject, mode: cfg.mode, count: cfg.count, type: cfg.type || '', kw: cfg.kw || '', wrongOnly: !!cfg.wrongOnly,
      answered: {}, pending: {}, drafts: {}, startedAt: Date.now(), done: false, roundLogged: false,
      fromView: cfg.wrongOnly ? 'wrong' : 'start',
    };
    saveNow();
    renderReview();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return true;
  }

  function currentQuestion() {
    const s = state.session;
    if (!s) return null;
    return state.questions.find((q) => q.id === s.ids[s.idx]) || null;
  }

  function sessionStats(s) {
    let correct = 0, wrong = 0, unassessed = 0, answered = 0;
    for (const id of s.ids) {
      const a = s.answered[id];
      if (!a) continue;
      answered++;
      if (a.correct === true) correct++;
      else if (a.correct === false) wrong++;
      else unassessed++;
    }
    return { correct, wrong, unassessed, answered, total: s.ids.length };
  }

  function renderReview() {
    const root = $('#reviewRoot');
    if (!root) return;
    if (state.session) {
      const s = state.session;
      if (!Array.isArray(s.ids)) s.ids = [];
      s.ids = s.ids.filter((id) => state.questions.some((q) => q.id === id && q.status === 'ok'));
      if (!s.ids.length) { state.session = null; saveNow(); renderReview(); return; }
      if (s.idx >= s.ids.length) s.idx = s.ids.length - 1;
      if (!s.answered) s.answered = {};
      if (!s.pending) s.pending = {};
      if (!s.drafts) s.drafts = {};
      root.innerHTML = s.done ? summaryHtml() : sessionHtml();
      bindSessionEvents();
    } else if (ui.reviewView === 'start') {
      root.innerHTML = setupHtml();
      bindSetup();
    } else if (ui.reviewView === 'wrong') {
      root.innerHTML = wrongViewHtml();
      bindWrongView();
    } else {
      root.innerHTML = reviewHomeHtml();
      bindReviewHome();
    }
  }

  function answerDisplayForResult(chosen, q) {
    return fmtLetters(chosen, q.options);
  }

  function questionViewHtml(q) {
    const s = state.session;
    const a = s.answered[q.id];
    const head = `<div class="qview-head">${q.chapter ? `<span class="tag chap">${esc(q.chapter)}</span>` : ''}${q.analysisAI ? '<span class="tag ai">AI 解析</span>' : ''}</div>`;
    const stem = `<div class="qview-stem">${esc(q.stem)}</div>`;
    if (q.type === 'single' || q.type === 'multi' || q.type === 'judge') {
      const pending = String((s.pending && s.pending[q.id]) || '');
      const ansLetters = String(q.answer || '').toUpperCase().split('');
      const opts = (q.options || []).map((text, i) => {
        const L = String.fromCharCode(65 + i);
        let cls = '';
        if (a) { if (ansLetters.includes(L)) cls += ' correct'; else if (String(a.chosen || '').includes(L)) cls += ' wrong'; }
        else if (pending.includes(L)) cls += ' selected';
        return `<button class="opt${cls}" data-opt="${L}" ${a ? 'disabled' : ''}><span class="ol">${L}</span><span class="ot">${esc(text)}</span></button>`;
      }).join('');
      let below;
      if (!a) {
        below = `<div class="actions-row"><button class="btn primary" id="btnSubmitChoice" ${pending ? '' : 'disabled'}>提交答案</button>${q.type === 'multi' ? '<span class="muted small">多选题：全对才算对</span>' : '<span class="muted small">选择后提交，立即判分</span>'}</div>`;
      } else {
        below = `<div class="answer-box ${a.correct ? 'good' : 'bad'}">
            <div class="verdict ${a.correct ? 'good' : 'bad'}">${a.correct ? '回答正确' : '回答错误'}</div>
            <div><b>你的答案：</b>${esc(answerDisplayForResult(a.chosen, q))}</div>
            <div><b>正确答案：</b>${esc(fmtLetters(q.answer, q.options))}</div>
            ${q.analysis ? `<div class="qana"><b>解析：</b>${esc(q.analysis)}</div>` : ''}
          </div>
          <div class="actions-row"><button class="btn primary" id="btnNext">${s.idx + 1 >= s.ids.length ? '查看本轮结果' : '下一题 →'}</button></div>`;
      }
      return head + stem + `<div class="opt-list">${opts}</div>` + below;
    }
    // 填空 / 简答
    const value = a ? (a.text || '') : ((s.drafts && s.drafts[q.id]) || '');
    const ta = `<div class="text-answer"><textarea id="qvText" placeholder="在这里作答…">${esc(value)}</textarea></div>`;
    if (!a) {
      return head + stem + ta + `<div class="actions-row"><button class="btn primary" id="btnSubmitText">提交并查看参考答案</button><span class="muted small">提交后仍可修改并再次保存</span></div>`;
    }
    const hist = state.edits[q.id] || [];
    const histHtml = hist.length ? `<details class="hist"><summary>修改记录（${hist.length} 条）</summary><ol>${hist.map((h) => `<li><span class="ht">${fmtTime(h.at)}${h.sawAnswer ? ' · 已看参考答案后修改' : ' · 首次提交'}</span><br>${esc(h.text || '')}</li>`).join('')}</ol></details>` : '';
    const assess = a.correct === true ? '<span class="tag" style="background:var(--good-soft);color:#047857">已记录：答对</span>'
      : a.correct === false ? '<span class="tag bad">已记录：答错 · 已进错题本</span>'
      : '<button class="btn" data-assess="1">答对</button><button class="btn danger" data-assess="0">答错</button><span class="muted small">对照参考答案自行判断</span>';
    return head + stem + ta
      + `<div class="actions-row"><button class="btn small" id="btnSaveText">保存修改</button><span class="muted small">看到答案后仍可修改，修改会保留记录</span></div>`
      + `<div class="answer-box"><div class="ref-answer"><b>参考答案：</b><br>${esc(q.answer || '（暂无）')}</div>${q.analysis ? `<div class="qana"><b>解析：</b>${esc(q.analysis)}</div>` : ''}</div>`
      + `<div class="self-assess">${assess}</div>`
      + histHtml
      + `<div class="actions-row"><button class="btn primary" id="btnNext">${s.idx + 1 >= s.ids.length ? '查看本轮结果' : '下一题 →'}</button>${a.correct === undefined ? '<span class="muted small">未自评的题不会计入对错</span>' : ''}</div>`;
  }

  function cardGridHtml(s) {
    return s.ids.map((id, i) => {
      const a = s.answered[id];
      let cls = a ? (a.correct === true ? 'ok' : a.correct === false ? 'bad' : 'pending') : '';
      if (i === s.idx) cls += ' current';
      return `<button class="cg ${cls}" data-jump="${i}">${i + 1}</button>`;
    }).join('');
  }

  function cardGridItemHtml(s, i, q) {
    const a = s.answered[s.ids[i]];
    let cls = a ? (a.correct === true ? 'ok' : a.correct === false ? 'bad' : 'pending') : '';
    if (i === s.idx) cls += ' current';
    return `<button class="cg ${cls}" data-jump="${i}" title="${esc(String(q.stem).replace(/\s+/g, ' ').slice(0, 80))}">${i + 1}</button>`;
  }

  function openCardModal() {
    const s = state.session;
    if (!s) return;
    const items = s.ids.map((id, i) => {
      const q = state.questions.find((x) => x.id === id);
      return q ? cardGridItemHtml(s, i, q) : '';
    }).join('');
    showModal(`
      <div class="modal-head"><h3>答题卡 · 点击题号跳转</h3><button class="x" data-close>×</button></div>
      <p class="muted small">颜色：<span class="tag" style="background:var(--good-soft);color:#047857">答对</span> <span class="tag bad">答错</span> <span class="tag" style="background:var(--warn-soft);color:var(--warn)">已提交待自评</span> <span class="tag">未作答</span>；当前题有描边。悬停题号可看题干。</p>
      <input id="cardSearch" type="search" placeholder="输入题干关键词查找题目（留空显示全部）" style="margin:6px 0 10px">
      <div class="cardgrid" id="cardGrid">${items}</div>
      <div class="modal-actions"><button class="btn ghost" data-close>关闭</button></div>
    `);
    const grid = $('#cardGrid');
    const renderGrid = (kw) => {
      const arr = [];
      s.ids.forEach((id, i) => {
        const q = state.questions.find((x) => x.id === id);
        if (!q) return;
        if (kw && !String(q.stem).toLowerCase().includes(kw)) return;
        arr.push(cardGridItemHtml(s, i, q));
      });
      grid.innerHTML = arr.length ? arr.join('') : '<p class="muted">没有匹配的题目。</p>';
    };
    const search = $('#cardSearch');
    if (search) search.addEventListener('input', () => renderGrid(search.value.trim().toLowerCase()));
    grid.addEventListener('click', (e) => {
      const b = e.target.closest('.cg[data-jump]');
      if (!b) return;
      const i = Number(b.dataset.jump);
      if (!Number.isInteger(i) || i < 0 || i >= state.session.ids.length) return;
      state.session.idx = i;
      saveNow();
      closeModal();
      renderReview();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }

  function sessionHtml() {
    const s = state.session;
    const q = state.questions.find((x) => x.id === s.ids[s.idx]);
    if (!q) return setupHtml();
    const st = sessionStats(s);
    const pct = Math.round((s.idx / s.ids.length) * 100);
    const sub = s.subject === 'all' ? '全部科目' : s.subject;
    return `<div class="review-wrap">
      <div class="card session-top">
        <div class="session-meta">
          <button class="btn ghost small" id="btnExit">结束本轮</button>
          <span class="cur">第 ${s.idx + 1} / ${s.ids.length} 题</span>
          <span class="tag type-${esc(q.type)}">${TYPE_LABEL[q.type] || esc(q.type)}</span>
          <span class="tag chap">${esc(sub)}</span>
          <span class="muted small">${esc(MODE_LABEL[s.mode] || '')}${s.count ? ' · 上限 ' + s.count : ''}</span>
          <span class="spacer"></span>
          <span class="muted small">对 ${st.correct} · 错 ${st.wrong}${st.unassessed ? ' · 待自评 ' + st.unassessed : ''} · 已答 ${st.answered}/${s.ids.length}</span>
          <button class="card-square" id="btnCard" title="答题卡：点击打开并跳转题目">▦<span>答题卡</span></button>
        </div>
        <div class="progress"><div style="width:${pct}%"></div></div>
      </div>
      <article class="card" id="qview" data-qid="${esc(q.id)}">${questionViewHtml(q)}</article>
    </div>`;
  }

  function bindSessionEvents() {
    const s = state.session;
    if (!s) return;
    if (s.done) {
      const retry = $('#btnRetryWrong');
      if (retry) retry.onclick = () => {
        const wrongIds = s.ids.filter((id) => s.answered[id] && s.answered[id].correct === false);
        if (!wrongIds.length) return;
        const pool = shuffle(state.questions.filter((q) => wrongIds.includes(q.id) && q.status === 'ok'));
        if (!pool.length) { toast('本轮错题已不存在'); return; }
        state.session = {
          ids: pool.map((q) => q.id), idx: 0, subject: s.subject, mode: 'random', count: pool.length,
          type: '', kw: '', wrongOnly: true, answered: {}, pending: {}, drafts: {}, startedAt: Date.now(), done: false, roundLogged: false,
          fromView: 'wrong',
        };
        saveNow(); renderReview(); window.scrollTo({ top: 0 });
      };
      const again = $('#btnAgain');
      if (again) again.onclick = () => {
        const ok = buildSessionFrom(s);
        if (ok) toast('已开始新一轮');
      };
      const back = $('#btnBackSetup');
      if (back) back.onclick = () => {
        const fv = s.fromView || 'home';
        state.session = null;
        ui.reviewView = (fv === 'wrong' || fv === 'start') ? fv : 'home';
        saveNow(); renderReview();
      };
      return;
    }
    const exit = $('#btnExit');
    if (exit) exit.onclick = () => {
      if (!confirm('结束本轮？本轮进度将被放弃。')) return;
      const fv = s.fromView || 'home';
      state.session = null;
      ui.reviewView = (fv === 'wrong' || fv === 'start') ? fv : 'home';
      saveNow(); renderReview();
    };
    const cardBtn = $('#btnCard');
    if (cardBtn) cardBtn.onclick = openCardModal;
    const qview = $('#qview');
    if (qview) {
      qview.addEventListener('click', (e) => {
        const opt = e.target.closest('.opt[data-opt]');
        if (opt && !opt.disabled) { togglePending(opt.dataset.opt); return; }
        if (e.target.closest('#btnSubmitChoice')) { submitChoice(); return; }
        if (e.target.closest('#btnNext')) { nextQuestion(); return; }
        if (e.target.closest('#btnSubmitText')) { submitText(); return; }
        if (e.target.closest('#btnSaveText')) { saveTextEdit(); return; }
        const assess = e.target.closest('[data-assess]');
        if (assess) { assessText(assess.dataset.assess === '1'); return; }
      });
      const ta = $('#qvText');
      if (ta) ta.addEventListener('input', () => {
        if (!state.session) return;
        state.session.drafts = state.session.drafts || {};
        state.session.drafts[state.session.ids[state.session.idx]] = ta.value;
        save();
      });
    }
    $$('.cg[data-jump]').forEach((b) => b.addEventListener('click', () => {
      const i = Number(b.dataset.jump);
      if (Number.isInteger(i) && i >= 0 && i < state.session.ids.length) { state.session.idx = i; save(); renderReview(); window.scrollTo({ top: 0 }); }
    }));
  }

  function buildSessionFrom(s) {
    return buildSession({ subject: s.subject, mode: s.mode, count: s.count, type: s.type || '', kw: s.kw || '', wrongOnly: !!s.wrongOnly });
  }

  function summaryHtml() {
    const s = state.session;
    const st = sessionStats(s);
    const wrongIds = s.ids.filter((id) => s.answered[id] && s.answered[id].correct === false);
    const wrongQs = wrongIds.map((id) => state.questions.find((q) => q.id === id)).filter(Boolean);
    const judged = st.correct + st.wrong;
    const accuracy = judged ? Math.round((st.correct / judged) * 100) : 0;
    return `<div class="review-wrap"><div class="card">
      <div class="review-head"><h2>本轮结果</h2><span class="tag chap">${esc(s.subject === 'all' ? '全部科目' : s.subject)}</span><span class="tag">${esc(MODE_LABEL[s.mode] || '')}</span></div>
      <div class="summary-grid">
        <div class="stat"><div class="n">${s.ids.length}</div><div class="l">本轮题数</div></div>
        <div class="stat"><div class="n">${st.answered}</div><div class="l">已作答</div></div>
        <div class="stat"><div class="n" style="color:var(--good)">${st.correct}</div><div class="l">答对</div></div>
        <div class="stat"><div class="n" style="color:${st.wrong ? 'var(--danger)' : 'var(--brand)'}">${st.wrong}</div><div class="l">答错</div></div>
      </div>
      <p class="muted small">正确率（已判分题）${accuracy}%${st.unassessed ? ' · 待自评 ' + st.unassessed + ' 题' : ''}${st.total - st.answered ? ' · 未作答 ' + (st.total - st.answered) + ' 题' : ''}</p>
      ${wrongQs.length ? `<h4>本轮错题（${wrongQs.length}）</h4><ol class="summary-list">${wrongQs.map((q) => `<li>${esc(String(q.stem).slice(0, 100))}${String(q.stem).length > 100 ? '…' : ''}</li>`).join('')}</ol>` : '<p class="muted">本轮没有错题。</p>'}
      <div class="actions-row">
        ${wrongIds.length ? '<button class="btn primary" id="btnRetryWrong">只练本轮错题</button>' : ''}
        <button class="btn" id="btnAgain">按相同设置再来一轮</button>
        <button class="btn ghost" id="btnBackSetup">返回设置</button>
      </div>
    </div></div>`;
  }

  function togglePending(L) {
    const s = state.session; const q = currentQuestion();
    if (!s || !q) return;
    let p = String((s.pending && s.pending[q.id]) || '');
    if (q.type === 'multi') { p = p.includes(L) ? p.replace(L, '') : p + L; p = p.split('').sort().join(''); }
    else p = L;
    s.pending[q.id] = p;
    save();
    renderReview();
  }

  function markWrong(id) {
    const w = state.wrong[id] || { count: 0, streak: 0 };
    w.count = (w.count || 0) + 1;
    w.lastAt = Date.now();
    w.streak = 0;
    state.wrong[id] = w;
  }
  function onCorrectForWrong(id) {
    const w = state.wrong[id];
    if (!w) return;
    w.streak = (w.streak || 0) + 1;
    if (state.settings.autoRemove && w.streak >= (state.settings.autoRemoveN || 2)) {
      delete state.wrong[id];
      toast('连续答对，已自动移出错题本');
    }
  }

  function submitChoice() {
    const s = state.session; const q = currentQuestion();
    if (!s || !q) return;
    const chosen = String((s.pending && s.pending[q.id]) || '').split('').sort().join('');
    if (!chosen) { toast('请先选择答案'); return; }
    const answer = String(q.answer || '').toUpperCase().split('').sort().join('');
    const correct = chosen === answer;
    const a = { chosen, correct, at: Date.now() };
    s.answered[q.id] = a;
    state.stats.attempts = (state.stats.attempts || 0) + 1;
    if (correct) state.stats.correct = (state.stats.correct || 0) + 1;
    if (correct) onCorrectForWrong(q.id); else markWrong(q.id);
    saveNow();
    renderReview();
  }

  function submitText() {
    const s = state.session; const q = currentQuestion();
    if (!s || !q) return;
    const ta = $('#qvText');
    const text = ta ? ta.value.trim() : '';
    if (!text) { toast('请先作答'); return; }
    s.answered[q.id] = { text, at: Date.now() };
    s.drafts = s.drafts || {}; s.drafts[q.id] = text;
    pushEdit(q.id, text, false);
    saveNow();
    renderReview();
  }

  function saveTextEdit() {
    const s = state.session; const q = currentQuestion();
    if (!s || !q) return;
    const a = s.answered[q.id];
    if (!a) return;
    const ta = $('#qvText');
    const text = ta ? ta.value.trim() : '';
    if (!text) { toast('内容不能为空'); return; }
    if (text === (a.text || '')) { toast('内容没有变化'); return; }
    a.text = text;
    s.drafts = s.drafts || {}; s.drafts[q.id] = text;
    pushEdit(q.id, text, true);
    saveNow();
    renderReview();
    toast('已保存修改（第 ' + (state.edits[q.id] || []).length + ' 条记录）');
  }

  function pushEdit(id, text, sawAnswer) {
    if (!state.edits[id]) state.edits[id] = [];
    state.edits[id].push({ at: Date.now(), text, sawAnswer: !!sawAnswer });
    if (state.edits[id].length > 200) state.edits[id] = state.edits[id].slice(-200);
  }

  function assessText(ok) {
    const s = state.session; const q = currentQuestion();
    if (!s || !q) return;
    const a = s.answered[q.id];
    if (!a) return;
    if (a.correct !== undefined) { toast('本题已自评'); return; }
    a.correct = !!ok;
    state.stats.attempts = (state.stats.attempts || 0) + 1;
    if (ok) state.stats.correct = (state.stats.correct || 0) + 1;
    if (ok) onCorrectForWrong(q.id); else markWrong(q.id);
    saveNow();
    renderReview();
  }

  function nextQuestion() {
    const s = state.session;
    if (!s) return;
    if (s.idx + 1 >= s.ids.length) { finishSession(); return; }
    s.idx++;
    saveNow();
    renderReview();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function finishSession() {
    const s = state.session;
    if (!s) return;
    s.done = true;
    if (!s.roundLogged) {
      s.roundLogged = true;
      const st = sessionStats(s);
      state.stats.rounds = state.stats.rounds || [];
      state.stats.rounds.push({ at: Date.now(), subject: s.subject, mode: s.mode, total: s.ids.length, correct: st.correct, wrong: st.wrong, unassessed: st.unassessed });
      if (state.stats.rounds.length > 50) state.stats.rounds = state.stats.rounds.slice(-50);
    }
    saveNow();
    renderReview();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ============================================================
   * 启动
   * ============================================================ */
  function setTab(tab) {
    ui.tab = tab;
    $$('#tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    $('#panel-home').hidden = tab !== 'home';
    $('#panel-library').hidden = tab !== 'library';
    $('#panel-review').hidden = tab !== 'review';
    if (tab === 'home') renderHome();
    else if (tab === 'library') renderLibrary();
    else renderReview();
  }
  function renderAll() {
    if (ui.tab === 'home') renderHome();
    else if (ui.tab === 'library') renderLibrary();
    else renderReview();
  }

  function bindGlobal() {
    $$('#tabs .tab').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
    $('#bankFile').addEventListener('change', async (e) => {
      // 注意：先把 FileList 拷成普通数组，再清空 input；否则清空 value 会使 FileList 变空，导致“请选择文件”的误报
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (files.length) await handleFiles(files);
    });
    $('#backupFile').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) onBackupFile(f);
    });
    $('#modalRoot').addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) { closeModal(); return; }
      if (e.target.classList.contains('modal-backdrop') && !(e.target.querySelector('.modal[data-sticky]'))) closeModal();
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveNow(); });
    window.addEventListener('pagehide', () => { saveNow(); });
    // 键盘：选项数字/字母、回车
    document.addEventListener('keydown', (e) => {
      if (!state || ui.tab !== 'review' || !state.session || state.session.done) return;
      const mr = $('#modalRoot');
      if (mr && mr.innerHTML.trim()) return;
      const tag = (e.target && e.target.tagName) || '';
      if (/INPUT|TEXTAREA|SELECT/.test(tag)) return;
      const q = currentQuestion();
      if (!q) return;
      if (q.type === 'single' || q.type === 'multi' || q.type === 'judge') {
        if (!state.session.answered[q.id]) {
          let L = null;
          if (/^[1-6]$/.test(e.key)) L = String.fromCharCode(64 + Number(e.key));
          else if (/^[a-fA-F]$/.test(e.key)) L = e.key.toUpperCase();
          if (L && (q.options || [])[L.charCodeAt(0) - 65] !== undefined) { e.preventDefault(); togglePending(L); return; }
          if (e.key === 'Enter' && String((state.session.pending && state.session.pending[q.id]) || '')) { e.preventDefault(); submitChoice(); }
        } else if (e.key === 'Enter' && tag !== 'BUTTON') { e.preventDefault(); nextQuestion(); }
      } else if (state.session.answered[q.id] && e.key === 'Enter' && tag !== 'BUTTON') {
        e.preventDefault(); nextQuestion();
      }
    });
  }

  async function boot() {
    // 初始空态，防止 async 期间误用
    state = hydrate(freshState());
    await openDB();
    const stored = await loadStored();
    let seed = null;
    try {
      const t = $('#seedData') ? $('#seedData').textContent.trim() : '';
      if (t) seed = JSON.parse(t);
    } catch (e) { seed = null; }
    let applied = false;
    if (stored) { state = hydrate(stored); applied = true; }
    if (seed && Array.isArray(seed.questions)) {
      const seedTime = Number(seed.savedAt) || 0;
      if (!applied) { state = hydrate(seed); applied = true; }
      else if (seedTime > 0 && seedTime > (Number(stored.savedAt) || 0)) {
        if (confirm('这个 HTML 内嵌的数据快照比本地数据更新，是否用快照覆盖当前本地数据？')) state = hydrate(seed);
      }
    }
    if (!applied) state = hydrate(freshState());
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* 忽略 */ }
    bindGlobal();
    setTab('home');
    save();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
