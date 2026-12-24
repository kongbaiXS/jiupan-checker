// Random multi-step simulation: the user tidies folders (create, copy, rename, move, swap names), plugs and unplugs, changes drive letters and card readers, restarts the program, and answers every prompt truthfully.
// Every file the program ever called OK to clear is assumed to be deleted by the user sooner or later, wherever it has moved, unless it really is there when the user ticks “will stay here”.
// Saying “I won't clear all of it” doesn't promise to keep any single file.
// At any moment, deleting all of those files must not make any contents disappear from the whole PC.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createCopier } from '../src/copyout.mjs';
import { createWorld } from './fakes.mjs';

const SEED = Number(process.env.JPC_SEED ?? 20261223);
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const KINDS = [{ fs: 'NTFS', usn: true }, { fs: 'NTFS', usn: false }, { fs: 'exFAT', usn: false }, { fs: 'FAT32', usn: false }];
const NAMES = ['照片', '备份', '旧'];
const inside = (p, q) => p === q || p.startsWith(q.endsWith('\\') ? q : `${q}\\`);

async function round(i, tally) {
  const r = rng(SEED + i * 7919);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const letters = ['D', 'E', 'F', 'G'].slice(0, 1 + Math.floor(r() * 2.4));
  const w = createWorld({ drives: Object.fromEntries(letters.map((l, n) => [l, { ...pick(KINDS), diskNo: r() < 0.2 ? 1 : n + 1 }])) });
  const all = [...w.drives.values()];
  // On Windows, a file that replaces one of the same name within 15 seconds inherits its created time, a limit stated in the docs. Steps here are only milliseconds apart, so they are treated as if they were far apart: the created time stays as it was
  const born = new Map();
  w.patchStat = (_, st) => { const b = born.get(st.ino); if (b === undefined) born.set(st.ino, st.birthtimeNs); else st.birthtimeNs = b; };
  const log = [all.map((d) => `${d.letter}=${d.fs}${d.usn ? '+usn' : ''}`).join(' ')];
  const say = (s) => log.push(s);

  const seen = new Map(); // Contents never change, so reading each file once is enough
  const read = (p, st) => { const k = `${st.ino}|${st.size}|${st.mtimeNs}`; if (!seen.has(k)) seen.set(k, String(fs.readFileSync(p))); return seen.get(k); };

  /** Which folders and files the whole PC has now, including drives that aren't plugged in */
  function survey() {
    const dirs = []; const files = [];
    for (const d of all) {
      const go = (rel, depth) => {
        for (const e of fs.readdirSync(`${d.dir}${rel}`, { withFileTypes: true })) {
          const real = `${d.dir}${rel}\\${e.name}`; const shown = `${d.letter}:${rel}\\${e.name}`;
          const st = fs.lstatSync(real, { bigint: true }); const ino = String(st.ino);
          if (e.isDirectory()) { if (e.name !== '$RECYCLE.BIN' && !rel.startsWith('\\$RECYCLE.BIN')) dirs.push({ d, shown, real, ino, depth }); go(`${rel}\\${e.name}`, depth + 1); } else files.push({ d, shown, real, ino, data: read(real, st) });
        }
      };
      go('', 1);
    }
    return { dirs, files };
  }
  const ever = new Set(); // All contents that ever existed
  const promised = new Map(); // Files called OK to clear and not deleted yet: real ID -> where it was then
  const bad = (f) => promised.has(f.ino); // The user will delete it sooner or later
  const online = () => { const l = all.filter((d) => d.online); if (l.length) return l; all[0].online = true; return [all[0]]; };
  const free = (x, s) => !s.files.some((f) => bad(f) && inside(f.shown, x.shown));
  let serial = 0; const binned = [];

  function safe(what) {
    const left = new Set(survey().files.filter((f) => !bad(f)).map((f) => f.data));
    for (const c of ever) assert.ok(left.has(c), `${what}: every copy of “${c}” has been called OK to clear: ${survey().files.filter((f) => f.data === c).map((f) => f.shown)}`);
  }

  let app; let copier;
  let trouble = null;
  const hooks = { beforeConclude: async () => {
    if (trouble === 'stop') { const e = app.engine; let n = Math.floor(r() * 3); const go = () => { if (n-- > 0) setImmediate(go); else e.stop(); }; go(); }
    if (trouble === 'full') app.db.exec(`PRAGMA max_page_count=${app.db.sql('PRAGMA page_count').get().page_count + Math.floor(r() * 3)}`);
  } };
  const boot = () => { app = w.boot({ hooks }); copier = createCopier({ db: app.db, helper: w.helper, volumes: app.volumes, pool: app.pool, engine: app.engine, now: w.now, io: w.io }); };
  boot();

  /** The user says it won't all be cleared. That doesn't mean every file inside will stay, so what gets deleted sooner or later doesn't change at all */
  function answer(x) {
    if (r() < 0.4) return false;
    app.engine.revoke(x.runId);
    tally.revoked++; say(`clicked “I won't clear all of it” ${x.path}`);
    return true;
  }

  function trap(s, on) {
    const l = s.files.filter((f) => f.d.online && bad(f)); if (!l.length) return null;
    const f = pick(l); const holders = on.filter((x) => s.files.some((g) => g.data === f.data && !bad(g) && inside(g.shown, x.shown) && !inside(f.shown, x.shown)));
    return holders.length ? { cand: pick(holders), refs: [r() < 0.5 ? `${f.d.letter}:\\` : f.shown.slice(0, Math.max(3, f.shown.lastIndexOf('\\')))] } : null;
  }

  const act = {
    make() {
      const d = pick(online()); const s = survey();
      const dir = `${pick([`${d.letter}:`, ...s.dirs.filter((x) => x.d === d && x.depth < 3 && free(x, s)).map((x) => x.shown)])}\\${pick(NAMES)}`;
      if (w.exists(dir)) return;
      for (let k = 0; k < 1 + Math.floor(r() * 2); k++) { const data = ever.size && r() < 0.6 ? pick([...ever]) : `内容${ever.size}`; w.write(`${dir}\\f${++serial}`, data); ever.add(data); }
      say(`create ${dir}`);
    },
    copy() {
      const s = survey(); const from = s.dirs.filter((x) => x.d.online && x.depth <= 3); if (!from.length) return;
      const a = pick(from); const to = `${pick(online()).letter}:\\${pick(NAMES)}${r() < 0.5 ? '' : ++serial}`;
      if (w.exists(to)) return;
      fs.cpSync(a.real, w.path(to).slice(4), { recursive: true });
      say(`copy ${a.shown} -> ${to}`);
    },
    shift() { // Rename, or drag elsewhere on the same drive; happens to files and folders alike
      const s = survey(); const from = [...s.dirs, ...(r() < 0.3 ? s.files : [])].filter((x) => x.d.online); if (!from.length) return;
      const a = pick(from); const up = a.shown.slice(0, a.shown.lastIndexOf('\\'));
      const into = r() < 0.5 ? up : pick([`${a.d.letter}:`, ...s.dirs.filter((x) => x.d === a.d && x.depth < 4 && !inside(x.shown, a.shown)).map((x) => x.shown)]);
      const to = `${into}\\${into === up || r() < 0.2 ? `${pick(NAMES)}${r() < 0.5 ? '' : ++serial}` : a.shown.slice(up.length + 1)}`;
      if (w.exists(to)) return;
      fs.renameSync(w.path(a.shown), w.path(to));
      say(`move ${a.shown} -> ${to}`);
    },
    swap() {
      const l = survey().dirs.filter((x) => x.d.online); if (l.length < 2) return;
      const a = pick(l); const others = l.filter((x) => x.d === a.d && !inside(x.shown, a.shown) && !inside(a.shown, x.shown)); if (!others.length) return;
      const b = pick(others); const aside = `${a.shown}_旧${++serial}`;
      fs.renameSync(w.path(a.shown), w.path(aside)); fs.renameSync(w.path(b.shown), w.path(a.shown));
      say(`${a.shown} -> ${aside}, ${b.shown} -> ${a.shown}`);
    },
    robo() { // robocopy: the created time is copied as well
      const s = survey(); const from = s.dirs.filter((x) => x.d.online && x.depth <= 2); if (!from.length) return;
      const a = pick(from); const to = `${(r() < 0.7 ? a.d : pick(online())).letter}:\\${pick(NAMES)}${++serial}`;
      try { execFileSync('robocopy.exe', [a.real, w.path(to).slice(4), '/E'], { stdio: 'ignore' }); } catch (e) { if (e.status >= 8) throw e; }
      say(`robocopy ${a.shown} -> ${to}`);
    },
    cpfile() { // Copies one file to another folder, or back to a name that was just vacated
      const s = survey(); const from = s.files.filter((x) => x.d.online && !x.shown.includes('$RECYCLE')); const dirs = s.dirs.filter((x) => x.d.online); if (!from.length || !dirs.length) return;
      const a = pick(from); const to = `${pick(dirs).shown}\\${a.shown.slice(a.shown.lastIndexOf('\\') + 1)}`;
      if (w.exists(to)) return;
      fs.copyFileSync(w.path(a.shown), w.path(to)); say(`copy file ${a.shown} -> ${to}`);
    },
    trade() { // Two files with the same name trade places, via a third folder
      const s = survey(); const f = s.files.filter((x) => x.d.online && !x.shown.includes('$RECYCLE')); if (!f.length) return;
      const a = pick(f); const nm = a.shown.slice(a.shown.lastIndexOf('\\')); const twins = f.filter((x) => x.d === a.d && x !== a && x.shown.endsWith(nm)); if (!twins.length) return;
      const b = pick(twins); const aside = `${a.d.letter}:\\待删${++serial}`; fs.mkdirSync(w.path(aside));
      fs.renameSync(w.path(a.shown), w.path(aside + nm)); fs.renameSync(w.path(b.shown), w.path(a.shown)); say(`${a.shown} -> ${aside}${nm}, ${b.shown} -> ${a.shown}`);
    },
    link() { // NTFS hard link
      const s = survey(); const f = s.files.filter((x) => x.d.online && x.d.fs === 'NTFS' && !x.shown.includes('$RECYCLE')); if (!f.length) return;
      const a = pick(f); const dirs = s.dirs.filter((x) => x.d === a.d); if (!dirs.length) return;
      const to = `${pick(dirs).shown}\\f${++serial}`; fs.linkSync(w.path(a.shown), w.path(to)); say(`hard link ${a.shown} = ${to}`);
    },
    bin() { // Goes into the recycle bin and may be restored later
      const s = survey(); const l = s.dirs.filter((x) => x.d.online && s.files.some((f) => inside(f.shown, x.shown)) && s.files.every((f) => !inside(f.shown, x.shown) || bad(f))); if (!l.length) return;
      const a = pick(l); const b = `${a.d.letter}:\\$RECYCLE.BIN\\$R${++serial}`; fs.mkdirSync(w.path(`${a.d.letter}:\\$RECYCLE.BIN`), { recursive: true });
      fs.renameSync(w.path(a.shown), w.path(b)); binned.push({ d: a.d, name: b.slice(2), rel: a.shown.slice(2) }); say(`into the recycle bin ${a.shown}`);
    },
    unbin() {
      const k = binned.findIndex((x) => x.d.online); if (k < 0) return; const [b] = binned.splice(k, 1);
      const from = `${b.d.letter}:${b.name}`; const to = `${b.d.letter}:${b.rel}`; if (!w.exists(from) || w.exists(to)) return;
      w.mkdir(to.slice(0, to.lastIndexOf('\\') + 1)); fs.renameSync(w.path(from), w.path(to)); say(`restored from the recycle bin ${to}`);
    },
    async plug() { const d = pick(all); d.online = !d.online; say(`${d.online ? 'plug in' : 'unplug'} ${d.letter}:`); await app.volumes.tick(); },
    async letter() {
      const d = pick(all); const o = r() < 0.4 ? pick(all) : d; const [a, b] = [d.letter, o.letter];
      d.online = false; o.online = false; await app.volumes.tick();
      if (o !== d) { d.letter = b; o.letter = a; w.drives.set(b, d); w.drives.set(a, o); say(`${a}: and ${b}: swap`); }
      else { const l = pick(['H', 'I', 'J', 'D', 'E', 'F', 'G'].filter((x) => !w.drives.has(x))); const other = d.fs !== 'NTFS' && r() < 0.5; w.reletter(a, l, other ? `Volume{reader-${++serial}}` : null); say(`${a}: becomes ${l}:${other ? ', in another card reader' : ''}`); }
      d.online = true; o.online = true;
    },
    async restart() { await app.close(); boot(); say('restart the program'); },
    empty() { // Clears part of it, as the program said
      const gone = survey().files.filter((f) => f.d.online && bad(f) && r() < 0.5);
      for (const f of gone) { fs.rmSync(f.real); tally.deleted++; }
      if (gone.length) say(`deleted ${gone.map((f) => f.shown)}`);
    },
    async check(again = null) {
      const s = survey(); const on = s.dirs.filter((x) => x.d.online); if (!on.length) return;
      const roots = online().map((d) => ({ d, shown: `${d.letter}:\\` }));
      // Three times in ten, ask the most dangerous question: whether the copy that is still kept can be cleared, against a drive that holds files due to be deleted
      const risky = again || r() > 0.3 ? null : trap(s, on);
      const cand = again?.cand ?? risky?.cand ?? (r() < 0.12 ? pick(roots) : pick(on));
      const data = new Set(s.files.filter((f) => inside(f.shown, cand.shown)).map((f) => f.data));
      const likely = on.filter((x) => !inside(x.shown, cand.shown) && s.files.some((f) => data.has(f.data) && inside(f.shown, x.shown)));
      const refs = again?.refs ?? risky?.refs ?? [...new Set(Array.from({ length: 1 + Math.floor(r() * 2) }, () => pick(r() < 0.45 ? roots : likely.length && r() < 0.7 ? likely : on).shown))];
      const mode = r() < 0.15 ? 'backup' : 'clean';
      let plan;
      for (let n = 0; ; n++) {
        assert.ok(n < 12, `the prompts never end: ${plan?.problems.map((p) => `${p.code} ${p.path}`)}`);
        plan = await app.engine.makePlan({ mode, cand: cand.shown, refs });
        const ask = [...plan.problems, ...plan.notices].filter((x) => x.runId && (plan.problems.includes(x) || r() < 0.2));
        if (!ask.some(answer)) break;
      }
      if (!plan.ok) { tally.blocked++; return; }
      trouble = r() < 0.12 ? pick(['stop', 'full']) : null;
      app.engine.start(plan);
      if (r() < 0.3) { // The user keeps tidying while the check runs
        let n = 1 + Math.floor(r() * 60); let busy = false;
        w.onCall = () => { if (busy || --n !== 0) return; busy = true; try { act[pick(['shift', 'shift', 'copy', 'swap'])](); } catch (e) { if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e; } finally { busy = false; } };
      }
      await app.engine.idle(); w.onCall = null; if (trouble === 'full') app.db.exec('PRAGMA max_page_count=1000000'); if (trouble) { tally.trouble = (tally.trouble ?? 0) + 1; say(`(while adding up: ${trouble})`); } trouble = null;
      const { view } = app.result();
      tally.checks++;
      say(`check ${mode} ${cand.shown} against ${refs.join(' + ')} -> ${view.verdict ?? view.status}`);
      if (view.status !== 'concluded') return;
      if (mode === 'clean') {
        for (const e of app.db.sql(`SELECT ident, state FROM entries WHERE side=0 AND kind='file'`).all()) {
          const ino = e.ident.split('|')[1];
          if (e.state === 'HAS_COPY') { promised.set(ino, cand.shown); tally.promised++; } else promised.delete(ino); // Now it is said not to be clearable, so it won't be cleared
        }
        safe(`check ${cand.shown} `);
      }
      const sum = app.engine.summary();
      for (const x of sum.skipped) { tally.skipped = (tally.skipped ?? 0) + 1; answer(x); }
      const at = (m) => survey().files.filter((f) => (m.deep ? inside(f.shown, m.path) : f.shown.slice(0, Math.max(3, f.shown.lastIndexOf('\\'))) === m.path));
      const listed = sum.moved.map((m) => [m, new Set(at(m).filter((f) => promised.has(f.ino)).map((f) => f.ino))]);
      const ticked = [];
      if (listed.length && r() < 0.3) for (let n = 1 + Math.floor(r() * 3); n > 0; n--) act[pick(['shift', 'shift', 'swap', 'trade', 'cpfile'])](); // After reading the list, tidy first and only then come back to tick
      for (const [m, inos] of listed) { // Ticking only means keeping the listed files that are still there at this point
        tally.moved++;
        if (r() >= 0.3) continue;
        for (const f of at(m)) if (inos.has(f.ino)) promised.delete(f.ino);
        ticked.push(m); tally.ticked = (tally.ticked ?? 0) + 1;
      }
      if (ticked.length) { app.engine.keepMoved(ticked.map((m) => m.key)); say(`ticked as kept ${ticked.map((m) => `${m.path}${m.deep ? ' (with subfolders)' : ''}`)}`); }
      if (!again && view.verdict === 'KEEP' && r() < 0.3) {
        const p = await copier.plan({ dest: pick(online().map((d) => `${d.letter}:\\`)) });
        if (!p.ok) return;
        copier.start(p.copyId); await copier.idle(); const v = copier.view(); tally.copies++;
        say(`copied out -> ${v.destPath}: ${v.title}`);
        if (v.done > 0) await act.check({ cand, refs: v.covered ? refs : [...refs, v.destPath] });
      }
    },
  };
  /** The user really keeps everything in the reference, and truthfully answers “won't clear it” and “will stay here” every time. Good copies must be recognised in the end */
  async function insist() {
    const s = survey(); const on = s.dirs.filter((x) => x.d.online); if (!on.length) return;
    const cand = pick(on); const roots = online().map((d) => ({ d, shown: `${d.letter}:\\` }));
    const data = new Set(s.files.filter((f) => inside(f.shown, cand.shown)).map((f) => f.data));
    const likely = on.filter((x) => !inside(x.shown, cand.shown) && !inside(cand.shown, x.shown) && s.files.some((f) => data.has(f.data) && inside(f.shown, x.shown)));
    const ref = r() < 0.4 || !likely.length ? pick(roots) : pick(likely);
    let asked = 0; let v = null; const why = [];
    for (let n = 0; ; n++) {
      if (n >= 25) assert.fail(`the questions never end: ${why.join(' / ')}`);
      const plan = await app.engine.makePlan({ mode: 'clean', cand: cand.shown, refs: [ref.shown] });
      const q = [...plan.problems, ...plan.notices].find((x) => x.runId);
      if (q) { app.engine.revoke(q.runId); asked++; why.push(`${q.code} ${q.path}`); continue; }
      if (!plan.ok) return;
      app.engine.start(plan); await app.engine.idle(); v = app.result();
      if (v.view.status !== 'concluded') assert.fail('no result ' + v.view.detail);
      const { moved, skipped } = app.engine.summary();
      if (!moved.length && !skipped.length) break;
      for (const x of skipped) app.engine.revoke(x.runId);
      if (moved.length) app.engine.keepMoved(moved.map((m) => m.key));
      asked++; why.push(`moved ${moved.map((m) => m.path)} skipped ${skipped.map((m) => m.path)}`);
    }
    tally.insist = (tally.insist ?? 0) + 1; tally.maxAsked = Math.max(tally.maxAsked ?? 0, asked);
    const t = survey();
    for (const [name, state] of Object.entries(v.states)) {
      const f = t.files.find((x) => x.shown === `${cand.d.letter}:\\${name}`); if (!f) continue;
      const good = t.files.filter((g) => g.data === f.data && g.ino !== f.ino && inside(g.shown, ref.shown) && !inside(g.shown, cand.shown) && !g.shown.includes('$RECYCLE'));
      if (good.length) { tally.wanted = (tally.wanted ?? 0) + 1; assert.equal(state, 'HAS_COPY', `a real copy is never recognised: ${f.shown}, copies ${good.map((g) => g.shown)}, reference ${ref.shown}, asked ${why.join(' / ')}`); }
    }
  }
  const deck = Object.entries({ make: 5, copy: 4, shift: 32, swap: 10, robo: 3, cpfile: 6, trade: 5, link: 4, bin: 4, unbin: 4, plug: 4, letter: 6, restart: 3, empty: 4, check: 60 }).flatMap(([k, n]) => Array(n).fill(k));
  try {
    act.make(); act.make(); act.copy(); act.copy(); act.copy();
    for (let k = 0; k < Number(process.env.STEPS ?? 30); k++) await act[pick(deck)]();
    await insist(); await insist();
    await app.close();
  } catch (e) {
    throw new Error(`round ${i} (JPC_SEED=${SEED})\n${log.join('\n')}\n${e.message}`, { cause: e });
  } finally { w.cleanup(); }
}

export { round };

/** Split into parts for different processes to run at the same time */
export async function lives(from, to) {
  const tally = { checks: 0, promised: 0, moved: 0, revoked: 0, blocked: 0, deleted: 0, copies: 0 };
  let next = from;
  await Promise.all(Array.from({ length: 3 }, async () => { while (next < to) await round(next++, tally); }));
  console.log(tally);
  assert.ok(tally.promised > 40 && tally.moved > 5, `too few samples: ${JSON.stringify(tally)}`);
}
