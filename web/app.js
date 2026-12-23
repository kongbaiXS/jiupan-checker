// 页面只显示服务端给的结论，不自己推断。所有文件名都用 textContent 写入。
const token = location.hash.slice(1);
const $ = (id) => document.getElementById(id);
const main = $('main');
const dialog = $('dialog');

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(9).filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}
const num = (n) => Number(n).toLocaleString('en-US');
function size(n) {
  const u = ['字节', 'KB', 'MB', 'GB', 'TB']; let i = 0; let v = Number(n);
  while (v >= 1024 && i < 4) { v /= 1024; i++; }
  return i === 0 ? `${v} 字节` : `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}
const when = (ms) => { const d = new Date(ms); const y = d.getFullYear(); return `${y === new Date().getFullYear() ? '' : `${y}年`}${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

async function api(path, body) {
  let res;
  try { res = await fetch(path, {
    method: body ? 'POST' : 'GET', headers: { 'X-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(path.startsWith('/api/state') ? 5000 : 60_000),
  }); } catch { throw new Error('程序没有回应。它可能已经关掉了，请重新打开“旧盘核对器”。'); }
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error.text), { code: data.error.code });
  return data;
}

// ---------- 和程序的连接 ----------

const KNOWN = new Set(['KEEP', 'UNSURE', 'EXCEPT', 'CLEAR', 'EMPTY']);
let state = null; // 最近一次 /api/state
let lastOk = 0;
let trusted = false; // 刚切回页面、断线时为 false：这时不显示任何绿色
let shown = ''; // 当前视图的标识，变了才整页重画
let picking = false; // 用户点了「核对别的位置」

const live = () => trusted && Date.now() - lastOk <= 10_000;
const green = () => live() && state?.run?.fresh === true && KNOWN.has(state.run.verdict);

async function poll() {
  try {
    const s = await api('/api/state');
    state = s; lastOk = Date.now(); trusted = true;
  } catch { /* 由 10 秒规则处理 */ }
  draw();
}
document.addEventListener('visibilitychange', () => { trusted = false; draw(); if (!document.hidden) { poll(); onBack?.(); } });
setInterval(() => { if (!document.hidden) poll(); }, 2000);
setInterval(draw, 1000);

function draw() {
  $('offline').hidden = !(lastOk > 0 && Date.now() - lastOk > 10_000);
  if (!state) return;
  const { run, copy } = state;
  const running = run?.status === 'running';
  if (running) picking = false;
  const copying = copy?.status === 'running';
  const view = running ? 'run' : copying ? 'copy' : picking || !run ? 'pick' : 'result';
  const key = view === 'pick' ? 'pick' : `${view}:${run.id}:${run.status}:${copy?.id ?? 0}:${copy?.status ?? ''}`;
  if (key !== shown) { shown = key; ({ pick: drawPick, run: drawRun, result: drawResult, copy: drawCopy })[view](); drawNav(view); }
  update?.();
}
let update = null;
let onBack = null; // 切回页面时要做的事
const show = (...kids) => { update = null; onBack = null; main.replaceChildren(...kids.flat(9).filter(Boolean)); };
const go = (toPick) => { picking = toPick; shown = ''; draw(); };

function drawNav(view) {
  $('nav').replaceChildren(...[
    view === 'result' && h('button', { onclick: () => { prefill = null; go(true); } }, '核对别的位置'),
    view === 'pick' && state.run && h('button', { onclick: () => go(false) }, '回到上次结果'),
  ].filter(Boolean));
}

// ---------- 1. 选位置 ----------

let prefill = null;
const form = { mode: 'clean', cand: '', refs: [''] };

function drawPick() {
  if (prefill) { Object.assign(form, { mode: prefill.mode, cand: prefill.cand, refs: [...prefill.refs, ''] }); prefill = null; }
  let plan = null;
  let ticket = 0;
  let timer = 0;
  const notes = { cand: h('div'), refs: h('div'), all: h('div') };
  const start = h('button', { class: 'main', disabled: true, onclick: begin }, '开始核对');
  const refBox = h('div');
  const history = h('div');

  const modes = [['clean', '清理旧盘', '这里的文件在别处都有副本吗？'], ['backup', '检查备份', '哪些文件还没备份？']].map(([k, t, d]) => {
    const b = h('button', { class: 'mode', 'aria-pressed': String(form.mode === k), onclick: () => {
      form.mode = k; modes.forEach((m) => m.setAttribute('aria-pressed', String(m === b))); check();
    } }, h('b', {}, t), h('span', {}, d));
    return b;
  });

  function picker(value, set, extra) {
    const input = h('input', { type: 'text', placeholder: '粘贴路径，或点“浏览”', spellcheck: 'false', autocomplete: 'off', oninput: () => { set(input.value); later(); } });
    input.value = value;
    return h('div', { class: 'pick' }, input, h('button', { onclick: async () => {
      const p = await browse(input.value);
      if (p) { input.value = p; set(p); check(); }
    } }, '浏览'), extra ?? h('span'));
  }

  function drawRefs() {
    refBox.replaceChildren(
      ...form.refs.map((r, i) => picker(r, (v) => { form.refs[i] = v; }, form.refs.length > 1 && h('button', { onclick: () => { form.refs.splice(i, 1); drawRefs(); check(); } }, '去掉'))),
      h('p', {}, h('button', { class: 'link', onclick: () => { form.refs.push(''); drawRefs(); } }, '再加一个参照位置')));
  }

  // 一改内容，旧计划马上作废，包括还没返回的
  const later = () => { ticket++; plan = null; start.disabled = true; clearTimeout(timer); timer = setTimeout(check, 500); };
  const note = (kind, x) => noteBox(kind, x, () => { check(); drawHistory().catch(() => {}); });

  async function check() {
    clearTimeout(timer);
    const mine = ++ticket;
    plan = null; start.disabled = true;
    const refs = form.refs.filter((r) => r.trim());
    if (!form.cand.trim() || !refs.length) { Object.values(notes).forEach((n) => n.replaceChildren()); return; }
    const slow = setTimeout(() => { if (mine === ticket) notes.all.replaceChildren(h('div', { class: 'note' }, '正在检查这些位置。有盘反应很慢时，可能要等半分钟。')); }, 2000);
    try {
      const p = await api('/api/plan', { mode: form.mode, cand: form.cand, refs });
      if (mine !== ticket) return;
      plan = p;
      notes.all.replaceChildren(...p.problems.map((x) => note('bad', x)), ...p.notices.map((x) => note(['SAME_DISK', 'ONEDRIVE', 'PROMISED_INSIDE_REF'].includes(x.code) ? 'warn' : '', x)));
      if (!p.ok) notes.all.append(retry());
      start.disabled = !p.ok;
    } catch (e) { if (mine === ticket) notes.all.replaceChildren(h('div', { class: 'note bad' }, e.message), retry()); } finally { clearTimeout(slow); }
  }
  const retry = () => h('p', {}, h('button', { onclick: check }, '再检查一次'));
  async function begin() {
    if (!plan?.ok) return;
    start.disabled = true;
    try { await api('/api/run', { planId: plan.planId }); picking = false; await poll(); } catch (e) { await check(); notes.all.prepend(h('div', { class: 'note bad' }, e.message)); }
  }

  async function drawHistory() {
    const { runs } = await api('/api/runs');
    if (!runs.length) return;
    history.replaceChildren(h('h2', {}, '最近的核对'), h('div', { class: 'card scroll' }, h('table', {},
      h('tr', {}, ['时间', '检查的位置', '参照', '当时的结果', ''].map((t) => h('th', {}, t))),
      runs.map((r) => h('tr', {},
        h('td', { class: 'num' }, when(r.at)), h('td', { class: 'path' }, r.cand), h('td', { class: 'path' }, r.refs.map((x) => h('div', {}, x))),
        h('td', {}, r.title, r.revoked && h('div', { class: 'soft small' }, '已撤销')),
        h('td', {}, h('button', { onclick: () => { prefill = r; shown = ''; draw(); scrollTo(0, 0); } }, '再查一次')))))));
  }

  show(
    state.lostAt && lostNote(), h('h1', {}, '要核对什么？'), h('div', { class: 'modes' }, modes),
    h('div', { class: 'field' }, h('label', {}, '要检查的位置'), h('span', { class: 'soft' }, '一个文件夹，或整个盘。'),
      picker(form.cand, (v) => { form.cand = v; }), notes.cand),
    h('div', { class: 'field' }, h('label', {}, '参照位置'), h('span', { class: 'soft' }, '去这些地方找副本。只选你会长期保留的位置。'), refBox, notes.refs),
    notes.all, h('div', { class: 'actions' }, start), history);
  drawRefs(); check(); drawHistory().catch(() => {});
  onBack = () => { if (!dialog.open && (!plan?.ok || plan.notices.some((x) => x.runId))) check(); }; // 用户可能刚去插好了盘，或者改了文件夹的名字
}

/** 一条提示。以前核对过的位置带一个按钮，点完重新检查 */
function noteBox(kind, x, after) {
  const act = (label, path, body) => {
    const b = h('button', { onclick: async () => {
      b.disabled = true;
      try { await api(path, body); after(); } catch (e) { b.disabled = false; box.append(h('div', { class: 'note bad' }, e.message)); }
    } }, label);
    return b;
  };
  const box = h('div', { class: `note ${kind}` }, x.path && !x.text.includes(x.path) && h('span', { class: 'path' }, x.path), x.text, x.runId && h('div', { class: 'row actions' },
    act(x.code === 'DEST_PROMISED' ? '我选的位置不会清空，继续' : '不会整个清空它，继续', '/api/runs/revoke', { runId: x.runId })));
  return box;
}

/** 数据文件坏过一次：以前「打算清理」的记录没了，要提醒用户 */
function lostNote() {
  const box = h('div', { class: 'note warn lost' }, `${when(state.lostAt)} 发现以前的核对记录损坏，或来自别的版本，已经重新建了一份。以前按“清理旧盘”核对过的位置，现在不会再拦。选参照时请自己确认，它不是你准备清空的。`,
    h('p', {}, h('button', { onclick: async () => { try { await api('/api/lost/seen', {}); box.remove(); } catch { /* 顶上会提示程序没有回应 */ } } }, '知道了')));
  return box;
}

/** 在页面里浏览文件夹。返回选中的路径，取消则返回 null */
function browse(from) {
  return new Promise((resolve) => {
    let here = null;
    const title = h('div', { class: 'path' });
    const list = h('div', { class: 'list' });
    const msg = h('div');
    const up = h('button', {}, '上一级');
    const ok = h('button', { class: 'main' }, '选这个文件夹');
    const done = (v) => { dialog.close(); resolve(v); };
    async function drives() {
      here = null; title.textContent = '这台电脑'; up.disabled = true; ok.disabled = true;
      const r = await api('/api/drives');
      list.replaceChildren(...r.drives.map((d) => h('button', { disabled: !d.usable, title: d.why, onclick: () => open(`${d.letter}:\\`) },
        h('span', {}, `${d.letter}: ${d.label || '本地磁盘'}`), h('span', { class: 'soft' }, d.usable ? `${size(d.free)} 可用，共 ${size(d.size)}` : '不能选'))));
    }
    async function open(p) {
      msg.replaceChildren();
      try {
        const r = await api(`/api/browse?path=${encodeURIComponent(p)}`);
        here = r.path; title.textContent = r.path; up.disabled = false; ok.disabled = false;
        up.onclick = () => (r.parent ? open(r.parent) : drives());
        list.replaceChildren(...r.dirs.map((n) => h('button', { onclick: () => open(`${r.path.replace(/\\$/, '')}\\${n}`) }, n)),
          ...(r.dirs.length ? [] : [h('p', { class: 'soft pad' }, '里面没有别的文件夹。')]),
          ...(r.truncated ? [h('p', { class: 'soft pad' }, '文件夹太多，只列出前 2,000 个。可以直接粘贴路径。')] : []));
        list.scrollTop = 0;
      } catch (e) {
        msg.replaceChildren(h('div', { class: 'note bad' }, e.message));
        up.disabled = false; up.onclick = () => drives().catch(() => {}); // 盘可能拔掉了，退回到选盘
        if (!here) await drives();
      }
    }
    ok.onclick = () => done(here);
    dialog.oncancel = () => resolve(null);
    dialog.replaceChildren(h('div', { class: 'row' }, up, title), list, msg, h('div', { class: 'row' }, ok, h('button', { onclick: () => done(null) }, '取消')));
    dialog.showModal();
    (from.trim() ? open(from) : drives()).catch((e) => msg.replaceChildren(h('div', { class: 'note bad' }, e.message)));
  });
}

// ---------- 2. 进行中 ----------

const STEPS = ['扫描文件', '读取内容', '逐对复核', '再看一遍', '汇总'];

function drawRun() {
  const { run } = state;
  const steps = STEPS.map((t) => h('li', {}, t));
  const bar = h('progress', { max: 1 });
  const line = h('p', { class: 'num' });
  const found = h('p', { class: 'num' });
  const cur = h('p', { class: 'path soft' });
  const warn = h('div');
  const stop = h('button', { onclick: () => { stop.disabled = true; api('/api/run/stop', {}).catch(() => { stop.disabled = false; }); } }, '停止');
  show(h('h1', {}, '正在核对'), h('p', {}, h('span', { class: 'path' }, run.cand.path)), h('ol', { class: 'steps' }, steps),
    bar, line, found, cur, warn, h('div', { class: 'row actions' }, stop, h('span', { class: 'soft small' }, '停止后已读的内容会保留，重新开始前请别改动这些文件。标着“需要重读”的盘，拔掉或关程序后要从头读。')));
  update = () => {
    const r = state.run;
    const p = r?.progress;
    if (!p) return;
    steps.forEach((s, i) => { s.className = i + 1 < r.step.index ? 'done' : i + 1 === r.step.index ? 'on' : ''; });
    if (r.phase === 'scan') { bar.removeAttribute('value'); line.textContent = `已找到 ${num(p.candFiles)} 个文件，参照里 ${num(p.refFiles)} 个`; }
    else if (r.phase === 'read') {
      bar.value = p.bytesTotal ? p.bytesDone / p.bytesTotal : 1;
      const speed = p.readSec > 0 ? p.bytesRead / p.readSec : 0; // 沿用的不算，不然剩余时间会说少
      const left = p.readSec > 30 && speed > 0 ? (p.bytesTotal - p.bytesDone) / speed : null;
      line.textContent = `已读 ${size(p.bytesDone)} / ${size(p.bytesTotal)}，${num(p.filesDone)} / ${num(p.filesTotal)} 个文件，每秒 ${size(Math.round(speed))}`
        + (left === null ? '' : `，还要${left < 60 ? '不到 1 分钟' : left < 3600 ? `约 ${Math.ceil(left / 60)} 分钟` : `约 ${(left / 3600).toFixed(1)} 小时`}`);
    } else if (r.phase === 'conclude') { bar.removeAttribute('value'); line.textContent = '正在汇总和对账'; }
    else { bar.value = p.filesTotal ? Math.min(1, p.filesDone / p.filesTotal) : 1; line.textContent = `${num(p.filesDone)} / ${num(p.filesTotal)} 个文件`; }
    found.textContent = r.phase !== 'scan' && p.onlySoFar > 0 ? `目前有 ${num(p.onlySoFar)} 个文件，参照里没有找到能算作副本的。核对完会写明原因。` : '';
    cur.textContent = p.current;
    warn.replaceChildren(...[
      p.idleSec >= 60 && h('div', { class: 'note warn' }, `磁盘 ${num(p.idleSec)} 秒没有响应，可能在重试坏道。`),
      p.readErrors >= 10 && h('div', { class: 'note bad' }, `要检查的盘已有 ${num(p.readErrors)} 个文件读不出来，可能快坏了。建议先停下，把重要文件复制出来。`),
      p.refErrors >= 10 && h('div', { class: 'note bad' }, `参照盘已有 ${num(p.refErrors)} 个文件读不出来，可能快坏了。别把它当成唯一的备份。`),
    ].filter(Boolean));
  };
}

// ---------- 3. 结果 ----------

function drawResult() {
  const { run, copy } = state;
  const banner = h('section', { class: 'verdict' });
  const again = (extra = []) => { prefill = { mode: run.mode, cand: run.cand.path, refs: [...run.refs.map((r) => r.path), ...extra] }; go(true); };
  const actions = h('div', { class: 'row actions' });
  const body = h('div');
  show(banner, copy && copyResult(copy, again), actions, body);

  const concluded = run.status === 'concluded';
  const rows = new Set(); // 树里每一行的重画函数
  let painted = '';
  update = () => {
    const r = state.run;
    const ok = r.tone !== 'green' || green();
    const known = !concluded || KNOWN.has(r.verdict);
    const look = JSON.stringify([ok, known, live(), r.tone, r.title, r.detail, r.lines]);
    if (look === painted) return; // 没变就不重画，免得打断用户选字
    painted = look;
    banner.className = `verdict ${ok && live() && known ? r.tone : 'gray'}`;
    banner.replaceChildren(
      h('h1', {}, !known ? '不能确定' : ok ? r.title : '结论暂时无效'),
      h('p', {}, !known ? '请重新核对一次。' : ok ? r.detail : '正在等程序确认，请稍等。'),
      ok && known && r.lines.length ? h('ul', {}, r.lines.map((l) => h('li', {}, l))) : '',
      h('div', { class: 'where soft small' }, h('div', {}, '检查的位置：', h('span', { class: 'path' }, r.cand.path)), h('div', {}, '参照：', h('span', { class: 'path' }, r.refs.map((x) => x.path).join('、')))));
    for (const f of rows) f();
  };
  update();

  const c = run.counts;
  const doubt = concluded ? c.total - c.verified - c.only - c.notes : 0;
  const worth = concluded ? c.only - c.leftovers : 0; // 没复制完的那些，再复制一遍也没有用
  actions.replaceChildren(...[
    concluded && worth + doubt > 0 && h('button', { class: worth > 0 ? 'main' : '', onclick: () => copyDialog(worth === 0) },
      worth === 0 ? '试着复制没能确认的文件' : run.mode === 'clean' ? '把只在这里的文件复制出来' : '复制没备份的文件'),
    concluded && c.only > 0 && h('button', { onclick: () => download('only') }, '导出清单'),
    doubt + (c?.dirProblems ?? 0) > 0 && h('button', { onclick: () => download('unsure') }, '导出没能确认的'),
    h('button', { class: run.status !== 'concluded' ? 'main' : '', onclick: () => again() }, '重新核对'),
  ].filter(Boolean));
  if (concluded) drawDetails(run, body, rows, again).catch((e) => body.replaceChildren(h('div', { class: 'note bad' }, e.message)));
}

async function download(group) {
  const res = await fetch(`/api/export?group=${group}`, { headers: { 'X-Token': token } }).catch(() => null);
  if (!res?.ok) { alert('没能导出。程序可能已经关掉了，请重新打开“旧盘核对器”。'); return; }
  const a = h('a', { href: URL.createObjectURL(await res.blob()), download: group === 'only' ? '只在这里的文件.csv' : '没能确认的文件.csv' });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

async function drawDetails(run, body, rows, again) {
  const [root, sum] = await Promise.all([api('/api/tree'), api('/api/summary')]);
  const side = h('div', { class: 'card side' });
  const tree = h('div', { class: 'card tree' });
  let selected = null;

  function tag(r) {
    const el = h('span', { class: 'tag' });
    const paint = () => {
      const known = KNOWN.has(r.verdict);
      const ok = r.tone !== 'green' || green();
      el.className = `tag ${known && ok && live() ? r.tone : ''}`;
      el.textContent = !known ? '不能确定' : ok ? r.label : '当时都有副本';
    };
    paint(); rows.add(paint);
    return el;
  }

  function node(r, open) {
    const kids = h('div', { class: 'kids', hidden: true });
    let loaded = null;
    const arrow = h('button', { class: 'open', 'aria-label': '展开', onclick: toggle }, '▸');
    const line = h('div', { class: 'node' }, arrow, h('button', { class: 'name', onclick: () => select(r, line) }, r.name), tag(r));
    async function toggle() {
      kids.hidden = !kids.hidden;
      arrow.textContent = kids.hidden ? '▸' : '▾';
      if (kids.hidden || loaded) return;
      try { loaded = open ?? await api(`/api/tree?dir=${r.id}`); } catch (e) { kids.replaceChildren(h('div', { class: 'note bad' }, e.message)); return; }
      fill(kids, loaded);
      if (!loaded.children.length) arrow.textContent = '';
    }
    if (open) toggle();
    return { el: h('div', {}, line, kids), line };
  }

  function fill(box, { children, hidden }) {
    const clear = children.filter((k) => k.verdict === 'CLEAR');
    const fold = clear.length > 5;
    box.replaceChildren(...children.filter((k) => !fold || k.verdict !== 'CLEAR').map((k) => node(k).el));
    if (fold) {
      const more = h('button', { class: 'link more', onclick: () => more.replaceWith(...clear.map((k) => node(k).el)) }, `另有 ${num(clear.length)} 个文件夹都有副本`);
      box.append(more);
    }
    if (hidden > 0) box.append(h('p', { class: 'soft small pad' }, `还有 ${num(hidden)} 个文件夹没有列出。有问题的都排在前面，数量已经算进上一级。`));
  }

  function select(r, line) {
    selected?.classList.remove('sel'); selected = line; line.classList.add('sel');
    const groups = [['only', run.mode === 'clean' ? '只在这里' : '没备份', r.only], ['unsure', '没能确认', r.unsure], ['notes', '附注项', r.notes], ['copied', '有副本', r.copied]];
    side.replaceChildren(...[h('p', { class: 'path' }, r.path), h('p', { class: 'soft num' }, `共 ${num(r.total)} ${r.notes ? '项' : '个文件'}${r.bytesOnly ? `，只在这里的共 ${size(r.bytesOnly)}` : ''}`),
      r.problem && h('div', { class: 'note warn' }, r.problem.text, ' ', r.problem.fix),
      ...groups.filter(([, , n]) => n > 0).map(([g, t, n], i) => {
        const list = h('ul', { class: 'files' });
        let after = 0; let started = false;
        const more = h('button', { onclick: load }, '再显示一些');
        const err = h('div');
        async function load() {
          more.disabled = true; err.replaceChildren();
          let f;
          try { f = await api(`/api/files?dir=${r.id}&group=${g}&after=${after}`); } catch (e) { err.replaceChildren(h('div', { class: 'note bad' }, e.message)); more.disabled = false; return; }
          list.append(...f.files.map((x) => h('li', {}, h('div', { class: 'path' }, x.path),
            h('div', { class: 'soft small num' }, x.mtime === null ? x.sizeText : `${x.sizeText}，${when(x.mtime)}`, g === 'copied' ? '' : `，${x.stateText}。${x.reasonText}`),
            x.witness && h('div', { class: 'soft small' }, '副本：', h('span', { class: 'path' }, x.witness)))));
          after = f.next; more.hidden = f.next === null; more.disabled = false;
          if (!list.children.length) list.append(h('li', { class: 'soft' }, '是整个文件夹没能进入，见下方“没能确认的原因”。'));
        }
        const d = h('details', { ontoggle: () => { if (d.open && !started) { started = true; load(); } } }, h('summary', {}, `${t}（${num(n)}）`), list, err, more);
        if (i === 0 && g !== 'copied') d.open = true;
        return d;
      })].filter(Boolean));
  }

  const top = node(root.dir, root);
  tree.append(top.el);
  const missing = sum.exts.filter((e) => e.missing);
  body.replaceChildren(...[
    ...sum.skipped.map((x) => noteBox('warn', x, again)),
    sum.moved.length > 0 && movedBox(sum, again),
    run.mode === 'backup' && missing.length > 0 && h('section', {}, h('h2', {}, '一个都没备份的文件类型'), h('p', {}, missing.slice(0, 30).map((e) => `${e.ext ? `.${e.ext}` : '(无后缀)'} ${num(e.only)} 个`).join('，'))),
    run.mode === 'backup' && sum.cloud.count > 0 && h('div', { class: 'note warn' }, `有 ${num(sum.cloud.count)} 个文件仅在云端，这台电脑上没有内容，共 ${size(sum.cloud.bytes)}。`),
    h('div', { class: 'split' }, tree, side),
    (sum.groups.length > 0 || sum.dirProblems.length > 0) && h('section', {}, h('h2', {}, '没能确认的原因'), h('div', { class: 'card side' },
      sum.groups.map((g) => h('div', { class: 'why' }, h('b', {}, `${g.title}（${num(g.count)} 个${g.bytes > 0 ? `，${size(g.bytes)}` : ''}）`), h('p', {}, g.why), h('p', {}, '怎么办：', g.fix))),
      sum.dirProblems.map((d) => h('div', { class: 'why' }, h('div', { class: 'path' }, d.path), h('p', {}, d.text), h('p', {}, '怎么办：', d.fix))))),
    sum.passed.length > 0 && h('details', {}, h('summary', {}, `参照里跳过的位置（${num(sum.passed.length)}）`), h('p', {}, '系统会自动清掉这些地方，所以里面的文件不算副本。'), h('ul', { class: 'files' }, sum.passed.map((p) => h('li', { class: 'path' }, p)))),
    sum.refGaps.count > 0 && h('details', {}, h('summary', {}, `参照里没读到的地方（${num(sum.refGaps.count)}）`), h('ul', { class: 'files' }, sum.refGaps.samples.map((p) => h('li', { class: 'path' }, p)))),
  ].filter(Boolean));
  select(root.dir, top.line);
}

/** 参照里有以前核对过、打算清掉的东西。用户勾哪几处，就只放行哪几处 */
function movedBox(sum, again) {
  const picked = new Set();
  const err = h('div');
  const send = (path, body) => async (e) => {
    e.target.disabled = true;
    try { await api(path, body()); again(); } catch (x) { e.target.disabled = false; err.replaceChildren(h('div', { class: 'note bad' }, x.message)); }
  };
  const go = h('button', { disabled: true, onclick: send('/api/moved/keep', () => ({ keys: [...picked] })) }, '勾选的都会留在这里，重新核对');
  return h('div', { class: 'note warn' },
    h('p', {}, '参照里的这些文件，以前核对时说过可以清空，所以这次没有算作副本。会一直留在这里的，请勾选后重新核对。没勾选的仍然不算，勾选后又挪走的会再问。'),
    h('ul', { class: 'keep' }, sum.moved.map((m) => h('li', {}, h('label', {},
      h('input', { type: 'checkbox', onchange: (e) => { if (e.target.checked) picked.add(m.key); else picked.delete(m.key); go.disabled = !picked.size; } }),
      h('span', {}, h('span', { class: 'path' }, m.path), m.text))))),
    h('p', { class: 'row actions' }, go), err);
}

// ---------- 4. 复制 ----------

function copyDialog(unsureFirst) {
  let plan = null;
  let ticket = 0;
  const input = h('input', { type: 'text', placeholder: '粘贴路径，或点“浏览”', spellcheck: 'false', oninput: () => { ticket++; plan = null; start.disabled = true; clearTimeout(input.t); input.t = setTimeout(check, 500); } });
  const unsure = h('input', { type: 'checkbox', onchange: check });
  unsure.checked = unsureFirst;
  const info = h('div');
  const start = h('button', { class: 'main', disabled: true, onclick: async () => {
    start.disabled = true;
    try { await api('/api/copy/start', { copyId: plan.copyId }); dialog.close(); await poll(); } catch (e) { await check(); info.prepend(h('div', { class: 'note bad' }, e.message)); }
  } }, '开始复制');
  async function check() {
    const mine = ++ticket;
    start.disabled = true; plan = null;
    if (!input.value.trim()) { info.replaceChildren(); return; }
    try {
      const p = await api('/api/copy/plan', { dest: input.value, includeUnsure: unsure.checked });
      if (mine !== ticket) return;
      plan = p; start.disabled = !p.ok;
      info.replaceChildren(...p.problems.map((x) => noteBox('bad', x, check)), ...p.notices.map((x) => h('div', { class: 'note warn' }, x.text)),
        ...(p.tooBig.length ? [h('ul', { class: 'files' }, p.tooBig.map((f) => h('li', { class: 'path' }, f)))] : []),
        ...(p.ok ? [h('div', { class: 'note' }, `${num(p.count)} 个文件${p.junk ? `（含 ${num(p.junk)} 个系统自动生成的小文件）` : ''}，共 ${size(p.bytes)}。目标盘还有 ${size(p.free)}。会新建这个文件夹：`, h('span', { class: 'path' }, p.folder))] : []));
    } catch (e) { if (mine === ticket) info.replaceChildren(h('div', { class: 'note bad' }, e.message)); }
  }
  const paint = () => {
    dialog.replaceChildren(h('h1', {}, '复制到哪里？'), h('p', { class: 'soft' }, '会新建一个文件夹，保留原来的目录结构，复制后逐个核对内容。原文件不动。'),
      h('div', { class: 'pick' }, input, h('button', { onclick: async () => { dialog.close(); const p = await browse(input.value); if (p) input.value = p; paint(); check(); } }, '浏览'), h('span')),
      h('p', { class: 'gap' }, h('label', {}, unsure, ' 也试着复制没能确认的文件（不含仅在云端的）')), info,
      h('div', { class: 'row actions' }, start, h('button', { onclick: () => dialog.close() }, '取消')));
    dialog.oncancel = null;
    dialog.showModal();
  };
  paint();
}

function drawCopy() {
  const bar = h('progress', { max: 1 });
  const title = h('h1');
  const line = h('p', { class: 'num' });
  const stop = h('button', { onclick: () => { stop.disabled = true; api('/api/copy/stop', {}).catch(() => { stop.disabled = false; }); } }, '停止');
  show(title, h('p', { class: 'path' }, state.copy.destPath ?? ''), bar, line, h('p', { class: 'soft small' }, '每个文件写完后都会重读一遍，核对内容。完成之前请不要拔盘或关窗口。'), h('div', { class: 'actions' }, stop));
  update = () => {
    const c = state.copy;
    if (!c) return;
    title.textContent = c.title;
    bar.value = c.bytesTotal ? Math.min(1, c.bytesDone / c.bytesTotal) : 0;
    line.textContent = `${size(c.bytesDone)} / ${size(c.bytesTotal)}${c.failed ? `，${num(c.failed)} 个没成功` : ''}`;
  };
}

function copyResult(c, again) {
  return h('section', { class: 'note result' }, h('b', {}, c.title), c.destPath && h('span', { class: 'path' }, c.destPath),
    c.done > 0 && h('p', {}, '上面的结论还是复制之前的。重新核对后才会更新。'),
    ['stopped', 'failed'].includes(c.status) && h('p', {}, '停下时正在复制的那个不算数。名字以“.未完成”结尾的文件可以删掉。'),
    c.failures.length > 0 && h('details', {}, h('summary', {}, `没成功的（${num(c.failed)}）`), h('ul', { class: 'files' }, c.failures.map((f) => h('li', {}, h('div', { class: 'path' }, f.path), h('div', { class: 'soft small' }, f.text))))),
    c.done > 0 && h('p', {}, h('button', { class: 'main', onclick: () => again(c.covered ? [] : [c.destPath]) }, c.covered ? '重新核对' : '加入参照，重新核对')));
}

if (!token) show(h('h1', {}, '请从“旧盘核对器”打开'), h('p', {}, '双击旧盘核对器，它会自动打开正确的页面。'));
else poll();
