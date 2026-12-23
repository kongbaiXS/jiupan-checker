// 只给本机浏览器用的接口。只监听 127.0.0.1，每个请求都要带启动时生成的令牌。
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
  RUNNING: [409, '正在核对。请等它完成，或先停止。'], COPYING: [409, '正在复制。请等它完成，或先停止。'],
  NO_RESULT: [409, '还没有可以查看的结果。'], PLAN_EXPIRED: [409, '情况有变化，请重新确认一次。'], BAD_PLAN: [409, '这样选不能开始，请看提示。'],
  NOT_FOUND: [404, '找不到了，请刷新页面。'], BAD_REQUEST: [400, '请求不对，请刷新页面。'], FORBIDDEN: [403, '请从“旧盘核对器”窗口打开这个页面。'],
  DB_FULL: [507, planText('DB_FULL')],
  HELPER_LOST: [503, 'Windows 检查组件没有启动。请关掉程序，再重新打开。重开也没用的话，看看杀毒软件有没有拦截 PowerShell。'],
};
const fail = (code) => Object.assign(new Error(code), { code });

// 系统文件夹没有看过里面，名字坏掉的读不到大小：都不能写成 0 字节、1970 年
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
      try { list = await io.promises.readdir(toIo(vol, rel), { withFileTypes: true }); } catch { throw Object.assign(fail('BAD_PLACE'), { status: 400, text: '打不开这个文件夹，可能没有权限。' }); }
      // 有些文件夹（比如 OneDrive 里的）在列表里看着像链接，要逐个问清楚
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
        const bin = /\\\$RECYCLE\.BIN$/i.test(f.path) ? '里面可能还有删掉的文件，想要的请先还原。' : '';
        return { ...f, mtime: known ? f.mtime : null, stateText: t.state, reasonText: t.reason + bin, sizeText: known ? bytes(f.size) : '大小没有统计' }; }) };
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
    res.write(`\uFEFF${csvLine(['路径', '大小（字节）', '修改时间', '状态', '原因'])}`);
    if (group === 'unsure') for (const d of engine.dirProblems()) res.write(csvLine([d.path, '', '', '没能进入的文件夹', dirProblemText(d.code).text]));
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
      const [status, text] = ERRORS[e.errcode === 13 ? 'DB_FULL' : e.code] ?? [e.status ?? 500, e.text ?? `程序出错（${e.code ?? '未知'}）。`];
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
