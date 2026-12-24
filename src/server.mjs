// The interface for the local browser only. Listens on 127.0.0.1 only, and every request has to carry the token made at startup.
import fs from 'node:fs';
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { csvLine } from './copyout.mjs';
import { otherOf } from './rules.mjs';
import { bytes, dirProblemText, movedText, planText, rowLabel, stateText, unsureGroup } from './texts.mjs';
import { joinName, toIo } from './winpath.mjs';

const WEB = new URL('../web/', import.meta.url);
const STATIC = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const BODY_MAX = 512 * 1024;
const PLAN_TTL = 10 * 60_000;
const ERRORS = {
  RUNNING: [409, 'A check is running. Wait for it to finish, or stop it first.'], COPYING: [409, 'Files are being copied. Wait until that is done, or stop it first.'],
  NO_RESULT: [409, 'There is no result to show yet.'], PLAN_EXPIRED: [409, 'Something has changed. Please confirm again.'], BAD_PLAN: [409, 'It can’t start with this selection. Please see the notices.'],
  NOT_FOUND: [404, 'It can’t be found. Please refresh the page.'], BAD_REQUEST: [400, 'That request isn’t valid. Please refresh the page.'], FORBIDDEN: [403, 'Please open this page from the Old Drive Checker window.'],
  DB_FULL: [507, planText('DB_FULL')],
  HELPER_LOST: [503, 'The Windows helper didn’t start. Please close the program and open it again. If that doesn’t help, see whether your antivirus is blocking PowerShell.'],
};
const fail = (code) => Object.assign(new Error(code), { code });

// System folders were never looked into, and files with broken names have no readable size: neither may be shown as 0 bytes or 1970
const isKnown = (f) => f.state !== 'SYSTEM' && (f.size !== 0 || f.mtime !== 0);

export function startServer({ db, engine, copier, volumes, token, session, now = Date.now, io = fs, web = WEB }) {
  const plans = new Map();
  let planSeq = 0;
  let port = 0;

  const withText = (l) => l.map((p) => ({ code: p.code, path: p.path, text: planText(p.code, p), ...(p.runId ? { runId: p.runId } : {}) }));
  const same = (a) => typeof a === 'string' && a.length === token.length && timingSafeEqual(Buffer.from(a), Buffer.from(token));

  function row(r) {
    const { label, tone } = rowLabel(r);
    const c = r.counts;
    return {
      id: r.id, name: r.name, path: r.path, verdict: r.verdict, label, tone, total: c.total, only: c.only,
      unsure: otherOf(c) + c.dirProblems, notes: c.notes, copied: c.verified, bytesOnly: c.bytesOnly, problem: r.problem ? dirProblemText(r.problem) : null,
    };
  }

  const id = (v) => { const n = Number(v); if (!Number.isSafeInteger(n) || n < 0) throw fail('BAD_REQUEST'); return n; };

  const routes = {
    'GET /api/ping': () => ({ app: 'jiupan', session }),
    'GET /api/state': () => ({ session, now: now(), run: engine.view(), copy: copier.view(), lostAt: db.lostAt() }),
    'POST /api/lost/seen': () => { db.forgetLost(); return { ok: true }; },
    'GET /api/drives': async () => {
      if (engine.running) throw fail('RUNNING');
      const list = await volumes.refresh();
      return { drives: list.map((v) => { const why = volumes.usable(v); return { letter: v.letter, label: v.label, fs: v.fs, size: v.size, free: v.free, usable: !why, why: why ? planText(why) : '' }; }) };
    },
    'GET /api/browse': async (q) => {
      const a = await volumes.admit(q.get('path'));
      if (!a.ok) throw Object.assign(fail('BAD_PLACE'), { status: 400, text: planText(a.code) });
      const { vol, rel, real } = a.root;
      let list;
      try { list = await io.promises.readdir(toIo(vol, rel), { withFileTypes: true }); } catch { throw Object.assign(fail('BAD_PLACE'), { status: 400, text: 'This folder can’t be opened. You may not have permission.' }); }
      // Some folders (in OneDrive, for example) look like links in the listing, so each one has to be asked about
      const isDir = async (d) => {
        if (!d.isSymbolicLink()) return d.isDirectory();
        try { const st = await io.promises.lstat(toIo(vol, joinName(rel, d.name))); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
      };
      const keep = await Promise.all(list.map(isDir));
      const dirs = list.filter((d, i) => keep[i] && !/^(\$recycle\.bin|system volume information)$/i.test(d.name))
        .map((d) => d.name).sort((x, y) => x.localeCompare(y, 'zh-CN'));
      return { path: real, parent: rel === '' ? null : `${vol.letter}:\\${rel.includes('\\') ? rel.slice(0, rel.lastIndexOf('\\')) : ''}`, dirs: dirs.slice(0, 2000), truncated: dirs.length > 2000 };
    },
    'POST /api/plan': async (_, b) => {
      if (engine.running) throw fail('RUNNING');
      const args = readPlanArgs(b);
      const p = await engine.makePlan(args);
      const planId = ++planSeq;
      plans.set(planId, { args, fingerprint: p.fingerprint, at: now() });
      for (const k of plans.keys()) if (plans.size > 20) plans.delete(k);
      return { planId, ok: p.ok, cand: p.cand?.real ?? null, refs: p.refs.map((r) => r.real), problems: withText(p.problems), notices: withText(p.notices) };
    },
    'POST /api/run': async (_, b) => {
      if (copier.running) throw fail('COPYING');
      const old = plans.get(b.planId);
      if (!old || now() - old.at > PLAN_TTL) throw fail('PLAN_EXPIRED');
      plans.delete(b.planId);
      const p = await engine.makePlan(old.args);
      if (p.fingerprint !== old.fingerprint) throw fail('PLAN_EXPIRED');
      if (copier.running) throw fail('COPYING');
      return { runId: engine.start(p) };
    },
    'POST /api/run/stop': () => { engine.stop(); return { ok: true }; },
    'GET /api/tree': (q) => {
      const t = engine.tree(q.get('dir') ? id(q.get('dir')) : null);
      return { dir: row(t.dir), children: t.children.map(row), hidden: t.hidden };
    },
    'GET /api/files': (q) => {
      const r = engine.files({ dir: id(q.get('dir')), group: q.get('group'), after: id(q.get('after') ?? 0) });
      return { next: r.next, files: r.files.map((f) => { const t = stateText(f.state, f.reason); const known = isKnown(f);
        const bin = /\\\$RECYCLE\.BIN$/i.test(f.path) ? 'It may still hold deleted files. Restore the ones you want first.' : '';
        return { ...f, mtime: known ? f.mtime : null, stateText: t.state, reasonText: t.reason + bin, sizeText: known ? bytes(f.size) : 'Size not counted' }; }) };
    },
    'GET /api/summary': () => {
      const s = engine.summary();
      return {
        ...s,
        groups: s.groups.map((g) => ({ ...g, ...unsureGroup(g.code) })),
        skipped: s.skipped.map((x) => ({ runId: x.runId, path: x.path, text: planText('PROMISED_INSIDE_REF', x) })),
        moved: s.moved.map((m) => ({ key: m.key, path: m.path, text: movedText(m) })),
        dirProblems: s.dirProblems.map((d) => ({ path: d.path, ...dirProblemText(d.code) })),
      };
    },
    'GET /api/runs': () => ({ runs: engine.history() }),
    'POST /api/runs/revoke': (_, b) => { engine.revoke(id(b.runId)); return { ok: true }; },
    'POST /api/moved/keep': (_, b) => {
      if (!Array.isArray(b.keys) || !b.keys.every((k) => typeof k === 'string')) throw fail('BAD_REQUEST');
      engine.keepMoved(b.keys);
      return { ok: true };
    },
    'POST /api/copy/plan': async (_, b) => {
      if (typeof b.dest !== 'string') throw fail('BAD_REQUEST');
      const p = await copier.plan({ dest: b.dest, includeUnsure: b.includeUnsure === true });
      return { ...p, problems: withText(p.problems), notices: withText(p.notices) };
    },
    'POST /api/copy/start': (_, b) => { copier.start(id(b.copyId)); return { ok: true }; },
    'POST /api/copy/stop': () => { copier.stop(); return { ok: true }; },
  };

  function readPlanArgs(b) {
    const okPath = (p) => typeof p === 'string' && p.length > 0 && p.length < 32_000;
    if (!['clean', 'backup'].includes(b.mode) || !okPath(b.cand) || !Array.isArray(b.refs) || b.refs.length > 20 || !b.refs.every(okPath)) throw fail('BAD_REQUEST');
    return { mode: b.mode, cand: b.cand, refs: b.refs };
  }

  function exportCsv(q, res) {
    const group = q.get('group');
    if (!['only', 'unsure', 'notes'].includes(group)) throw fail('BAD_REQUEST');
    const { dir } = engine.tree(null);
    let after = 0;
    const first = engine.files({ dir: dir.id, group, after, limit: 1000 });
    res.writeHead(200, { ...HEAD, 'Content-Type': 'text/csv; charset=utf-8' });
    res.write(`\uFEFF${csvLine(['Path', 'Size (bytes)', 'Modified', 'State', 'Reason'])}`);
    if (group === 'unsure') for (const d of engine.dirProblems()) res.write(csvLine([d.path, '', '', 'Folder that couldn’t be entered', dirProblemText(d.code).text]));
    for (let r = first; ;) {
      res.write(r.files.map((f) => { const t = stateText(f.state, f.reason); const known = isKnown(f); return csvLine([f.path, known ? f.size : '', known ? new Date(f.mtime).toLocaleString('zh-CN') : '', t.state, t.reason]); }).join(''));
      if (r.next === null) break;
      after = r.next;
      r = engine.files({ dir: dir.id, group, after, limit: 1000 });
    }
    res.end();
  }

  const HEAD = {
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };
  function json(res, status, body) {
    res.writeHead(status, { ...HEAD, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  async function readBody(req) {
    const parts = [];
    let n = 0;
    for await (const c of req) { n += c.length; if (n > BODY_MAX) throw fail('BAD_REQUEST'); parts.push(c); }
    try {
      const b = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
      if (b === null || typeof b !== 'object' || Array.isArray(b)) throw new Error();
      return b;
    } catch { throw fail('BAD_REQUEST'); }
  }

  async function handle(req, res) {
    const self = `127.0.0.1:${port}`;
    if (req.headers.host !== self) throw fail('FORBIDDEN');
    if (req.headers.origin !== undefined && req.headers.origin !== `http://${self}`) throw fail('FORBIDDEN');
    const url = new URL(req.url, `http://${self}`);
    if (!url.pathname.startsWith('/api/')) {
      const f = req.method === 'GET' ? STATIC[url.pathname] : null;
      if (!f) { res.writeHead(404, HEAD); res.end(); return; }
      const data = fs.readFileSync(new URL(f[0], web));
      res.writeHead(200, { ...HEAD, 'Content-Type': `${f[1]}; charset=utf-8` });
      res.end(data);
      return;
    }
    if (!same(req.headers['x-token'])) throw fail('FORBIDDEN');
    const key = `${req.method} ${url.pathname}`;
    if (key === 'GET /api/export') { exportCsv(url.searchParams, res); return; }
    if (!Object.hasOwn(routes, key)) throw fail('NOT_FOUND');
    const body = req.method === 'POST' ? await readBody(req) : {};
    json(res, 200, await routes[key](url.searchParams, body));
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      const [status, text] = ERRORS[e.errcode === 13 ? 'DB_FULL' : e.code] ?? [e.status ?? 500, e.text ?? `The program ran into an error (${e.code ?? 'unknown'}).`];
      if (process.env.JPC_DEBUG && status === 500) console.error(e);
      if (res.headersSent) { res.destroy(); return; }
      json(res, status, { error: { code: e.code ?? 'INTERNAL', text } });
    });
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      resolve({ port, url: `http://127.0.0.1:${port}/#${token}`, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) });
    });
  });
}
