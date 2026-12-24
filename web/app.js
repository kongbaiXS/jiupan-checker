// The page only shows the conclusions the server gives and never draws its own. Every file name is written with textContent.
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
const some = (n, one) => `${num(n)} ${one}${Number(n) === 1 ? '' : 's'}`;
function size(n) {
  const u = ['bytes', 'KB', 'MB', 'GB', 'TB']; let i = 0; let v = Number(n);
  while (v >= 1024 && i < 4) { v /= 1024; i++; }
  return i === 0 ? `${v} byte${v === 1 ? '' : 's'}` : `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}
const when = (ms) => { const d = new Date(ms); const y = d.getFullYear(); return `${'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')[d.getMonth()]} ${d.getDate()}, ${y === new Date().getFullYear() ? '' : `${y}, `}${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

async function api(path, body) {
  let res;
  try { res = await fetch(path, {
    method: body ? 'POST' : 'GET', headers: { 'X-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(path.startsWith('/api/state') ? 5000 : 60_000),
  }); } catch { throw new Error('The program isn’t responding. It may have been closed. Please open Old Drive Checker again.'); }
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error.text), { code: data.error.code });
  return data;
}

// ---------- Connection to the program ----------

const KNOWN = new Set(['KEEP', 'UNSURE', 'EXCEPT', 'CLEAR', 'EMPTY']);
let state = null; // The latest /api/state
let lastOk = 0;
let trusted = false; // false right after coming back to the page and when disconnected: nothing green is shown then
let shown = ''; // Identifies the current view; the whole page is redrawn only when it changes
let picking = false; // The user clicked “Check another place”

const live = () => trusted && Date.now() - lastOk <= 10_000;
const green = () => live() && state?.run?.fresh === true && KNOWN.has(state.run.verdict);

async function poll() {
  try {
    const s = await api('/api/state');
    state = s; lastOk = Date.now(); trusted = true;
  } catch { /* Handled by the 10-second rule */ }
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
let onBack = null; // What to do when coming back to the page
const show = (...kids) => { update = null; onBack = null; main.replaceChildren(...kids.flat(9).filter(Boolean)); };
const go = (toPick) => { picking = toPick; shown = ''; draw(); };

function drawNav(view) {
  $('nav').replaceChildren(...[
    view === 'result' && h('button', { onclick: () => { prefill = null; go(true); } }, 'Check another place'),
    view === 'pick' && state.run && h('button', { onclick: () => go(false) }, 'Back to the last result'),
  ].filter(Boolean));
}

// ---------- 1. Pick the places ----------

let prefill = null;
const form = { mode: 'clean', cand: '', refs: [''] };

function drawPick() {
  if (prefill) { Object.assign(form, { mode: prefill.mode, cand: prefill.cand, refs: [...prefill.refs, ''] }); prefill = null; }
  let plan = null;
  let ticket = 0;
  let timer = 0;
  const notes = { cand: h('div'), refs: h('div'), all: h('div') };
  const start = h('button', { class: 'main', disabled: true, onclick: begin }, 'Start checking');
  const refBox = h('div');
  const history = h('div');

  const modes = [['clean', 'Clear an old drive', 'Does everything here have a copy somewhere else?'], ['backup', 'Check a backup', 'Which files aren’t backed up yet?']].map(([k, t, d]) => {
    const b = h('button', { class: 'mode', 'aria-pressed': String(form.mode === k), onclick: () => {
      form.mode = k; modes.forEach((m) => m.setAttribute('aria-pressed', String(m === b))); check();
    } }, h('b', {}, t), h('span', {}, d));
    return b;
  });

  function picker(value, set, extra) {
    const input = h('input', { type: 'text', placeholder: 'Paste a path, or click “Browse”', spellcheck: 'false', autocomplete: 'off', oninput: () => { set(input.value); later(); } });
    input.value = value;
    return h('div', { class: 'pick' }, input, h('button', { onclick: async () => {
      const p = await browse(input.value);
      if (p) { input.value = p; set(p); check(); }
    } }, 'Browse'), extra ?? h('span'));
  }

  function drawRefs() {
    refBox.replaceChildren(
      ...form.refs.map((r, i) => picker(r, (v) => { form.refs[i] = v; }, form.refs.length > 1 && h('button', { onclick: () => { form.refs.splice(i, 1); drawRefs(); check(); } }, 'Remove'))),
      h('p', {}, h('button', { class: 'link', onclick: () => { form.refs.push(''); drawRefs(); } }, 'Add another reference')));
  }

  // Any change voids the old plan at once, including one that hasn't come back yet
  const later = () => { ticket++; plan = null; start.disabled = true; clearTimeout(timer); timer = setTimeout(check, 500); };
  const note = (kind, x) => noteBox(kind, x, () => { check(); drawHistory().catch(() => {}); });

  async function check() {
    clearTimeout(timer);
    const mine = ++ticket;
    plan = null; start.disabled = true;
    const refs = form.refs.filter((r) => r.trim());
    if (!form.cand.trim() || !refs.length) { Object.values(notes).forEach((n) => n.replaceChildren()); return; }
    const slow = setTimeout(() => { if (mine === ticket) notes.all.replaceChildren(h('div', { class: 'note' }, 'Checking these places. If a drive is slow to respond, this can take half a minute.')); }, 2000);
    try {
      const p = await api('/api/plan', { mode: form.mode, cand: form.cand, refs });
      if (mine !== ticket) return;
      plan = p;
      notes.all.replaceChildren(...p.problems.map((x) => note('bad', x)), ...p.notices.map((x) => note(['SAME_DISK', 'ONEDRIVE', 'PROMISED_INSIDE_REF'].includes(x.code) ? 'warn' : '', x)));
      if (!p.ok) notes.all.append(retry());
      start.disabled = !p.ok;
    } catch (e) { if (mine === ticket) notes.all.replaceChildren(h('div', { class: 'note bad' }, e.message), retry()); } finally { clearTimeout(slow); }
  }
  const retry = () => h('p', {}, h('button', { onclick: check }, 'Try again'));
  async function begin() {
    if (!plan?.ok) return;
    start.disabled = true;
    try { await api('/api/run', { planId: plan.planId }); picking = false; await poll(); } catch (e) { await check(); notes.all.prepend(h('div', { class: 'note bad' }, e.message)); }
  }

  async function drawHistory() {
    const { runs } = await api('/api/runs');
    if (!runs.length) return;
    history.replaceChildren(h('h2', {}, 'Recent checks'), h('div', { class: 'card scroll' }, h('table', {},
      h('tr', {}, ['Time', 'Place checked', 'Reference', 'Result at the time', ''].map((t) => h('th', {}, t))),
      runs.map((r) => h('tr', {},
        h('td', { class: 'num' }, when(r.at)), h('td', { class: 'path' }, r.cand), h('td', { class: 'path' }, r.refs.map((x) => h('div', {}, x))),
        h('td', {}, r.title, r.revoked && h('div', { class: 'soft small' }, 'Withdrawn')),
        h('td', {}, h('button', { onclick: () => { prefill = r; shown = ''; draw(); scrollTo(0, 0); } }, 'Check again')))))));
  }

  show(
    state.lostAt && lostNote(), h('h1', {}, 'What do you want to check?'), h('div', { class: 'modes' }, modes),
    h('div', { class: 'field' }, h('label', {}, 'Place to check'), h('span', { class: 'soft' }, 'A folder or a whole drive.'),
      picker(form.cand, (v) => { form.cand = v; }), notes.cand),
    h('div', { class: 'field' }, h('label', {}, 'Reference'), h('span', { class: 'soft' }, 'Where to look for copies. Only pick places you are going to keep.'), refBox, notes.refs),
    notes.all, h('div', { class: 'actions' }, start), history);
  drawRefs(); check(); drawHistory().catch(() => {});
  onBack = () => { if (!dialog.open && (!plan?.ok || plan.notices.some((x) => x.runId))) check(); }; // The user may have just plugged the drive in, or renamed a folder
}

/** One notice. A place checked before comes with a button; clicking it checks everything again */
function noteBox(kind, x, after) {
  const act = (label, path, body) => {
    const b = h('button', { onclick: async () => {
      b.disabled = true;
      try { await api(path, body); after(); } catch (e) { b.disabled = false; box.append(h('div', { class: 'note bad' }, e.message)); }
    } }, label);
    return b;
  };
  const box = h('div', { class: `note ${kind}` }, x.path && !x.text.includes(x.path) && h('span', { class: 'path' }, x.path), x.text, x.runId && h('div', { class: 'row actions' },
    act(x.code === 'DEST_PROMISED' ? 'I won’t clear the place I picked, continue' : 'I won’t clear all of it, continue', '/api/runs/revoke', { runId: x.runId })));
  return box;
}

/** The data file was damaged once: the old “going to clear” records are gone, so the user has to be told */
function lostNote() {
  const box = h('div', { class: 'note warn lost' }, `The earlier check records were damaged or came from another version (found ${when(state.lostAt)}), so new ones were started. Places you checked with “Clear an old drive” before are no longer held back. When you pick a reference, make sure it isn’t something you are going to clear.`,
    h('p', {}, h('button', { onclick: async () => { try { await api('/api/lost/seen', {}); box.remove(); } catch { /* The top of the page says the program isn't responding */ } } }, 'Got it')));
  return box;
}

/** Browse folders inside the page. Returns the picked path, or null if cancelled */
function browse(from) {
  return new Promise((resolve) => {
    let here = null;
    const title = h('div', { class: 'path' });
    const list = h('div', { class: 'list' });
    const msg = h('div');
    const up = h('button', {}, 'Up');
    const ok = h('button', { class: 'main' }, 'Pick this folder');
    const done = (v) => { dialog.close(); resolve(v); };
    async function drives() {
      here = null; title.textContent = 'This PC'; up.disabled = true; ok.disabled = true;
      const r = await api('/api/drives');
      list.replaceChildren(...r.drives.map((d) => h('button', { disabled: !d.usable, title: d.why, onclick: () => open(`${d.letter}:\\`) },
        h('span', {}, `${d.letter}: ${d.label || 'Local disk'}`), h('span', { class: 'soft' }, d.usable ? `${size(d.free)} free of ${size(d.size)}` : 'Can’t be used'))));
    }
    async function open(p) {
      msg.replaceChildren();
      try {
        const r = await api(`/api/browse?path=${encodeURIComponent(p)}`);
        here = r.path; title.textContent = r.path; up.disabled = false; ok.disabled = false;
        up.onclick = () => (r.parent ? open(r.parent) : drives());
        list.replaceChildren(...r.dirs.map((n) => h('button', { onclick: () => open(`${r.path.replace(/\\$/, '')}\\${n}`) }, n)),
          ...(r.dirs.length ? [] : [h('p', { class: 'soft pad' }, 'There are no other folders in here.')]),
          ...(r.truncated ? [h('p', { class: 'soft pad' }, 'Too many folders, so only the first 2,000 are listed. You can paste a path instead.')] : []));
        list.scrollTop = 0;
      } catch (e) {
        msg.replaceChildren(h('div', { class: 'note bad' }, e.message));
        up.disabled = false; up.onclick = () => drives().catch(() => {}); // The drive may have been unplugged, so go back to picking a drive
        if (!here) await drives();
      }
    }
    ok.onclick = () => done(here);
    dialog.oncancel = () => resolve(null);
    dialog.replaceChildren(h('div', { class: 'row' }, up, title), list, msg, h('div', { class: 'row' }, ok, h('button', { onclick: () => done(null) }, 'Cancel')));
    dialog.showModal();
    (from.trim() ? open(from) : drives()).catch((e) => msg.replaceChildren(h('div', { class: 'note bad' }, e.message)));
  });
}

// ---------- 2. Running ----------

const STEPS = ['Find files', 'Read contents', 'Verify pairs', 'Look again', 'Add up'];

function drawRun() {
  const { run } = state;
  const steps = STEPS.map((t) => h('li', {}, t));
  const bar = h('progress', { max: 1 });
  const line = h('p', { class: 'num' });
  const found = h('p', { class: 'num' });
  const cur = h('p', { class: 'path soft' });
  const warn = h('div');
  const stop = h('button', { onclick: () => { stop.disabled = true; api('/api/run/stop', {}).catch(() => { stop.disabled = false; }); } }, 'Stop');
  show(h('h1', {}, 'Checking'), h('p', {}, h('span', { class: 'path' }, run.cand.path)), h('ol', { class: 'steps' }, steps),
    bar, line, found, cur, warn, h('div', { class: 'row actions' }, stop, h('span', { class: 'soft small' }, 'If you stop, what has been read is kept. Don’t change these files before you start again. Drives marked “has to be read again” start over if you unplug them or close the program.')));
  update = () => {
    const r = state.run;
    const p = r?.progress;
    if (!p) return;
    steps.forEach((s, i) => { s.className = i + 1 < r.step.index ? 'done' : i + 1 === r.step.index ? 'on' : ''; });
    if (r.phase === 'scan') { bar.removeAttribute('value'); line.textContent = `Found ${some(p.candFiles, 'file')}, and ${num(p.refFiles)} in the reference`; }
    else if (r.phase === 'read') {
      bar.value = p.bytesTotal ? p.bytesDone / p.bytesTotal : 1;
      const speed = p.readSec > 0 ? p.bytesRead / p.readSec : 0; // Reused files don't count, or the time left would look too short
      const left = p.readSec > 30 && speed > 0 ? (p.bytesTotal - p.bytesDone) / speed : null;
      line.textContent = `Read ${size(p.bytesDone)} / ${size(p.bytesTotal)}, ${num(p.filesDone)} / ${num(p.filesTotal)} files, ${size(Math.round(speed))}/s`
        + (left === null ? '' : `, ${left < 60 ? 'less than 1 minute' : left < 3600 ? `about ${some(Math.ceil(left / 60), 'minute')}` : `about ${(left / 3600).toFixed(1)} hours`} left`);
    } else if (r.phase === 'conclude') { bar.removeAttribute('value'); line.textContent = 'Adding up and cross-checking the totals'; }
    else { bar.value = p.filesTotal ? Math.min(1, p.filesDone / p.filesTotal) : 1; line.textContent = `${num(p.filesDone)} / ${num(p.filesTotal)} files`; }
    found.textContent = r.phase !== 'scan' && p.onlySoFar > 0 ? `So far, ${some(p.onlySoFar, 'file')} had nothing in the reference that could count as a copy. You’ll see why when the check is done.` : '';
    cur.textContent = p.current;
    warn.replaceChildren(...[
      p.idleSec >= 60 && h('div', { class: 'note warn' }, `The disk hasn’t responded for ${num(p.idleSec)} seconds. It may be retrying bad sectors.`),
      p.readErrors >= 10 && h('div', { class: 'note bad' }, `${num(p.readErrors)} files on the drive you are checking couldn’t be read. It may be about to fail. Consider stopping now and copying the important files out.`),
      p.refErrors >= 10 && h('div', { class: 'note bad' }, `${num(p.refErrors)} files on the reference drive couldn’t be read. It may be about to fail. Don’t rely on it as your only backup.`),
    ].filter(Boolean));
  };
}

// ---------- 3. Result ----------

function drawResult() {
  const { run, copy } = state;
  const banner = h('section', { class: 'verdict' });
  const again = (extra = []) => { prefill = { mode: run.mode, cand: run.cand.path, refs: [...run.refs.map((r) => r.path), ...extra] }; go(true); };
  const actions = h('div', { class: 'row actions' });
  const body = h('div');
  show(banner, copy && copyResult(copy, again), actions, body);

  const concluded = run.status === 'concluded';
  const rows = new Set(); // Redraw functions for every row in the tree
  let painted = '';
  update = () => {
    const r = state.run;
    const ok = r.tone !== 'green' || green();
    const known = !concluded || KNOWN.has(r.verdict);
    const look = JSON.stringify([ok, known, live(), r.tone, r.title, r.detail, r.lines]);
    if (look === painted) return; // Don't redraw when nothing changed, so text the user has selected stays selected
    painted = look;
    banner.className = `verdict ${ok && live() && known ? r.tone : 'gray'}`;
    banner.replaceChildren(
      h('h1', {}, !known ? 'Can’t be sure' : ok ? r.title : 'Result not valid right now'),
      h('p', {}, !known ? 'Please check again.' : ok ? r.detail : 'Waiting for the program to confirm it. One moment.'),
      ok && known && r.lines.length ? h('ul', {}, r.lines.map((l) => h('li', {}, l))) : '',
      h('div', { class: 'where soft small' }, h('div', {}, 'Place checked: ', h('span', { class: 'path' }, r.cand.path)), h('div', {}, 'Reference: ', h('span', { class: 'path' }, r.refs.map((x) => x.path).join(', ')))));
    for (const f of rows) f();
  };
  update();

  const c = run.counts;
  const doubt = concluded ? c.total - c.verified - c.only - c.notes : 0;
  const worth = concluded ? c.only - c.leftovers : 0; // Copying the leftovers of an interrupted copy again wouldn't help
  actions.replaceChildren(...[
    concluded && worth + doubt > 0 && h('button', { class: worth > 0 ? 'main' : '', onclick: () => copyDialog(worth === 0) },
      worth === 0 ? 'Try to copy the unconfirmed files' : run.mode === 'clean' ? 'Copy out the files that are only here' : 'Copy the files that aren’t backed up'),
    concluded && c.only > 0 && h('button', { onclick: () => download('only') }, 'Export the list'),
    doubt + (c?.dirProblems ?? 0) > 0 && h('button', { onclick: () => download('unsure') }, 'Export what couldn’t be confirmed'),
    h('button', { class: run.status !== 'concluded' ? 'main' : '', onclick: () => again() }, 'Check again'),
  ].filter(Boolean));
  if (concluded) drawDetails(run, body, rows, again).catch((e) => body.replaceChildren(h('div', { class: 'note bad' }, e.message)));
}

async function download(group) {
  const res = await fetch(`/api/export?group=${group}`, { headers: { 'X-Token': token } }).catch(() => null);
  if (!res?.ok) { alert('Export failed. The program may have been closed. Please open Old Drive Checker again.'); return; }
  const a = h('a', { href: URL.createObjectURL(await res.blob()), download: group === 'only' ? 'Files only here.csv' : 'Unconfirmed files.csv' });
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
      el.textContent = !known ? 'Can’t be sure' : ok ? r.label : 'Had copies back then';
    };
    paint(); rows.add(paint);
    return el;
  }

  function node(r, open) {
    const kids = h('div', { class: 'kids', hidden: true });
    let loaded = null;
    const arrow = h('button', { class: 'open', 'aria-label': 'Expand', onclick: toggle }, '▸');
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
      const more = h('button', { class: 'link more', onclick: () => more.replaceWith(...clear.map((k) => node(k).el)) }, `${num(clear.length)} more folders where everything has a copy`);
      box.append(more);
    }
    if (hidden > 0) box.append(h('p', { class: 'soft small pad' }, `${some(hidden, 'more folder')} not listed. Folders with problems come first, and all numbers are already included in the level above.`));
  }

  function select(r, line) {
    selected?.classList.remove('sel'); selected = line; line.classList.add('sel');
    const groups = [['only', run.mode === 'clean' ? 'Only here' : 'Not backed up', r.only], ['unsure', 'Couldn’t be confirmed', r.unsure], ['notes', 'Other items', r.notes], ['copied', 'Has a copy', r.copied]];
    side.replaceChildren(...[h('p', { class: 'path' }, r.path), h('p', { class: 'soft num' }, `${some(r.total, r.notes ? 'item' : 'file')} in total${r.bytesOnly ? `. Only here: ${size(r.bytesOnly)}` : ''}`),
      r.problem && h('div', { class: 'note warn' }, r.problem.text, ' ', r.problem.fix),
      ...groups.filter(([, , n]) => n > 0).map(([g, t, n], i) => {
        const list = h('ul', { class: 'files' });
        let after = 0; let started = false;
        const more = h('button', { onclick: load }, 'Show more');
        const err = h('div');
        async function load() {
          more.disabled = true; err.replaceChildren();
          let f;
          try { f = await api(`/api/files?dir=${r.id}&group=${g}&after=${after}`); } catch (e) { err.replaceChildren(h('div', { class: 'note bad' }, e.message)); more.disabled = false; return; }
          list.append(...f.files.map((x) => h('li', {}, h('div', { class: 'path' }, x.path),
            h('div', { class: 'soft small num' }, x.mtime === null ? x.sizeText : `${x.sizeText}, ${when(x.mtime)}`, g === 'copied' ? '' : `. ${x.stateText}. ${x.reasonText}`),
            x.witness && h('div', { class: 'soft small' }, 'Copy: ', h('span', { class: 'path' }, x.witness)))));
          after = f.next; more.hidden = f.next === null; more.disabled = false;
          if (!list.children.length) list.append(h('li', { class: 'soft' }, 'This is a whole folder that couldn’t be entered. See “Why some items couldn’t be confirmed” below.'));
        }
        const d = h('details', { ontoggle: () => { if (d.open && !started) { started = true; load(); } } }, h('summary', {}, `${t} (${num(n)})`), list, err, more);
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
    run.mode === 'backup' && missing.length > 0 && h('section', {}, h('h2', {}, 'File types with no backup at all'), h('p', {}, missing.slice(0, 30).map((e) => `${e.ext ? `.${e.ext}` : '(no extension)'} (${num(e.only)})`).join(', '))),
    run.mode === 'backup' && sum.cloud.count > 0 && h('div', { class: 'note warn' }, `${some(sum.cloud.count, 'file')} ${sum.cloud.count === 1 ? 'is' : 'are'} online only, with no contents on this PC: ${size(sum.cloud.bytes)} in total.`),
    h('div', { class: 'split' }, tree, side),
    (sum.groups.length > 0 || sum.dirProblems.length > 0) && h('section', {}, h('h2', {}, 'Why some items couldn’t be confirmed'), h('div', { class: 'card side' },
      sum.groups.map((g) => h('div', { class: 'why' }, h('b', {}, `${g.title} (${some(g.count, 'file')}${g.bytes > 0 ? `, ${size(g.bytes)}` : ''})`), h('p', {}, g.why), h('p', {}, 'What to do: ', g.fix))),
      sum.dirProblems.map((d) => h('div', { class: 'why' }, h('div', { class: 'path' }, d.path), h('p', {}, d.text), h('p', {}, 'What to do: ', d.fix))))),
    sum.passed.length > 0 && h('details', {}, h('summary', {}, `Places in the reference that were skipped (${num(sum.passed.length)})`), h('p', {}, 'Windows cleans these places up automatically, so files in them don’t count as copies.'), h('ul', { class: 'files' }, sum.passed.map((p) => h('li', { class: 'path' }, p)))),
    sum.refGaps.count > 0 && h('details', {}, h('summary', {}, `Places in the reference that couldn’t be read (${num(sum.refGaps.count)})`), h('ul', { class: 'files' }, sum.refGaps.samples.map((p) => h('li', { class: 'path' }, p)))),
  ].filter(Boolean));
  select(root.dir, top.line);
}

/** The reference holds things checked before and due to be cleared. Only the places the user ticks are let through */
function movedBox(sum, again) {
  const picked = new Set();
  const err = h('div');
  const send = (path, body) => async (e) => {
    e.target.disabled = true;
    try { await api(path, body()); again(); } catch (x) { e.target.disabled = false; err.replaceChildren(h('div', { class: 'note bad' }, x.message)); }
  };
  const go = h('button', { disabled: true, onclick: send('/api/moved/keep', () => ({ keys: [...picked] })) }, 'The ticked ones will stay here, check again');
  return h('div', { class: 'note warn' },
    h('p', {}, 'An earlier check called these files in the reference OK to clear, so they didn’t count as copies this time. Tick the ones that will always stay here, then check again. Unticked ones still won’t count. If ticked ones are moved away later, you will be asked again.'),
    h('ul', { class: 'keep' }, sum.moved.map((m) => h('li', {}, h('label', {},
      h('input', { type: 'checkbox', onchange: (e) => { if (e.target.checked) picked.add(m.key); else picked.delete(m.key); go.disabled = !picked.size; } }),
      h('span', {}, h('span', { class: 'path' }, m.path), m.text))))),
    h('p', { class: 'row actions' }, go), err);
}

// ---------- 4. Copying ----------

function copyDialog(unsureFirst) {
  let plan = null;
  let ticket = 0;
  const input = h('input', { type: 'text', placeholder: 'Paste a path, or click “Browse”', spellcheck: 'false', oninput: () => { ticket++; plan = null; start.disabled = true; clearTimeout(input.t); input.t = setTimeout(check, 500); } });
  const unsure = h('input', { type: 'checkbox', onchange: check });
  unsure.checked = unsureFirst;
  const info = h('div');
  const start = h('button', { class: 'main', disabled: true, onclick: async () => {
    start.disabled = true;
    try { await api('/api/copy/start', { copyId: plan.copyId }); dialog.close(); await poll(); } catch (e) { await check(); info.prepend(h('div', { class: 'note bad' }, e.message)); }
  } }, 'Start copying');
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
        ...(p.ok ? [h('div', { class: 'note' }, `${num(p.count)} file${p.count === 1 ? '' : 's'}${p.junk ? ` (including ${some(p.junk, 'small file')} made by the system)` : ''}, ${size(p.bytes)} in total. The destination drive has ${size(p.free)} free. This folder will be created: `, h('span', { class: 'path' }, p.folder))] : []));
    } catch (e) { if (mine === ticket) info.replaceChildren(h('div', { class: 'note bad' }, e.message)); }
  }
  const paint = () => {
    dialog.replaceChildren(h('h1', {}, 'Where should they go?'), h('p', { class: 'soft' }, 'A new folder will be created with the same folder structure, and the contents of every file are verified after copying. The originals aren’t touched.'),
      h('div', { class: 'pick' }, input, h('button', { onclick: async () => { dialog.close(); const p = await browse(input.value); if (p) input.value = p; paint(); check(); } }, 'Browse'), h('span')),
      h('p', { class: 'gap' }, h('label', {}, unsure, ' Also try to copy the files that couldn’t be confirmed (except online-only ones)')), info,
      h('div', { class: 'row actions' }, start, h('button', { onclick: () => dialog.close() }, 'Cancel')));
    dialog.oncancel = null;
    dialog.showModal();
  };
  paint();
}

function drawCopy() {
  const bar = h('progress', { max: 1 });
  const title = h('h1');
  const line = h('p', { class: 'num' });
  const stop = h('button', { onclick: () => { stop.disabled = true; api('/api/copy/stop', {}).catch(() => { stop.disabled = false; }); } }, 'Stop');
  show(title, h('p', { class: 'path' }, state.copy.destPath ?? ''), bar, line, h('p', { class: 'soft small' }, 'Every file is read back after writing to verify its contents. Don’t unplug the drive or close the window until it’s done.'), h('div', { class: 'actions' }, stop));
  update = () => {
    const c = state.copy;
    if (!c) return;
    title.textContent = c.title;
    bar.value = c.bytesTotal ? Math.min(1, c.bytesDone / c.bytesTotal) : 0;
    line.textContent = `${size(c.bytesDone)} / ${size(c.bytesTotal)}${c.failed ? `, ${num(c.failed)} failed` : ''}`;
  };
}

function copyResult(c, again) {
  return h('section', { class: 'note result' }, h('b', {}, c.title), c.destPath && h('span', { class: 'path' }, c.destPath),
    c.done > 0 && h('p', {}, 'The result above is from before the copy. Check again to update it.'),
    ['stopped', 'failed'].includes(c.status) && h('p', {}, 'The file being copied when it stopped doesn’t count. You can delete files whose names end in “.unfinished-copy”.'),
    c.failures.length > 0 && h('details', {}, h('summary', {}, `Failed (${num(c.failed)})`), h('ul', { class: 'files' }, c.failures.map((f) => h('li', {}, h('div', { class: 'path' }, f.path), h('div', { class: 'soft small' }, f.text))))),
    c.done > 0 && h('p', {}, h('button', { class: 'main', onclick: () => again(c.covered ? [] : [c.destPath]) }, c.covered ? 'Check again' : 'Add as a reference and check again')));
}

if (!token) show(h('h1', {}, 'Open this page from Old Drive Checker'), h('p', {}, 'Double-click Old Drive Checker and it will open the right page for you.'));
else poll();
