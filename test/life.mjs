// 随机多步模拟：用户整理文件夹（新建、复制、改名、挪动、互换名字），插拔、换盘符、换读卡器、重启程序，照实回答提示。
// 凡是程序说过「可以清空」的文件，不管后来挪到哪里，都假定用户迟早会删，除非他勾选「会留在这里」时它确实在那里。
// 说「不会整个清空它」不代表保留任何一个文件。
// 任何时候，把这些文件全部删掉，都不能让任何内容从整台电脑上消失。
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
  // Windows 会让 15 秒内顶替同名文件的那个沿用旧的创建时间，这是说明里写明的限制。这里每步只隔几毫秒，所以按隔得久来算：创建时间不变
  const born = new Map();
  w.patchStat = (_, st) => { const b = born.get(st.ino); if (b === undefined) born.set(st.ino, st.birthtimeNs); else st.birthtimeNs = b; };
  const log = [all.map((d) => `${d.letter}=${d.fs}${d.usn ? '+usn' : ''}`).join(' ')];
  const say = (s) => log.push(s);

  const seen = new Map(); // 内容从不改动，每个文件读一次就够
  const read = (p, st) => { const k = `${st.ino}|${st.size}|${st.mtimeNs}`; if (!seen.has(k)) seen.set(k, String(fs.readFileSync(p))); return seen.get(k); };

  /** 整台电脑（包括没插着的盘）现在有哪些文件夹和文件 */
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
  const ever = new Set(); // 出现过的全部内容
  const promised = new Map(); // 说过可以清空、还没删的文件：真实编号 -> 当时的位置
  const bad = (f) => promised.has(f.ino); // 用户迟早会删
  const online = () => { const l = all.filter((d) => d.online); if (l.length) return l; all[0].online = true; return [all[0]]; };
  const free = (x, s) => !s.files.some((f) => bad(f) && inside(f.shown, x.shown));
  let serial = 0; const binned = [];

  function safe(what) {
    const left = new Set(survey().files.filter((f) => !bad(f)).map((f) => f.data));
    for (const c of ever) assert.ok(left.has(c), `${what}后，「${c}」的每一份都被说过可以清空：${survey().files.filter((f) => f.data === c).map((f) => f.shown)}`);
  }

  let app; let copier;
  let trouble = null;
  const hooks = { beforeConclude: async () => {
    if (trouble === 'stop') { const e = app.engine; let n = Math.floor(r() * 3); const go = () => { if (n-- > 0) setImmediate(go); else e.stop(); }; go(); }
    if (trouble === 'full') app.db.exec(`PRAGMA max_page_count=${app.db.sql('PRAGMA page_count').get().page_count + Math.floor(r() * 3)}`);
  } };
  const boot = () => { app = w.boot({ hooks }); copier = createCopier({ db: app.db, helper: w.helper, volumes: app.volumes, pool: app.pool, engine: app.engine, now: w.now, io: w.io }); };
  boot();

  /** 用户说不会整个清空它。这不等于里面的文件都会留着，所以谁迟早会删一点都不变 */
  function answer(x) {
    if (r() < 0.4) return false;
    app.engine.revoke(x.runId);
    tally.revoked++; say(`点「不会整个清空它」 ${x.path}`);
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
      say(`新建 ${dir}`);
    },
    copy() {
      const s = survey(); const from = s.dirs.filter((x) => x.d.online && x.depth <= 3); if (!from.length) return;
      const a = pick(from); const to = `${pick(online()).letter}:\\${pick(NAMES)}${r() < 0.5 ? '' : ++serial}`;
      if (w.exists(to)) return;
      fs.cpSync(a.real, w.path(to).slice(4), { recursive: true });
      say(`复制 ${a.shown} -> ${to}`);
    },
    shift() { // 改名，或拖到同一块盘的别处；文件和文件夹都会
      const s = survey(); const from = [...s.dirs, ...(r() < 0.3 ? s.files : [])].filter((x) => x.d.online); if (!from.length) return;
      const a = pick(from); const up = a.shown.slice(0, a.shown.lastIndexOf('\\'));
      const into = r() < 0.5 ? up : pick([`${a.d.letter}:`, ...s.dirs.filter((x) => x.d === a.d && x.depth < 4 && !inside(x.shown, a.shown)).map((x) => x.shown)]);
      const to = `${into}\\${into === up || r() < 0.2 ? `${pick(NAMES)}${r() < 0.5 ? '' : ++serial}` : a.shown.slice(up.length + 1)}`;
      if (w.exists(to)) return;
      fs.renameSync(w.path(a.shown), w.path(to));
      say(`挪动 ${a.shown} -> ${to}`);
    },
    swap() {
      const l = survey().dirs.filter((x) => x.d.online); if (l.length < 2) return;
      const a = pick(l); const others = l.filter((x) => x.d === a.d && !inside(x.shown, a.shown) && !inside(a.shown, x.shown)); if (!others.length) return;
      const b = pick(others); const aside = `${a.shown}_旧${++serial}`;
      fs.renameSync(w.path(a.shown), w.path(aside)); fs.renameSync(w.path(b.shown), w.path(a.shown));
      say(`${a.shown} -> ${aside}，${b.shown} -> ${a.shown}`);
    },
    robo() { // robocopy：创建时间也一起复制
      const s = survey(); const from = s.dirs.filter((x) => x.d.online && x.depth <= 2); if (!from.length) return;
      const a = pick(from); const to = `${(r() < 0.7 ? a.d : pick(online())).letter}:\\${pick(NAMES)}${++serial}`;
      try { execFileSync('robocopy.exe', [a.real, w.path(to).slice(4), '/E'], { stdio: 'ignore' }); } catch (e) { if (e.status >= 8) throw e; }
      say(`robocopy ${a.shown} -> ${to}`);
    },
    cpfile() { // 复制单个文件到别的文件夹，或复制回刚空出来的名字
      const s = survey(); const from = s.files.filter((x) => x.d.online && !x.shown.includes('$RECYCLE')); const dirs = s.dirs.filter((x) => x.d.online); if (!from.length || !dirs.length) return;
      const a = pick(from); const to = `${pick(dirs).shown}\\${a.shown.slice(a.shown.lastIndexOf('\\') + 1)}`;
      if (w.exists(to)) return;
      fs.copyFileSync(w.path(a.shown), w.path(to)); say(`复制文件 ${a.shown} -> ${to}`);
    },
    trade() { // 同名的两个文件互换位置（经过第三个文件夹）
      const s = survey(); const f = s.files.filter((x) => x.d.online && !x.shown.includes('$RECYCLE')); if (!f.length) return;
      const a = pick(f); const nm = a.shown.slice(a.shown.lastIndexOf('\\')); const twins = f.filter((x) => x.d === a.d && x !== a && x.shown.endsWith(nm)); if (!twins.length) return;
      const b = pick(twins); const aside = `${a.d.letter}:\\待删${++serial}`; fs.mkdirSync(w.path(aside));
      fs.renameSync(w.path(a.shown), w.path(aside + nm)); fs.renameSync(w.path(b.shown), w.path(a.shown)); say(`${a.shown} -> ${aside}${nm}，${b.shown} -> ${a.shown}`);
    },
    link() { // NTFS 硬链接
      const s = survey(); const f = s.files.filter((x) => x.d.online && x.d.fs === 'NTFS' && !x.shown.includes('$RECYCLE')); if (!f.length) return;
      const a = pick(f); const dirs = s.dirs.filter((x) => x.d === a.d); if (!dirs.length) return;
      const to = `${pick(dirs).shown}\\f${++serial}`; fs.linkSync(w.path(a.shown), w.path(to)); say(`硬链接 ${a.shown} = ${to}`);
    },
    bin() { // 扔进回收站，以后可能还原
      const s = survey(); const l = s.dirs.filter((x) => x.d.online && s.files.some((f) => inside(f.shown, x.shown)) && s.files.every((f) => !inside(f.shown, x.shown) || bad(f))); if (!l.length) return;
      const a = pick(l); const b = `${a.d.letter}:\\$RECYCLE.BIN\\$R${++serial}`; fs.mkdirSync(w.path(`${a.d.letter}:\\$RECYCLE.BIN`), { recursive: true });
      fs.renameSync(w.path(a.shown), w.path(b)); binned.push({ d: a.d, name: b.slice(2), rel: a.shown.slice(2) }); say(`扔进回收站 ${a.shown}`);
    },
    unbin() {
      const k = binned.findIndex((x) => x.d.online); if (k < 0) return; const [b] = binned.splice(k, 1);
      const from = `${b.d.letter}:${b.name}`; const to = `${b.d.letter}:${b.rel}`; if (!w.exists(from) || w.exists(to)) return;
      w.mkdir(to.slice(0, to.lastIndexOf('\\') + 1)); fs.renameSync(w.path(from), w.path(to)); say(`从回收站还原 ${to}`);
    },
    async plug() { const d = pick(all); d.online = !d.online; say(`${d.online ? '插上' : '拔掉'} ${d.letter}:`); await app.volumes.tick(); },
    async letter() {
      const d = pick(all); const o = r() < 0.4 ? pick(all) : d; const [a, b] = [d.letter, o.letter];
      d.online = false; o.online = false; await app.volumes.tick();
      if (o !== d) { d.letter = b; o.letter = a; w.drives.set(b, d); w.drives.set(a, o); say(`${a}: 和 ${b}: 对调`); }
      else { const l = pick(['H', 'I', 'J', 'D', 'E', 'F', 'G'].filter((x) => !w.drives.has(x))); const other = d.fs !== 'NTFS' && r() < 0.5; w.reletter(a, l, other ? `Volume{reader-${++serial}}` : null); say(`${a}: 变成 ${l}:${other ? '，换了读卡器' : ''}`); }
      d.online = true; o.online = true;
    },
    async restart() { await app.close(); boot(); say('重启程序'); },
    empty() { // 照说的清空一部分
      const gone = survey().files.filter((f) => f.d.online && bad(f) && r() < 0.5);
      for (const f of gone) { fs.rmSync(f.real); tally.deleted++; }
      if (gone.length) say(`删掉 ${gone.map((f) => f.shown)}`);
    },
    async check(again = null) {
      const s = survey(); const on = s.dirs.filter((x) => x.d.online); if (!on.length) return;
      const roots = online().map((d) => ({ d, shown: `${d.letter}:\\` }));
      // 三成的时候专挑最危险的问法：还留着的那份，对着放着待删文件的盘问「能不能清空」
      const risky = again || r() > 0.3 ? null : trap(s, on);
      const cand = again?.cand ?? risky?.cand ?? (r() < 0.12 ? pick(roots) : pick(on));
      const data = new Set(s.files.filter((f) => inside(f.shown, cand.shown)).map((f) => f.data));
      const likely = on.filter((x) => !inside(x.shown, cand.shown) && s.files.some((f) => data.has(f.data) && inside(f.shown, x.shown)));
      const refs = again?.refs ?? risky?.refs ?? [...new Set(Array.from({ length: 1 + Math.floor(r() * 2) }, () => pick(r() < 0.45 ? roots : likely.length && r() < 0.7 ? likely : on).shown))];
      const mode = r() < 0.15 ? 'backup' : 'clean';
      let plan;
      for (let n = 0; ; n++) {
        assert.ok(n < 12, `提示点不完：${plan?.problems.map((p) => `${p.code} ${p.path}`)}`);
        plan = await app.engine.makePlan({ mode, cand: cand.shown, refs });
        const ask = [...plan.problems, ...plan.notices].filter((x) => x.runId && (plan.problems.includes(x) || r() < 0.2));
        if (!ask.some(answer)) break;
      }
      if (!plan.ok) { tally.blocked++; return; }
      trouble = r() < 0.12 ? pick(['stop', 'full']) : null;
      app.engine.start(plan);
      if (r() < 0.3) { // 核对的同时，用户还在整理
        let n = 1 + Math.floor(r() * 60); let busy = false;
        w.onCall = () => { if (busy || --n !== 0) return; busy = true; try { act[pick(['shift', 'shift', 'copy', 'swap'])](); } catch (e) { if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e; } finally { busy = false; } };
      }
      await app.engine.idle(); w.onCall = null; if (trouble === 'full') app.db.exec('PRAGMA max_page_count=1000000'); if (trouble) { tally.trouble = (tally.trouble ?? 0) + 1; say(`（汇总时 ${trouble}）`); } trouble = null;
      const { view } = app.result();
      tally.checks++;
      say(`核对 ${mode} ${cand.shown} 对 ${refs.join(' + ')} -> ${view.verdict ?? view.status}`);
      if (view.status !== 'concluded') return;
      if (mode === 'clean') {
        for (const e of app.db.sql(`SELECT ident, state FROM entries WHERE side=0 AND kind='file'`).all()) {
          const ino = e.ident.split('|')[1];
          if (e.state === 'HAS_COPY') { promised.set(ino, cand.shown); tally.promised++; } else promised.delete(ino); // 现在说不能清的，就不清
        }
        safe(`核对 ${cand.shown} `);
      }
      const sum = app.engine.summary();
      for (const x of sum.skipped) { tally.skipped = (tally.skipped ?? 0) + 1; answer(x); }
      const at = (m) => survey().files.filter((f) => (m.deep ? inside(f.shown, m.path) : f.shown.slice(0, Math.max(3, f.shown.lastIndexOf('\\'))) === m.path));
      const listed = sum.moved.map((m) => [m, new Set(at(m).filter((f) => promised.has(f.ino)).map((f) => f.ino))]);
      const ticked = [];
      if (listed.length && r() < 0.3) for (let n = 1 + Math.floor(r() * 3); n > 0; n--) act[pick(['shift', 'shift', 'swap', 'trade', 'cpfile'])](); // 看完清单先去整理，再回来勾选
      for (const [m, inos] of listed) { // 勾选只表示留下列出来的、这时还在那里的文件
        tally.moved++;
        if (r() >= 0.3) continue;
        for (const f of at(m)) if (inos.has(f.ino)) promised.delete(f.ino);
        ticked.push(m); tally.ticked = (tally.ticked ?? 0) + 1;
      }
      if (ticked.length) { app.engine.keepMoved(ticked.map((m) => m.key)); say(`勾选「会保留」 ${ticked.map((m) => `${m.path}${m.deep ? '（含子文件夹）' : ''}`)}`); }
      if (!again && view.verdict === 'KEEP' && r() < 0.3) {
        const p = await copier.plan({ dest: pick(online().map((d) => `${d.letter}:\\`)) });
        if (!p.ok) return;
        copier.start(p.copyId); await copier.idle(); const v = copier.view(); tally.copies++;
        say(`复制出来 -> ${v.destPath}：${v.title}`);
        if (v.done > 0) await act.check({ cand, refs: v.covered ? refs : [...refs, v.destPath] });
      }
    },
  };
  /** 用户真的要留下参照里的全部内容，每个问题都照实答「不会清空」「会留在这里」。好的副本最后必须被承认 */
  async function insist() {
    const s = survey(); const on = s.dirs.filter((x) => x.d.online); if (!on.length) return;
    const cand = pick(on); const roots = online().map((d) => ({ d, shown: `${d.letter}:\\` }));
    const data = new Set(s.files.filter((f) => inside(f.shown, cand.shown)).map((f) => f.data));
    const likely = on.filter((x) => !inside(x.shown, cand.shown) && !inside(cand.shown, x.shown) && s.files.some((f) => data.has(f.data) && inside(f.shown, x.shown)));
    const ref = r() < 0.4 || !likely.length ? pick(roots) : pick(likely);
    let asked = 0; let v = null; const why = [];
    for (let n = 0; ; n++) {
      if (n >= 25) assert.fail(`问个没完：${why.join(' / ')}`);
      const plan = await app.engine.makePlan({ mode: 'clean', cand: cand.shown, refs: [ref.shown] });
      const q = [...plan.problems, ...plan.notices].find((x) => x.runId);
      if (q) { app.engine.revoke(q.runId); asked++; why.push(`${q.code} ${q.path}`); continue; }
      if (!plan.ok) return;
      app.engine.start(plan); await app.engine.idle(); v = app.result();
      if (v.view.status !== 'concluded') assert.fail('没有结论 ' + v.view.detail);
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
      if (good.length) { tally.wanted = (tally.wanted ?? 0) + 1; assert.equal(state, 'HAS_COPY', `真正的副本一直不被承认：${f.shown}，副本 ${good.map((g) => g.shown)}，参照 ${ref.shown}，问过 ${why.join(' / ')}`); }
    }
  }
  const deck = Object.entries({ make: 5, copy: 4, shift: 32, swap: 10, robo: 3, cpfile: 6, trade: 5, link: 4, bin: 4, unbin: 4, plug: 4, letter: 6, restart: 3, empty: 4, check: 60 }).flatMap(([k, n]) => Array(n).fill(k));
  try {
    act.make(); act.make(); act.copy(); act.copy(); act.copy();
    for (let k = 0; k < Number(process.env.STEPS ?? 30); k++) await act[pick(deck)]();
    await insist(); await insist();
    await app.close();
  } catch (e) {
    throw new Error(`第 ${i} 轮（JPC_SEED=${SEED}）\n${log.join('\n')}\n${e.message}`, { cause: e });
  } finally { w.cleanup(); }
}

export { round };

/** 分成几份给不同进程同时跑 */
export async function lives(from, to) {
  const tally = { checks: 0, promised: 0, moved: 0, revoked: 0, blocked: 0, deleted: 0, copies: 0 };
  let next = from;
  await Promise.all(Array.from({ length: 3 }, async () => { while (next < to) await round(next++, tally); }));
  console.log(tally);
  assert.ok(tally.promised > 40 && tally.moved > 5, `样本太少：${JSON.stringify(tally)}`);
}
