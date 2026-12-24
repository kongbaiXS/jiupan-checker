// Copies the files that are only here to a place the user picks. Writes only into a folder it created itself, never overwrites, never changes the originals.
import fs from 'node:fs';
import { RunError, isCloud } from './rules.mjs';
import { copyFailText, copyTitle } from './texts.mjs';
import { clip, identOf, isSameOrInside, joinName, lastName, toDisplay, toIo } from './winpath.mjs';

const FAT_MAX = 0xffffffff;
const PLAN_TTL = 10 * 60_000;
const SURE = `('ONLY_HERE','JUNK')`;
const MAYBE = `('ONLY_HERE','JUNK','UNPROVEN','IN_USE','CHANGED','UNREADABLE')`;
const two = (n) => String(n).padStart(2, '0');

const csv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
/** Node reads dates before 1970 as after 2038 and can't write them back either. Such dates aren't kept, so that none is written wrong */
const knownTime = (ms) => (ms > 0 && ms < 2 ** 31 * 1000 ? ms : null);
export const csvLine = (cells) => `${cells.map(csv).join(',')}\r\n`;

export function createCopier({ db, helper, volumes, pool, engine, now = Date.now, io = fs }) {
  const { sql } = db;
  let job = null; // The latest copy that really started
  let planned = null; // A plan not started yet; it doesn't affect the result being viewed
  let seq = 0;
  const half = (n) => Math.floor(n / 2); // Each file counts twice in bytesDone: once written, once read back

  async function plan({ dest, includeUnsure = false }) {
    if (job?.status === 'running') throw new RunError('COPYING');
    const { run } = engine.needResult();
    const roots = JSON.parse(run.roots);
    await volumes.refresh();
    const problems = [];
    const notices = [];
    const cand = await volumes.admit(roots.cand.path);
    if (!cand.ok || cand.root.vol.key !== run.cand_vol) problems.push({ code: 'NOT_FOUND', path: roots.cand.path });
    const to = await volumes.admit(dest);
    if (!to.ok) problems.push({ code: to.code, path: String(dest ?? '') });
    else {
      if (cand.ok && (await volumes.isWithin(to.root, volumes.placeOf(cand.root)))) problems.push({ code: 'DEST_INSIDE', path: to.root.real });
      else for (const x of await volumes.promisedBy(to.root, await engine.promised())) problems.push({ code: 'DEST_PROMISED', ...x });
    }
    const states = includeUnsure ? MAYBE : SURE;
    const limit = to.ok && to.root.vol.fs === 'FAT32' ? FAT_MAX : Number.MAX_SAFE_INTEGER;
    const where = `e.side=0 AND e.kind='file' AND e.name_unsafe=0 AND e.state IN ${states}`;
    const { n, b, junk } = sql(`SELECT count(*) n, coalesce(sum(e.size),0) b, coalesce(sum(e.state='JUNK'),0) junk FROM entries e WHERE ${where} AND e.size<?`).get(limit);
    const tooBig = sql(`SELECT e.name, d.rel FROM entries e JOIN dirs d ON d.id=e.dir_id WHERE ${where} AND e.size>=? LIMIT 100`).all(limit)
      .map((r) => `${roots.cand.path[0]}:\\${joinName(r.rel, r.name)}`);
    const skipped = sql(`SELECT count(*) n FROM entries e WHERE ${where} AND e.size>=?`).get(limit).n;
    if (skipped) (n === 0 ? problems : notices).push({ code: 'TOO_BIG', path: '', count: skipped });
    else if (n === 0) {
      const { maybe, rest } = sql(`SELECT coalesce(sum(kind='file' AND name_unsafe=0 AND state IN ${MAYBE}),0) maybe, count(*) rest FROM entries
        WHERE side=0 AND state NOT IN ('HAS_COPY','ONLY_HERE','LINK','SYSTEM','JUNK')`).get();
      problems.push(maybe > 0 ? { code: 'ONLY_UNSURE', path: '', count: maybe } : rest > 0 ? { code: 'CANT_COPY', path: '', count: rest } : { code: 'NOTHING', path: '' });
    }
    const need = Math.ceil(b * 1.01) + 50 * 1024 * 1024;
    if (to.ok && n > 0 && to.root.vol.free < need) problems.push({ code: 'NO_SPACE', path: to.root.real, short: need - Math.max(0, to.root.vol.free) });
    let folder = null;
    if (to.ok) {
      const d = new Date(now());
      const base = lastName(run.cand_rel) || roots.cand.label || `drive ${roots.cand.path[0]}`;
      const safe = clip(base, 120).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '') || 'old drive';
      folder = `Copied from ${safe} ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
    }
    const ok = problems.length === 0;
    if (job?.status === 'running') throw new RunError('COPYING'); // Another page may have started copying while the plan was being worked out
    planned = {
      id: ++seq, status: 'planned', at: now(), runId: run.id, ok, cand: cand.root, dest: to.root, folder, where, limit,
      total: n, skipped, bytesTotal: b, done: 0, failed: 0, bytesDone: 0, destPath: null, code: null, stopping: false, refs: roots.refs.map((r) => r.path),
    };
    return { copyId: planned.id, ok, count: n, junk, skipped, bytes: b, free: to.ok ? to.root.vol.free : 0, folder: to.ok ? toDisplay(to.root.vol, joinName(to.root.rel, folder)) : null, tooBig, problems, notices };
  }

  function start(copyId) {
    if (job?.status === 'running') throw new RunError('COPYING');
    const p = planned;
    if (!p || p.id !== copyId || !p.ok || now() - p.at > PLAN_TTL) throw new RunError('PLAN_EXPIRED');
    if (engine.running) throw new RunError('RUNNING');
    if (engine.latest()?.id !== p.runId) throw new RunError('PLAN_EXPIRED');
    db.tx(() => {
      db.exec('DELETE FROM copies');
      sql(`INSERT INTO copies(entry_id, copy_id, dest_rel, status, reason) SELECT e.id, ?, '', iif(e.size<?, 'waiting', 'skipped'), iif(e.size<?, 'WAITING', 'TOO_BIG') FROM entries e WHERE ${p.where}`)
        .run(p.id, p.limit, p.limit);
    });
    planned = null;
    job = p;
    job.status = 'running';
    job.finished = execute(job);
  }

  async function execute(j) {
    let made = null;
    try {
      volumes.track(j.cand.vol);
      volumes.track(j.dest.vol);
      await helper.keepAwake(true);
      made = makeFolder(j);
      await copyAll(j, made);
      j.status = j.stopping ? 'stopped' : 'done';
    } catch (e) {
      j.status = e.code === 'STOPPED' ? 'stopped' : 'failed';
      j.code = e.code ?? 'UNKNOWN';
      if (process.env.JPC_DEBUG && !(e instanceof RunError)) console.error(e);
    } finally {
      if (made) writeList(j, made); // Leave a list even when stopped partway
      await helper.keepAwake(false);
    }
  }

  function makeFolder(j) {
    for (let i = 1; i <= 9; i++) {
      const rel = joinName(j.dest.rel, i === 1 ? j.folder : `${j.folder}-${i}`);
      try {
        io.mkdirSync(toIo(j.dest.vol, rel));
        j.destPath = toDisplay(j.dest.vol, rel);
        return { rel, dirs: new Set(['']) };
      } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    throw new RunError('EEXIST');
  }

  /** Builds the same folder structure level by level in the new folder */
  function ensureDir(j, made, sub) {
    if (made.dirs.has(sub)) return;
    const up = sub.includes('\\') ? sub.slice(0, sub.lastIndexOf('\\')) : '';
    ensureDir(j, made, up);
    try { io.mkdirSync(toIo(j.dest.vol, joinName(made.rel, sub))); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    made.dirs.add(sub);
  }

  async function copyAll(j, made) {
    const { vol } = j.cand;
    for (let after = 0; ;) {
      const rows = sql(`SELECT e.id, e.name, d.rel FROM copies c JOIN entries e ON e.id=c.entry_id JOIN dirs d ON d.id=e.dir_id
        WHERE c.entry_id>? AND c.status='waiting' ORDER BY c.entry_id LIMIT 64`).all(after);
      if (!rows.length) return;
      after = rows.at(-1).id;
      for (const r of rows) {
        if (j.stopping) throw new RunError('STOPPED');
        const sub = j.cand.rel === '' ? r.rel : r.rel.slice(j.cand.rel.length + 1);
        const destRel = joinName(joinName(made.rel, sub).replace(/\\$/, ''), r.name);
        const res = await copyFile(j, made, vol, r, sub);
        if (res.r === 'aborted') { sql(`UPDATE copies SET reason='STOPPED' WHERE entry_id=?`).run(r.id); throw new RunError('STOPPED'); }
        const ok = res.r === 'ok';
        sql('UPDATE copies SET status=?, reason=?, dest_rel=?, sha=? WHERE entry_id=?')
          .run(ok ? 'done' : 'failed', ok ? null : res.code, destRel, ok ? res.sha.toString('hex') : null, r.id);
        if (ok) { j.done++; continue; }
        j.failed++;
        if (res.code === 'ENOSPC') throw new RunError('ENOSPC');
        if (!(await volumes.isOnline(vol.key)) || !(await volumes.isOnline(j.dest.vol.key))) throw new RunError('DISK_LOST');
      }
    }
  }

  async function copyFile(j, made, vol, r, sub) {
    const path = toIo(vol, joinName(r.rel, r.name));
    for (let i = 0; i < 5; i++) {
      const [g] = await helper.gate([path]);
      if (!g) return { r: 'failed', code: 'NO_ATTR' };
      if (isCloud(g.attr)) return { r: 'failed', code: 'CLOUD' };
      if (j.stopping) return { r: 'aborted' };
      const before = j.bytesDone;
      try {
        const st = await io.promises.lstat(path, { bigint: true });
        if (!st.isFile()) return { r: 'failed', code: 'CHANGED' };
        ensureDir(j, made, sub);
        const size = Number(st.size);
        const res = await pool.run('copy', {
          src: { path, ident: identOf(st, vol.idFields), idFields: vol.idFields, size, blocks: Number(st.blocks), gateAt: g.at },
          destDir: toIo(j.dest.vol, joinName(made.rel, sub).replace(/\\$/, '')), name: r.name, mtimeMs: knownTime(Number(st.mtimeMs)),
        }, 'copy', 1, (n) => { j.bytesDone += n; });
        j.bytesDone = before + 2 * size;
        if (res.r !== 'expired') return res;
        j.bytesDone = before;
      } catch (e) {
        return { r: 'failed', code: e.code ?? 'UNKNOWN' };
      }
    }
    return { r: 'failed', code: 'NO_ATTR' };
  }

  function writeList(j, made) {
    const rows = sql(`SELECT e.name, e.size, d.rel, c.dest_rel, c.status, c.reason, c.sha FROM copies c JOIN entries e ON e.id=c.entry_id
      JOIN dirs d ON d.id=e.dir_id ORDER BY e.id`).all();
    let text = `\uFEFF${csvLine(['Original path', 'New path', 'Size (bytes)', 'SHA-256', 'Result'])}`;
    for (const r of rows) {
      text += csvLine([toDisplay(j.cand.vol, joinName(r.rel, r.name)), r.status === 'done' ? toDisplay(j.dest.vol, r.dest_rel) : '', r.size, r.sha ?? '',
        r.status === 'done' ? 'Copied, contents verified' : copyFailText(r.reason)]);
    }
    try { io.writeFileSync(toIo(j.dest.vol, joinName(made.rel, 'Copy list.csv')), text, { flag: 'wx' }); } catch { /* Never overwrites a source file that happens to have this name; can't be written when the drive is gone or full */ }
  }

  function view() {
    if (!job || job.runId !== engine.latest()?.id) return null;
    const j = job;
    const failures = j.status === 'running' ? [] : sql(`SELECT e.name, d.rel, c.reason FROM copies c JOIN entries e ON e.id=c.entry_id
      JOIN dirs d ON d.id=e.dir_id WHERE c.status='failed' ORDER BY c.entry_id LIMIT 100`).all()
      .map((r) => ({ path: toDisplay(j.cand.vol, joinName(r.rel, r.name)), text: copyFailText(r.reason) }));
    const covered = j.destPath !== null && j.refs.some((p) => p[0].toUpperCase() === j.destPath[0].toUpperCase() && isSameOrInside(j.destPath.slice(3), p.slice(3)));
    return {
      id: j.id, status: j.status, done: j.done, total: j.total, failed: j.failed, skipped: j.skipped, bytesDone: half(j.bytesDone), bytesTotal: j.bytesTotal,
      destPath: j.destPath, title: copyTitle(j), failures, covered,
    };
  }

  return {
    plan, start, view,
    stop() { if (job?.status === 'running') { job.stopping = true; pool.abort(); } },
    get running() { return job?.status === 'running'; },
    async idle() { await job?.finished; },
  };
}
