// One check: find files → read contents → verify pairs → walk the candidates again → add up. If any step goes wrong there is no result.
import fs from 'node:fs';
import {
  FRESH_MS, NOTE_STATES, RunError, WITNESS_MAX, extOf, extReport, fileState, folderVerdict, isCloud, isFresh, isLeftover, otherOf, reusable,
} from './rules.mjs';
import { PHASES, headline, rowLabel } from './texts.mjs';
import { gather } from './gather.mjs';
import { bornKey, foldName, identOf, joinName, toDisplay, toIo } from './winpath.mjs';
import { isPassing, walk } from './walk.mjs';

// +side in the SQL makes SQLite page through in primary-key order. Without it, it picks the index on side and sorts the whole table again for every page.
const TX_ROWS = 2_000;
const BATCH_FILES = 64;
const BATCH_BYTES = 256 * 1024 * 1024;
const PROVE_BATCH = 512;
const MOVED_MAX = 12; // The most folders listed for ticking on the result page
const breathe = () => new Promise((r) => { setImmediate(r); });
const hex = (sha) => Buffer.from(sha.buffer, sha.byteOffset, sha.byteLength).toString('hex');

const NO_RIGHT = new Set(['EPERM', 'EACCES']);

/** own: the folder where the program keeps its data. temps: the temporary folders the system uses now, which the user may have moved */
export function createEngine({ db, helper, volumes, pool, session, now = Date.now, hooks = {}, io = fs, own = null, temps = [] }) {
  let cur = null;
  let unsaved = null; // The disk was full, so not even the failure could be recorded
  let lastIds = [0, 0]; // Row numbers never repeat across jobs: even if a write from an old job slips in, it won't match a row of the new one
  const { sql } = db;

  // ---------- Places called OK to clear ----------

  const identity = (r) => r.cand_vol + (r.cand_fs === 'NTFS' ? `#${r.cand_ino}` : `:${bornKey(r.cand_born)}:${foldName(r.cand_rel)}`);

  /** Places checked with “Clear an old drive”. Several checks of the same folder count as one, and the latest one wins. */
  function places() {
    const by = new Map();
    for (const r of sql(`SELECT id, revoked, cand_vol, cand_rel, cand_ino, cand_fs, cand_born, as_of, roots FROM runs
      WHERE mode='clean' AND status='concluded' ORDER BY id DESC`).all()) {
      const id = identity(r);
      if (by.has(id)) { by.get(id).runIds.push(r.id); continue; }
      by.set(id, {
        runId: r.id, runIds: [r.id], revoked: r.revoked === 1, key: r.cand_vol, rel: r.cand_rel, ino: r.cand_ino, fs: r.cand_fs, born: r.cand_born,
        date: r.as_of, path: JSON.parse(r.roots).cand.path,
      });
    }
    return [...by.values()];
  }
  /** The places due to be cleared, mapped to the drives plugged in now */
  const promised = () => volumes.locate(places().filter((p) => !p.revoked));

  /** The user says it won't all be cleared. This only lifts the block on the folder as a whole; files inside that were called OK to clear stay blocked one by one until the user ticks them */
  function revoke(runId) {
    if (cur) throw new RunError('RUNNING');
    const same = places().find((p) => p.runIds.includes(runId));
    for (const id of same?.runIds ?? []) sql('UPDATE runs SET revoked=1 WHERE id=?').run(id);
  }

  const INSIDE = `(dir=? OR (? AND dir>=? AND dir<?))`;
  const insideOf = (m) => { const at = m.path.replace(/\\$/, ''); return [m.path, m.deep ? 1 : 0, `${at}\\`, `${at}]`]; };

  /** The user ticked places listed by movedGroups as ones to keep. Only the listed files are let through, and only in the listed places */
  function keepMoved(keys) {
    if (cur) throw new RunError('RUNNING');
    const all = new Map(movedGroups().map((m) => [m.key, m]));
    const picked = keys.map((k) => all.get(k));
    if (!picked.length || picked.includes(undefined)) throw new RunError('NOT_FOUND'); // The list has changed, so don't guess
    db.tx(() => {
      for (const m of picked) {
        sql(`INSERT OR IGNORE INTO spared(vol, fid, rel, born) SELECT vol, fid, substr(dir, 4) || iif(length(dir)>3, '\\', '') || name, born
          FROM moved WHERE run_id=? AND vol=? AND ${INSIDE}`).run(m.runId, m.vol, ...insideOf(m));
      }
    });
  }

  async function makePlan({ mode, cand, refs }) {
    if (!cur) await volumes.tick(); // If the PC has just woken up, void the old online numbers first instead of finding out after the check has started
    const all = places();
    const plan = await volumes.plan({
      mode, cand, refs, promises: all.filter((p) => !p.revoked), clearedOn: [...new Set(all.map((p) => p.key))],
    });
    const mine = own ? await volumes.admit(own) : null;
    plan.own = mine?.ok ? volumes.placeOf(mine.root) : null;
    plan.temps = [];
    for (const p of new Set(temps.filter(Boolean))) { const t = await volumes.admit(p); if (t.ok) plan.temps.push(volumes.placeOf(t.root)); }
    return plan;
  }

  // ---------- Flow control ----------

  function check(ctx) {
    if (ctx.stopping) throw new RunError('STOPPED');
    if (ctx.lost) throw new RunError('DISK_LOST');
    if (ctx.dead) throw ctx.dead;
  }

  /** Does several things at once. If one fails, the others stop too and are waited for; otherwise they would keep writing in the background and leak into the next check. */
  async function together(ctx, jobs) {
    await Promise.all(jobs.map((j) => j.catch((e) => { if (!ctx.dead) { ctx.dead = e; pool.abort(); } })));
    check(ctx);
  }

  async function onlineOrLost(ctx, key) {
    if (!(await volumes.isOnline(key)) || ctx.lost) throw new RunError('DISK_LOST');
  }

  async function gate(ctx, paths) {
    check(ctx);
    const g = await helper.gate(paths);
    check(ctx);
    return g;
  }

  function start(plan) {
    if (cur) throw new RunError('RUNNING');
    if (!plan.ok) throw new RunError('BAD_PLAN');
    const { cand, refs } = plan;
    const roots = {
      cand: { path: cand.real, label: cand.vol.label },
      refs: refs.map((r) => ({ path: r.real, label: r.vol.label })),
    };
    const id = db.tx(() => {
      db.resetDetails();
      return Number(sql(`INSERT INTO runs(mode,status,session,roots,cand_vol,cand_rel,cand_ino,cand_fs,cand_born,started_at)
      VALUES(?,'running',?,?,?,?,?,?,?,?)`).run(plan.mode, session, JSON.stringify(roots), cand.vol.key, cand.rel, cand.ino, cand.vol.fs, cand.born, now()).lastInsertRowid);
    });
    const keys = [...new Set([cand, ...refs].map((r) => r.vol.key))];
    for (const r of [cand, ...refs]) volumes.track(r.vol);
    const ctx = {
      id, plan, roots, skipped: new Map(), passed: new Set(), stay: [], mode: plan.mode, phase: 'scan', stopping: false, lost: false, dead: null, asOf: null,
      dirId: lastIds[0], entryId: lastIds[1], candSizes: new Set(), refSizes: new Set(), refUnread: new Set(), matched: new Set(),
      recheckEntries: 0, recheckDirs: 0, lastMove: now(), readStart: null,
      p: { candFiles: 0, refFiles: 0, filesDone: 0, filesTotal: 0, bytesDone: 0, bytesTotal: 0, bytesRead: 0, onlySoFar: 0, readErrors: 0, refErrors: 0, current: '' },
    };
    ctx.unwatch = volumes.watch(keys, () => { ctx.lost = true; pool.abort(); });
    ctx.epochs = keys.map((k) => [k, volumes.epochOf(k)]);
    helper.resetFailures();
    cur = ctx;
    ctx.done = execute(ctx);
    return id;
  }

  async function execute(ctx) {
    let status = 'failed';
    let code = null;
    try {
      await helper.keepAwake(true);
      for (const [k] of ctx.epochs) await onlineOrLost(ctx, k);
      await scan(ctx);
      await hooks.afterScan?.(ctx);
      ctx.phase = 'read';
      await read(ctx);
      await hooks.afterRead?.(ctx);
      ctx.phase = 'prove';
      await prove(ctx);
      await hooks.afterProve?.(ctx);
      ctx.phase = 'recheck';
      await recheck(ctx);
      await hooks.beforeConclude?.(ctx);
      ctx.phase = 'conclude';
      await conclude(ctx);
      status = 'concluded';
    } catch (e) {
      if (e.code === 'STOPPED') status = 'stopped';
      else code = e instanceof RunError ? e.code : e.errcode === 13 ? 'DB_FULL' : `INTERNAL:${e.code ?? e.message}`;
      if (process.env.JPC_DEBUG && !(e instanceof RunError)) console.error(e);
    }
    unsaved = null;
    if (status !== 'concluded') {
      try {
        // On failure the user was never told to leave the files alone, so nothing is reused. Clicking Stop does tell them
        if (status === 'failed') db.forgetWeak();
        sql('UPDATE runs SET status=?, fail_code=? WHERE id=?').run(status, code, ctx.id);
      } catch { unsaved = { id: ctx.id, status, fail_code: code }; }
    }
    ctx.unwatch();
    lastIds = [ctx.dirId, ctx.entryId];
    cur = null;
    await helper.keepAwake(false);
    return status;
  }

  function stop() {
    if (!cur) return;
    cur.stopping = true;
    pool.abort();
  }

  const move = (ctx, current) => { ctx.lastMove = now(); if (current) ctx.p.current = current; };

  // ---------- 1. Find files ----------

  const addDir = (d) => sql('INSERT INTO dirs(id,side,root_ix,parent_id,name,rel,problem,seen) VALUES(?,?,?,?,?,?,?,?)')
    .run(d.id, d.side, d.ix, d.parentId, d.name, d.rel, d.problem ?? null, d.seen ?? 1);
  const addEntry = (e) => sql(`INSERT INTO entries(id,side,root_ix,dir_id,name,ext,kind,size,mtime_ms,ident,blocks,name_unsafe,seen,recheck,fid)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(e.id, e.side, e.ix, e.dirId, e.name, extOf(e.name), e.kind, e.size, Math.trunc(e.mtimeMs), e.ident, e.blocks, e.nameUnsafe ? 1 : 0, e.seen ?? 1, e.recheck ?? null, e.fid ?? null);
  const addMoved = (m) => sql('INSERT INTO moved(run_id,vol,sure,dir,fid,name,born) VALUES(?,?,?,?,?,?,?)').run(m.runId, m.vol, m.sure ? 1 : 0, m.dir, m.fid, m.name, m.born);
  const ADD = { dir: addDir, entry: addEntry, moved: addMoved };

  function walkSide(ctx, side, root) {
    return walk(root, {
      side, io, check: () => check(ctx), online: () => volumes.isOnline(root.vol.key),
      isExcluded: (vol, rel, ino) => {
        const p = hooks.noExclude ? null : ctx.plan.exclude.find((x) => volumes.excludes(x, vol, rel, ino));
        // A checked folder was renamed or moved: still skip all of it, and the result page says where it is now
        if (p?.runId && !p.there) ctx.skipped.set(p.runId, { runId: p.runId, path: toDisplay(vol, rel), was: p.was, date: p.date });
        if (p) return true;
        const passing = isPassing(vol, rel) || ctx.plan.temps.some((x) => volumes.excludes(x, vol, rel, ino));
        if (passing) ctx.passed.add(toDisplay(vol, rel));
        return passing;
      },
      isOwn: (vol, rel, ino) => ctx.plan.own != null && volumes.excludes(ctx.plan.own, vol, rel, ino),
    });
  }

  /**
   * Was this file in the reference called OK to clear before? If so, returns that record.
   * Drives without file IDs go by size and dates, so two files copied with their created time can't be told apart; nor can a clone and its original. None of them count until the user ticks which one stays.
   */
  function clearedBefore(ctx, disks, { vol }, dir, x) {
    const born = vol.fs === 'NTFS' ? '' : bornKey(dir.born);
    for (const disk of hooks.noExclude ? [] : disks) {
      const c = sql('SELECT run_id FROM cleared WHERE disk=? AND fid=?').get(disk.id, x.fid);
      if (!c) continue;
      const row = [vol.key, x.fid, joinName(dir.rel, x.name), born];
      if (sql('SELECT 1 FROM spared WHERE vol=? AND fid=? AND rel=? AND born=?').get(...row)) {
        if (vol.dev === ctx.plan.cand.vol.dev) ctx.stay.push(row);
        return null;
      }
      return { runId: c.run_id, vol: vol.key, sure: disk.key === vol.key && vol.fs === 'NTFS', dir: toDisplay(vol, dir.rel), fid: x.fid, name: x.name, born };
    }
    return null;
  }

  async function scan(ctx) {
    let rows = [];
    const flush = async () => {
      const batch = rows;
      rows = [];
      db.tx(() => { for (const [kind, r] of batch) ADD[kind](r); });
      await breathe();
    };
    const push = async (kind, r) => { rows.push([kind, r]); if (rows.length >= TX_ROWS) await flush(); };

    const { cand, refs } = ctx.plan;
    for await (const x of walkSide(ctx, 0, cand)) {
      if (x.type === 'dir') {
        x.dir.id = ++ctx.dirId;
        x.dir.row = { id: x.dir.id, side: 0, ix: 0, parentId: x.dir.parent?.id ?? null, name: x.dir.name, rel: x.dir.rel };
        await push('dir', x.dir.row);
        move(ctx, toDisplay(cand.vol, x.dir.rel));
      } else if (x.type === 'dirProblem') {
        if (rows.some(([, r]) => r === x.dir.row)) x.dir.row.problem = x.code;
        else sql('UPDATE dirs SET problem=? WHERE id=?').run(x.code, x.dir.id);
      } else {
        await push('entry', { ...x, id: ++ctx.entryId, side: 0, ix: 0, dirId: x.dir.id });
        ctx.p.candFiles++;
        if (x.kind === 'file') ctx.candSizes.add(x.size);
      }
    }
    for (const [ix, root] of refs.entries()) {
      const needDir = async (dir, problem = null) => {
        if (dir.id) return;
        dir.id = ++ctx.dirId;
        await push('dir', { id: dir.id, side: 1, ix, parentId: null, name: dir.name, rel: dir.rel, problem });
      };
      const disks = ctx.plan.sources.get(root.vol.key).map((key) => ({ id: db.diskId(key), key }));
      for await (const x of walkSide(ctx, 1, root)) {
        if (x.type === 'dir') { move(ctx, toDisplay(root.vol, x.dir.rel)); continue; }
        if (x.type === 'dirProblem') { await needDir(x.dir, x.code); continue; }
        ctx.p.refFiles++;
        if (isLeftover(x.name)) continue; // Left behind by a copy that stopped partway, so it can't serve as a copy
        const useful = x.kind === 'odd' || (x.kind === 'file' && ctx.candSizes.has(x.size));
        if (!useful) continue;
        const old = x.kind === 'file' ? clearedBefore(ctx, disks, root, x.dir, x) : null;
        if (old) { await push('moved', old); continue; }
        await needDir(x.dir);
        await push('entry', { ...x, id: ++ctx.entryId, side: 1, ix, dirId: x.dir.id });
        if (x.kind === 'file') ctx.refSizes.add(x.size);
      }
    }
    await flush();

    // Candidate files that may be online only: check the flag first and never touch the contents
    for (let after = 0; ;) {
      const part = sql(`SELECT e.id, e.name, d.rel FROM entries e JOIN dirs d ON d.id=e.dir_id
        WHERE e.id>? AND +e.side=0 AND e.kind='file' AND e.blocks=0 AND e.size>0 AND e.name_unsafe=0 ORDER BY e.id LIMIT 2000`).all(after);
      if (!part.length) break;
      after = part.at(-1).id;
      const g = await gate(ctx, part.map((r) => toIo(cand.vol, joinName(r.rel, r.name))));
      db.tx(() => part.forEach((r, i) => { if (g[i]) sql('UPDATE entries SET attr=? WHERE id=?').run(g[i].attr, r.id); }));
      move(ctx);
    }
    ctx.p.onlySoFar = countOnlySoFar(ctx);
  }

  function countOnlySoFar(ctx) {
    let n = 0;
    for (const r of sql(`SELECT size, count(*) n FROM entries WHERE side=0 AND kind='file' AND name_unsafe=0
      AND (attr IS NULL OR (attr & 4460544)=0) GROUP BY size`).iterate()) if (!ctx.refSizes.has(r.size)) n += r.n;
    return n;
  }

  // ---------- 2. Read contents ----------

  const rootOf = (ctx, side, ix) => (side === 0 ? ctx.plan.cand : ctx.plan.refs[ix]);

  function taskOf(root, r, g) {
    return {
      id: r.id, path: toIo(root.vol, joinName(r.rel, r.name)), ident: r.ident, idFields: root.vol.idFields,
      size: r.size, blocks: r.blocks, fs: root.vol.fs, mtimeMs: r.mtime_ms, gateAt: g.at,
    };
  }

  const NEED = `e.kind='file' AND e.name_unsafe=0 AND (e.attr IS NULL OR (e.attr & 4460544)=0)`;

  async function read(ctx) {
    ctx.readStart = now();
    const groups = new Map(); // Physical disk -> [{side, ix}], candidates first
    const add = (side, ix) => {
      const d = rootOf(ctx, side, ix).vol.diskNo;
      if (!groups.has(d)) groups.set(d, []);
      groups.get(d).push({ side, ix });
    };
    add(0, 0);
    ctx.plan.refs.forEach((_, ix) => add(1, ix));
    for (const r of sql(`SELECT side, size, count(*) n FROM entries e WHERE ${NEED} GROUP BY side, size`).iterate()) {
      if (r.side === 0 && !ctx.refSizes.has(r.size)) continue;
      ctx.p.filesTotal += r.n;
      ctx.p.bytesTotal += r.n * r.size;
    }
    await together(ctx, [...groups].map(async ([disk, sources]) => {
      const cap = rootOf(ctx, sources[0].side, sources[0].ix).vol.bus === 17 ? 6 : 1;
      for (const s of sources) await readSource(ctx, s, `disk${disk}`, cap, false);
      for (const s of sources) await readSource(ctx, s, `disk${disk}`, cap, true);
    }));
    for (const r of sql(`SELECT DISTINCT size FROM entries WHERE side=1 AND kind='file' AND hash_state IS NOT 'ok'`).iterate()) ctx.refUnread.add(r.size);
  }

  async function readSource(ctx, { side, ix }, lane, cap, retry) {
    const root = rootOf(ctx, side, ix);
    const want = retry ? `e.hash_state IN ('in_use','unreadable')` : `e.hash_state='none'`;
    for (let after = 0; ;) {
      check(ctx);
      const page = sql(`SELECT e.id, e.name, e.size, e.ident, e.blocks, e.mtime_ms, d.rel FROM entries e JOIN dirs d ON d.id=e.dir_id
        WHERE e.id>? AND +e.side=? AND e.root_ix=? AND ${want} AND ${NEED} ORDER BY e.id LIMIT 2000`).all(after, side, ix);
      if (!page.length) return;
      after = page.at(-1).id;
      const need = side === 0 ? page.filter((r) => ctx.refSizes.has(r.size)) : page;
      for (let i = 0; i < need.length;) {
        const batch = [];
        for (let b = 0; i < need.length && batch.length < BATCH_FILES && b < BATCH_BYTES;) { b += need[i].size; batch.push(need[i++]); }
        await readBatch(ctx, root, side, batch, lane, cap, retry);
      }
      await breathe();
    }
  }

  async function readBatch(ctx, root, side, batch, lane, cap, retry) {
    let left = batch.map((r) => ({ r, suspect: 0 }));
    const { key } = root.vol;
    let idle = 0; // Rounds in a row without finishing a single file. A failing disk may manage only one per round, which doesn't count as stuck
    while (left.length) {
      const g = await gate(ctx, left.map(({ r }) => toIo(root.vol, joinName(r.rel, r.name))));
      const again = [];
      const results = [];
      await together(ctx, left.map(async (x, i) => {
        const { r } = x;
        const save = (hashState, extra = {}) => results.push({ r, hashState, ...extra });
        if (!g[i]) return save('no_attr');
        if (isCloud(g[i].attr)) return save('cloud', { attr: g[i].attr });
        const stamp = volumes.stampOf(key, g[i].usn);
        const rel = joinName(r.rel, r.name);
        const old = db.cacheGet(key, rel);
        if (reusable(old, { ident: r.ident, stamp, side, now: now() })) return save('ok', { sha: old.sha, stamp, cached: true });
        let partial = 0;
        const readAt = now();
        const res = await pool.run('hash', taskOf(root, r, g[i]), lane, cap, (n) => { partial += n; ctx.p.bytesDone += n; ctx.p.bytesRead += n; move(ctx); });
        ctx.p.bytesDone -= partial;
        if (res.r === 'ok') ctx.p.bytesRead += r.size - partial;
        check(ctx);
        move(ctx, toDisplay(root.vol, rel));
        if (res.r === 'ok') return save('ok', { sha: res.sha, stamp, readAt, rel });
        if (res.r === 'expired') return again.push(x);
        if (res.r === 'suspect') return ++x.suspect < 2 ? again.push(x) : save('cloud');
        if (res.r === 'in_use' || res.r === 'unreadable' || res.r === 'changed') {
          await onlineOrLost(ctx, key);
          return save(res.r, { code: res.code });
        }
        throw new RunError(ctx.lost ? 'DISK_LOST' : 'READ_STUCK');
      }));
      db.tx(() => {
        for (const x of results) {
          sql('UPDATE entries SET hash_state=?, hash_code=?, sha=?, stamp=?, attr=coalesce(?,attr) WHERE id=?')
            .run(x.hashState, x.code ?? null, x.sha ?? null, x.stamp ?? null, x.attr ?? null, x.r.id);
          if (x.hashState === 'ok' && !x.cached) db.cachePut({ vol: key, rel: x.rel, ident: x.r.ident, stamp: x.stamp, sha: x.sha, readAt: x.readAt });
          if (retry) continue;
          ctx.p.filesDone++;
          ctx.p.bytesDone += x.r.size;
          if (x.hashState === 'unreadable' && !NO_RIGHT.has(x.code)) { if (side === 0) ctx.p.readErrors++; else ctx.p.refErrors++; }
        }
      });
      idle = results.length ? 0 : idle + 1;
      if (idle >= 20) throw new RunError('READ_STUCK');
      left = again;
    }
  }

  // ---------- 3. Verify pairs ----------

  async function prove(ctx) {
    ctx.asOf = now();
    const { cand } = ctx.plan;
    const groups = sql(`SELECT size, sha, count(*) n FROM entries c WHERE side=0 AND hash_state='ok'
      AND EXISTS(SELECT 1 FROM entries w WHERE w.side=1 AND w.size=c.size AND w.sha=c.sha AND w.hash_state='ok') GROUP BY size, sha`).all();
    ctx.p.filesDone = 0;
    ctx.p.filesTotal = groups.reduce((n, g) => n + g.n, 0);
    for (const g of groups) ctx.matched.add(`${g.size}:${hex(g.sha)}`);

    let batch = [];
    let n = 0;
    const flush = async () => { if (batch.length) await proveBatch(ctx, batch); batch = []; n = 0; };
    for (const g of groups) {
      const wits = sql(`SELECT e.id, e.root_ix, e.name, e.size, e.ident, e.blocks, e.mtime_ms, e.stamp, d.rel FROM entries e JOIN dirs d ON d.id=e.dir_id
        WHERE e.side=1 AND e.size=? AND e.sha=? AND e.hash_state='ok' ORDER BY e.id`).all(g.size, g.sha);
      const other = (w) => (ctx.plan.refs[w.root_ix].vol.diskNo !== cand.vol.diskNo ? 0 : 1);
      const best = wits.sort((a, b) => other(a) - other(b) || a.id - b.id).slice(0, WITNESS_MAX);
      const cands = sql(`SELECT e.id, e.name, e.size, e.ident, e.blocks, e.mtime_ms, e.stamp, d.rel FROM entries e JOIN dirs d ON d.id=e.dir_id
        WHERE e.side=0 AND e.size=? AND e.sha=? AND e.hash_state='ok' ORDER BY e.id`).all(g.size, g.sha);
      for (let i = 0; i < cands.length; i += PROVE_BATCH) {
        const part = cands.slice(i, i + PROVE_BATCH);
        batch.push({ cands: part, wits: best, witTotal: wits.length });
        n += part.length;
        if (n >= PROVE_BATCH) await flush();
      }
    }
    await flush();
  }

  async function proveBatch(ctx, batch) {
    const { cand, refs } = ctx.plan;
    const pathOf = (r) => toIo((r.root_ix === undefined ? cand : refs[r.root_ix]).vol, joinName(r.rel, r.name));
    const rootFor = (r) => (r.root_ix === undefined ? cand : refs[r.root_ix]);
    const setProof = (id, proof, witness = null, sameDisk = 0) => sql('UPDATE entries SET proof=?, witness_id=?, same_disk=? WHERE id=?').run(proof, witness, sameDisk, id);
    let left = batch;
    let idle = 0; // Rounds in a row with no progress at all
    while (left.length) {
      let progress = false;
      const all = new Map();
      for (const g of left) for (const r of [...g.cands, ...g.wits]) all.set(r.id, r);
      const rows = [...all.values()];
      const gates = await gate(ctx, rows.map(pathOf));
      const at = new Map(rows.map((r, i) => [r.id, gates[i]]));
      const ready = (r) => { const g = at.get(r.id); return g && !isCloud(g.attr); };
      const tasks = [];
      db.tx(() => {
        for (const g of left) {
          for (const c of g.cands) {
            if (ready(c)) continue;
            progress = true;
            const a = at.get(c.id);
            sql('UPDATE entries SET hash_state=?, attr=coalesce(?,attr) WHERE id=?').run(a ? 'cloud' : 'no_attr', a?.attr ?? null, c.id);
          }
          const cands = g.cands.filter(ready);
          if (cands.length) {
            tasks.push({ g, cands, task: {
              cands: cands.map((c) => taskOf(cand, c, at.get(c.id))),
              wits: g.wits.filter(ready).map((w) => taskOf(rootFor(w), w, at.get(w.id))),
              witTotal: g.witTotal,
            } });
          }
        }
      });
      const again = [];
      const passed = [];
      await together(ctx, tasks.map(async ({ g, cands, task }) => {
        const res = await pool.run('prove', task, 'prove', 8);
        check(ctx);
        const byId = new Map(cands.map((c) => [c.id, c]));
        const late = [];
        const bad = new Set(); // Copies already tried without success; the next round doesn't wait for them
        for (const r of res) {
          for (const id of r.bad ?? []) bad.add(id);
          if (r.proof === 'ok') passed.push({ c: byId.get(r.id), w: g.wits.find((w) => w.id === r.witnessId) });
          else if (r.proof === 'expired') late.push(byId.get(r.id));
          else if (r.proof === 'aborted') throw new RunError(ctx.lost ? 'DISK_LOST' : 'STOPPED');
          else { setProof(r.id, r.proof); ctx.p.filesDone++; }
        }
        if (res.some((r) => r.proof !== 'ok')) for (const k of new Set([cand, ...g.wits.map(rootFor)].map((r) => r.vol.key))) await onlineOrLost(ctx, k);
        if (late.length < cands.length || bad.size) progress = true;
        if (late.length) again.push({ ...g, cands: late, wits: g.wits.filter((w) => !bad.has(w.id)) });
        move(ctx);
      }));
      if (passed.length) {
        // Check once more after the locks are released: nothing was written between reading and now
        const uniq = new Map();
        for (const { c, w } of passed) { uniq.set(c.id, c); uniq.set(w.id, w); }
        const list = [...uniq.values()];
        const g2 = await gate(ctx, list.map(pathOf));
        const okNow = new Map(list.map((r, i) => [r.id, Boolean(g2[i]) && !isCloud(g2[i].attr)
          && volumes.stampOf(rootFor(r).vol.key, g2[i].usn) === r.stamp]));
        db.tx(() => {
          for (const { c, w } of passed) {
            if (!okNow.get(c.id)) setProof(c.id, 'c_changed');
            else if (!okNow.get(w.id)) setProof(c.id, 'w_failed');
            else setProof(c.id, 'ok', w.id, rootFor(w).vol.diskNo === cand.vol.diskNo ? 1 : 0);
          }
        });
        ctx.p.filesDone += passed.length;
      }
      idle = progress ? 0 : idle + 1;
      if (idle >= 20) throw new RunError('PROVE_STUCK');
      left = again;
    }
    await breathe();
  }

  // ---------- 4. Walk the candidates again ----------

  async function recheck(ctx) {
    ctx.p.filesDone = 0;
    ctx.p.filesTotal = ctx.p.candFiles;
    let ops = [];
    const flush = async () => { const b = ops; ops = []; db.tx(() => b.forEach((f) => f())); await breathe(); };
    const { cand } = ctx.plan;
    for await (const x of walkSide(ctx, 0, cand)) {
      if (ops.length >= TX_ROWS) await flush();
      const { dir } = x;
      if (x.type === 'dir') {
        await flush();
        ctx.recheckDirs++;
        const old = sql('SELECT id FROM dirs WHERE side=0 AND root_ix=0 AND rel=?').get(dir.rel);
        if (old) {
          dir.id = old.id;
          sql('UPDATE dirs SET seen=2 WHERE id=?').run(dir.id);
          dir.old = new Map(sql('SELECT id, name, kind, ident FROM entries WHERE dir_id=?').all(dir.id).map((e) => [e.name, e]));
        } else {
          dir.id = ++ctx.dirId;
          addDir({ id: dir.id, side: 0, ix: 0, parentId: dir.parent?.id ?? null, name: dir.name, rel: dir.rel, seen: 2 });
          dir.old = new Map();
        }
        move(ctx, toDisplay(cand.vol, dir.rel));
      } else if (x.type === 'dirProblem') {
        ops.push(() => sql('UPDATE dirs SET problem=? WHERE id=?').run(x.code, dir.id));
      } else {
        ctx.recheckEntries++;
        ctx.p.filesDone++;
        const old = dir.old.get(x.name);
        if (!old) {
          const id = ++ctx.entryId;
          ops.push(() => addEntry({ ...x, id, side: 0, ix: 0, dirId: dir.id, seen: 2, recheck: 'NEW' }));
        } else {
          const same = old.kind === x.kind && old.ident === x.ident;
          ops.push(() => sql('UPDATE entries SET seen=2, recheck=?, name_unsafe=max(name_unsafe,?) WHERE id=?').run(same ? null : 'EDITED', x.nameUnsafe ? 1 : 0, old.id));
        }
      }
    }
    await flush();
    sql(`UPDATE dirs SET problem='DIR_GONE' WHERE side=0 AND seen=1`).run();
    await recheckWitnesses(ctx);
  }

  /** After verification a copy may still be deleted or rewritten (the reference may be syncing, for example). Before concluding, every copy used is checked once more. */
  async function recheckWitnesses(ctx) {
    const users = new Map(); // Copy -> the candidates that rely on it
    for (const r of sql(`SELECT id, witness_id FROM entries WHERE side=0 AND proof='ok'`).iterate()) {
      if (users.has(r.witness_id)) users.get(r.witness_id).push(r.id); else users.set(r.witness_id, [r.id]);
    }
    const ids = [...users.keys()];
    for (let i = 0; i < ids.length; i += 1024) {
      const rows = ids.slice(i, i + 1024).map((id) => sql('SELECT e.id, e.root_ix, e.name, e.ident, e.stamp, d.rel FROM entries e JOIN dirs d ON d.id=e.dir_id WHERE e.id=?').get(id));
      const paths = rows.map((r) => toIo(ctx.plan.refs[r.root_ix].vol, joinName(r.rel, r.name)));
      const g = await gate(ctx, paths);
      const bad = [];
      for (let k = 0; k < rows.length; k += 32) {
        await Promise.all(rows.slice(k, k + 32).map(async (r, j) => {
          const { vol } = ctx.plan.refs[r.root_ix];
          const x = g[k + j];
          let ok = Boolean(x) && !isCloud(x.attr) && volumes.stampOf(vol.key, x.usn) === r.stamp;
          if (ok) {
            try { ok = identOf(await io.promises.lstat(paths[k + j], { bigint: true }), vol.idFields) === r.ident; } catch { ok = false; }
          }
          if (!ok) { await onlineOrLost(ctx, vol.key); bad.push(r.id); }
        }));
      }
      check(ctx);
      if (bad.length) db.tx(() => { for (const w of bad) for (const c of users.get(w)) sql(`UPDATE entries SET proof='w_failed', witness_id=NULL WHERE id=?`).run(c); });
      move(ctx);
    }
  }

  // ---------- 5. Add up ----------

  async function conclude(ctx) {
    for (const [k] of ctx.epochs) await onlineOrLost(ctx, k);
    await db.longTx(async () => {
      const F = ['total', 'verified', 'only', 'notes', 'dirProblems', 'sameDisk', 'bytesOnly'];
      const zero = () => ({ total: 0, verified: 0, only: 0, notes: 0, dirProblems: 0, sameDisk: 0, bytesOnly: 0 });
      const dirs = sql('SELECT id, parent_id, rel, problem, seen FROM dirs WHERE side=0 ORDER BY id').all();
      const by = new Map(dirs.map((d) => [d.id, { ...zero(), dirProblems: d.problem ? 1 : 0 }]));
      let rows = 0;
      let seen2 = 0;
      const { cand } = ctx.plan;
      const disk = db.diskId(cand.vol.key);
      // A tick given to the same memory card in another reader has to be voided too, so look it up by serial number
      const spared = sql('SELECT DISTINCT vol FROM spared').all().map((r) => r.vol).filter((v) => v.endsWith(`|${cand.vol.dev}`));
      db.exec('DROP INDEX IF EXISTS e_state'); // No index upkeep while states change row by row; building it once at the end is much faster
      for (let after = 0; ;) {
        const page = sql(`SELECT id, dir_id, name, kind, size, attr, name_unsafe, hash_state, hash_code, sha, proof, witness_id, same_disk, recheck, seen
          FROM entries WHERE +side=0 AND id>? ORDER BY id LIMIT 10000`).all(after);
        if (!page.length) break;
        after = page.at(-1).id;
        // Neighbouring files mostly share a state, so they are merged into ranges and written in one go
        let run = null;
        const flushRun = () => { if (run) sql('UPDATE entries SET state=?, reason=? WHERE id BETWEEN ? AND ? AND +side=0').run(run.state, run.reason, run.from, run.to); };
        for (const e of page) {
          rows++;
          if (e.seen === 2) seen2++;
          const s = fileState({
            kind: e.kind, name: e.name, size: e.size, nameUnsafe: e.name_unsafe !== 0, recheck: e.recheck, seen: e.seen, attr: e.attr,
            hashState: e.hash_state, hashCode: e.hash_code, sizeInRef: ctx.refSizes.has(e.size), refUnread: ctx.refUnread.has(e.size),
            matched: e.sha !== null && ctx.matched.has(`${e.size}:${hex(e.sha)}`), proof: e.proof,
          });
          if (run && run.state === s.state && run.reason === s.reason) run.to = e.id;
          else { flushRun(); run = { ...s, from: e.id, to: e.id }; }
          const c = by.get(e.dir_id);
          if (!c) throw new RunError('BALANCE');
          c.total++;
          if (s.state === 'HAS_COPY') { c.verified++; if (e.same_disk) c.sameDisk++; }
          else if (s.state === 'ONLY_HERE') { c.only++; c.bytesOnly += e.size; }
          else if (NOTE_STATES.includes(s.state)) c.notes++;
        }
        flushRun();
        if (ctx.mode === 'clean') {
          sql(`INSERT OR REPLACE INTO cleared(disk, fid, run_id)
            SELECT ?, fid, ? FROM entries WHERE id BETWEEN ? AND ? AND +side=0 AND state='HAS_COPY'`).run(disk, ctx.id, page[0].id, after);
          // The user once said it would stay, but now asks whether it can be cleared: this time wins, wherever it is now
          for (const v of spared) sql(`DELETE FROM spared WHERE vol=? AND fid IN (SELECT fid FROM entries WHERE id BETWEEN ? AND ? AND +side=0 AND state='HAS_COPY')`).run(v, page[0].id, after);
        }
        check(ctx);
        await breathe();
      }
      // Ticked files seen in the reference during this very check are not the same files as the candidates, so they still count as kept
      for (const s of ctx.mode === 'clean' ? ctx.stay : []) sql('INSERT OR IGNORE INTO spared(vol, fid, rel, born) VALUES(?,?,?,?)').run(...s);
      db.exec('CREATE INDEX e_state ON entries(side, state, id)');
      let root = null;
      for (let i = dirs.length - 1; i >= 0; i--) {
        const d = dirs[i];
        const c = by.get(d.id);
        if (d.parent_id === null) {
          if (root) throw new RunError('BALANCE');
          root = c;
        } else {
          const up = by.get(d.parent_id);
          if (!up || !(d.parent_id < d.id)) throw new RunError('BALANCE');
          for (const f of F) up[f] += c[f];
        }
        const v = folderVerdict(c, true);
        c.verdict = v;
        sql(`UPDATE dirs SET total=?, verified=?, only_here=?, notes=?, other=?, dir_problems=?, same_disk=?, bytes_only=?, verdict=? WHERE id=?`)
          .run(c.total, c.verified, c.only, c.notes, otherOf(c), c.dirProblems, c.sameDisk, c.bytesOnly, v, d.id);
        if (i % 5000 === 0) { check(ctx); await breathe(); }
      }
      // Cross-check: two independent ways of counting have to agree
      const one = (q) => Object.values(sql(q).get())[0];
      const bad = !root || seen2 !== ctx.recheckEntries || dirs.filter((d) => d.seen === 2).length !== ctx.recheckDirs
        || root.total !== rows || rows !== one('SELECT count(*) FROM entries WHERE side=0')
        || root.verified !== one(`SELECT count(*) FROM entries e JOIN entries w ON w.id=e.witness_id AND w.side=1 AND w.sha=e.sha AND w.size=e.size
             WHERE e.side=0 AND e.state='HAS_COPY'`)
        || root.only !== one(`SELECT count(*) FROM entries WHERE side=0 AND state='ONLY_HERE'`)
        || root.dirProblems !== one('SELECT count(*) FROM dirs WHERE side=0 AND problem IS NOT NULL');
      if (bad) throw new RunError('BALANCE');
      const gaps = one(`SELECT (SELECT count(*) FROM dirs WHERE side=1 AND problem IS NOT NULL)
        + (SELECT count(*) FROM entries WHERE side=1 AND (kind='odd' OR hash_state IS NOT 'ok'))`);
      for (const [k] of ctx.epochs) await onlineOrLost(ctx, k);
      check(ctx);
      if (ctx.epochs.some(([k, e]) => volumes.epochOf(k) !== e)) throw new RunError('DISK_LOST');
      const { verdict, ...counts } = root;
      sql(`UPDATE runs SET status='concluded', as_of=?, concluded_at=?, totals=?, verdict=?, epochs=?, skipped=? WHERE id=?`)
        .run(ctx.asOf, now(), JSON.stringify({ ...counts, refGaps: gaps, leftovers: one(`SELECT count(*) FROM entries WHERE +side=0 AND reason='LEFTOVER'`) }), verdict, JSON.stringify(ctx.epochs), JSON.stringify({ folders: [...ctx.skipped.values()], passed: [...ctx.passed].slice(0, 20) }), ctx.id);
      // On drives without a change journal (USN), fingerprints only serve to carry on an unfinished check. Once there is a result they are voided, and the next check reads from the start
      db.forgetWeak();
    });
  }

  // ---------- Viewing results ----------

  function latest() {
    const run = sql('SELECT * FROM runs ORDER BY id DESC LIMIT 1').get();
    return run && !cur && unsaved?.id === run.id ? { ...run, ...unsaved } : run;
  }

  function freshness(run) {
    if (!run) return false;
    return isFresh({ ...run, epochs: run.epochs ? JSON.parse(run.epochs) : null }, {
      now: now(), session, isLatest: latest()?.id === run.id && !cur,
      epochOf: (k) => (volumes.isQuiet(k) ? null : volumes.epochOf(k)), // When the drive hasn't been confirmed for too long, it doesn't count either
    });
  }

  function view() {
    const run = latest();
    if (!run) return null;
    const live = cur && cur.id === run.id ? cur : null;
    const fresh = freshness(run);
    const counts = run.totals ? JSON.parse(run.totals) : null;
    const h = headline({ mode: run.mode, status: run.status, verdict: run.verdict, fresh, counts, asOf: run.as_of, refGaps: counts?.refGaps ?? 0, failCode: run.fail_code });
    const ix = live ? PHASES.findIndex(([k]) => k === live.phase) : -1;
    const roots = JSON.parse(run.roots);
    return {
      id: run.id, mode: run.mode, status: run.status, phase: live?.phase ?? null,
      step: live ? { index: ix + 1, total: PHASES.length, text: PHASES[ix][1] } : null,
      cand: roots.cand, refs: roots.refs,
      progress: live ? { ...live.p, idleSec: Math.max(0, Math.round((now() - live.lastMove) / 1000)), readSec: live.readStart ? (now() - live.readStart) / 1000 : 0 } : null,
      fresh, ...h, verdict: run.verdict, counts, asOf: run.as_of, freshUntil: fresh ? run.concluded_at + FRESH_MS : null, revoked: run.revoked === 1,
      rootDir: run.status === 'concluded' ? sql('SELECT id FROM dirs WHERE side=0 AND parent_id IS NULL').get()?.id ?? null : null,
    };
  }

  function needResult() {
    if (cur) throw new RunError('RUNNING');
    const run = latest();
    if (!run || run.status !== 'concluded') throw new RunError('NO_RESULT');
    const cand = JSON.parse(run.roots).cand.path;
    return { run, base: run.cand_rel, letter: cand[0] };
  }

  const countsOf = (d) => ({
    total: d.total, verified: d.verified, only: d.only_here, notes: d.notes, dirProblems: d.dir_problems, sameDisk: d.same_disk, bytesOnly: d.bytes_only,
  });
  const ORDER = `CASE verdict WHEN 'KEEP' THEN 0 WHEN 'UNSURE' THEN 1 WHEN 'EXCEPT' THEN 2 WHEN 'CLEAR' THEN 3 WHEN 'EMPTY' THEN 4 ELSE 1 END`;

  function tree(dirId) {
    const { run, letter } = needResult();
    const fresh = freshness(run);
    const row = (d) => ({ id: d.id, name: d.name || `${letter}:\\`, path: `${letter}:\\${d.rel}`, verdict: d.verdict, problem: d.problem, counts: countsOf(d), fresh, mode: run.mode });
    const dir = dirId ? sql('SELECT * FROM dirs WHERE side=0 AND id=?').get(dirId) : sql('SELECT * FROM dirs WHERE side=0 AND parent_id IS NULL').get();
    if (!dir) throw new RunError('NOT_FOUND');
    const kids = sql(`SELECT * FROM dirs WHERE parent_id=? AND side=0 ORDER BY ${ORDER}, only_here DESC, name LIMIT 5000`).all(dir.id);
    const all = kids.length < 5000 ? kids.length : sql('SELECT count(*) n FROM dirs WHERE parent_id=? AND side=0').get(dir.id).n;
    return { dir: row(dir), children: kids.map(row), hidden: all - kids.length };
  }

  const GROUPS = {
    only: `e.state='ONLY_HERE'`,
    copied: `e.state='HAS_COPY'`,
    notes: `e.state IN ('LINK','SYSTEM','JUNK')`,
    unsure: `e.state NOT IN ('HAS_COPY','ONLY_HERE','LINK','SYSTEM','JUNK')`,
  };

  function files({ dir, group, after = 0, limit = 200 }) {
    const { letter } = needResult();
    if (!Object.hasOwn(GROUPS, group)) throw new RunError('BAD_REQUEST');
    const d = sql('SELECT id, rel, parent_id FROM dirs WHERE side=0 AND id=?').get(dir);
    if (!d) throw new RunError('NOT_FOUND');
    const base = `SELECT e.id, e.name, e.size, e.mtime_ms, e.state, e.reason, e.witness_id, d.rel FROM entries e JOIN dirs d ON d.id=e.dir_id
      WHERE e.side=0 AND e.id>? AND ${GROUPS[group]}`;
    const rows = d.parent_id === null
      ? sql(`${base} ORDER BY e.id LIMIT ?`).all(after, limit + 1)
      : sql(`${base} AND (d.id=? OR (d.rel>=? AND d.rel<?)) ORDER BY e.id LIMIT ?`).all(after, d.id, `${d.rel}\\`, `${d.rel}]`, limit + 1);
    const roots = JSON.parse(latest().roots);
    const out = rows.slice(0, limit).map((e) => {
      let witness = null;
      if (e.witness_id) {
        const w = sql('SELECT e.name, e.root_ix, d.rel FROM entries e JOIN dirs d ON d.id=e.dir_id WHERE e.id=?').get(e.witness_id);
        if (w) witness = `${roots.refs[w.root_ix].path[0]}:\\${joinName(w.rel, w.name)}`;
      }
      return { id: e.id, path: `${letter}:\\${joinName(e.rel, e.name)}`, size: e.size, mtime: e.mtime_ms, state: e.state, reason: e.reason, witness };
    });
    return { files: out, next: rows.length > limit ? out.at(-1).id : null };
  }

  function dirProblems(limit = -1) {
    const { letter } = needResult();
    return sql('SELECT rel, problem FROM dirs WHERE side=0 AND problem IS NOT NULL ORDER BY id LIMIT ?').all(limit)
      .map((d) => ({ path: `${letter}:\\${d.rel}`, code: d.problem }));
  }

  /** Folders in the reference that were skipped whole because they were renamed after a check. Those the user said won't be cleared are no longer listed */
  function skippedNow(run) {
    const open = new Set(places().filter((p) => !p.revoked).flatMap((p) => p.runIds));
    return JSON.parse(run.skipped).folders.filter((s) => open.has(s.runId));
  }

  function summary() {
    const { run } = needResult();
    const roots = JSON.parse(run.roots);
    const exts = extReport(sql(`SELECT ext, state, count(*) n FROM entries WHERE side=0 AND kind='file' GROUP BY ext, state`).all());
    const groups = sql(`SELECT state, CASE WHEN state='UNPROVEN' THEN reason END why, count(*) n, sum(size) b FROM entries
      WHERE side=0 AND state NOT IN ('HAS_COPY','ONLY_HERE','LINK','SYSTEM','JUNK') GROUP BY 1, 2 ORDER BY n DESC`).all()
      .map((g) => ({ code: g.why ? `${g.state}/${g.why}` : g.state, count: g.n, bytes: g.b }));
    const gaps = sql(`SELECT * FROM (SELECT root_ix, rel, '' name FROM dirs WHERE side=1 AND problem IS NOT NULL LIMIT 20)
      UNION ALL SELECT * FROM (SELECT e.root_ix, d.rel, e.name FROM entries e JOIN dirs d ON d.id=e.dir_id WHERE e.side=1 AND (e.kind='odd' OR e.hash_state IS NOT 'ok') LIMIT 20)`).all()
      .map((g) => `${roots.refs[g.root_ix].path[0]}:\\${g.name ? joinName(g.rel, g.name) : g.rel}`);
    const cloud = groups.find((g) => g.code === 'CLOUD_ONLY') ?? { count: 0, bytes: 0 };
    const asks = ['KEEP', 'UNSURE'].includes(run.verdict); // When everything has a copy, what was skipped doesn't change the result
    return { exts, groups, dirProblems: dirProblems(200), passed: asks ? JSON.parse(run.skipped).passed : [], skipped: asks ? skippedNow(run) : [], moved: asks ? movedGroups() : [], refGaps: { count: JSON.parse(run.totals).refGaps, samples: gaps }, cloud: { count: cloud.count, bytes: cloud.bytes } };
  }

  /**
   * Files in the reference that were called OK to clear before, grouped by the folder they are in now. Only the groups the user ticks are let through,
   * so each one has to say which folder it is, whether subfolders are included and how many files there are. The key carries the number of the latest check, so it no longer matches once the list changes.
   */
  function movedGroups() {
    const now_ = latest()?.id;
    const by = new Map();
    for (const m of sql('SELECT run_id, vol, min(sure) sure, dir, count(*) n FROM moved GROUP BY run_id, vol, dir ORDER BY dir').all()) {
      const k = JSON.stringify([m.run_id, m.vol]);
      if (!by.has(k)) by.set(k, { ...m, dirs: [] });
      by.get(k).dirs.push({ dir: m.dir, count: m.n });
    }
    return [...by.values()].flatMap((g) => {
      const run = sql('SELECT as_of, roots FROM runs WHERE id=?').get(g.run_id);
      const base = { runId: g.run_id, vol: g.vol, sure: g.sure === 1, date: run.as_of, was: JSON.parse(run.roots).cand.path };
      return gather(g.dirs, MOVED_MAX).map((x) => {
        const m = { ...base, ...x };
        const names = sql(`SELECT dir, name FROM moved WHERE run_id=? AND vol=? AND ${INSIDE} ORDER BY dir, name LIMIT 3`).all(m.runId, m.vol, ...insideOf(m))
          .map((r) => joinName(r.dir.slice(m.path.length).replace(/^\\/, ''), r.name));
        return { ...m, names, key: JSON.stringify([now_, m.runId, m.vol, m.deep, m.path, m.count]) };
      });
    });
  }

  function history() {
    return sql('SELECT * FROM runs ORDER BY id DESC LIMIT 20').all().map((r) => {
      const roots = JSON.parse(r.roots);
      const counts = r.totals ? JSON.parse(r.totals) : null;
      const fresh = freshness(r);
      // An expired one says what it was back then, not “expired”, or you couldn't tell which folders all had copies
      const title = r.status === 'concluded' && !fresh ? rowLabel({ mode: r.mode, verdict: r.verdict, fresh, counts }).label
        : headline({ mode: r.mode, status: r.status, verdict: r.verdict, fresh, counts, asOf: r.as_of, refGaps: 0, failCode: r.fail_code }).title;
      return {
        id: r.id, mode: r.mode, status: r.status, cand: roots.cand.path, refs: roots.refs.map((x) => x.path), at: r.as_of ?? r.started_at, title,
        promised: r.mode === 'clean' && r.status === 'concluded' && !r.revoked, revoked: r.revoked === 1,
      };
    });
  }

  return {
    makePlan, start, stop, view, tree, files, summary, dirProblems, history, revoke, keepMoved, promised, latest, needResult,
    get running() { return cur !== null; },
    /** Waits for the current check to end (used by tests and on exit) */
    async idle() { await cur?.done; },
  };
}
