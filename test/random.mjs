// 38 随机真删测试：真的删掉每个「可以清空」的文件夹，再确认删掉的每份内容仍能从参照读到。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createWorld } from './fakes.mjs';
import { listFiles, oracle } from './oracle.mjs';

const SEED = Number(process.env.JPC_SEED ?? 20261223);

function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

async function round(i, tally) {
  const r = rng(SEED + i * 7919);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const w = createWorld({ drives: { E: { usn: r() < 0.7 }, F: { usn: r() < 0.7 } } });
  const log = [];
  try {
    const contents = Array.from({ length: 6 }, (_, k) => `${'x'.repeat(1 + Math.floor(r() * 3))}${k % 3}`);
    const cand = 'E:\\old';
    const refs = pick([['F:\\lib'], ['F:\\lib', 'E:\\keep'], ['E:\\'], ['E:\\', 'F:\\lib'], ['F:\\lib\\p', 'F:\\lib']]);
    w.mkdir(cand); w.mkdir('F:\\lib\\p'); w.mkdir('E:\\keep');
    const dirs = ['', '\\a', '\\a\\b', '\\c', '\\c\\d', '\\c\\d\\e'];
    const place = (base, n) => { const p = `${base}${pick(dirs)}\\f${n}`; w.write(p, pick(contents)); return p; };
    const made = Array.from({ length: 2 + Math.floor(r() * 10) }, (_, k) => place(cand, k));
    const lib = Array.from({ length: Math.floor(r() * 22) }, (_, k) => place(pick(['F:\\lib', 'F:\\lib\\p', 'E:\\keep']), k));
    if (r() < 0.4) w.hardlink(pick(made), `E:\\keep\\hard${i}`);
    if (r() < 0.3) { try { w.junction(`F:\\lib\\jn`, cand); log.push('junction'); } catch { /* 已存在 */ } }
    if (r() < 0.3) { try { w.junction(`${cand}\\jn`, 'F:\\lib'); log.push('cand junction'); } catch { /* 已存在 */ } }
    if (r() < 0.2) w.write(`${cand}\\c\\desktop.ini`, 'ini');

    const calm = r() < 0.5; // 一半的轮次没有中途变动，结果必须和裁判完全一致
    const mutate = () => {
      if (calm || r() < 0.4) return;
      const p = pick([...made, ...lib]);
      const how = pick(['edit', 'sneaky', 'remove', 'add']);
      log.push(`${how} ${p}`);
      if (how === 'add') w.write(`${p}.new`, pick(contents));
      else if (!w.exists(p)) return;
      else if (how === 'remove') w.remove(p);
      else {
        const st = fs.statSync(w.path(p));
        const old = String(w.read(p));
        w.write(p, how === 'edit' ? pick(contents) : 'y'.repeat(old.length));
        if (how === 'sneaky') fs.utimesSync(w.path(p), st.atime, st.mtime);
      }
    };
    const app = w.boot({ hooks: { afterScan: mutate, afterRead: mutate, afterProve: mutate } });
    const res = await app.check({ cand, refs });
    assert.equal(res.view.status, 'concluded', JSON.stringify(res.view.detail));
    const real = (s) => w.path(s).replace(/^\\\\\?\\/, '');
    const truth = oracle(real(cand), refs.map(real));
    for (const [rel, state] of Object.entries(res.states)) {
      if (state !== 'HAS_COPY') continue;
      tally.copies++;
      assert.equal(truth.get(real(`E:\\${rel}`)), true, `${rel} 被判有副本，但裁判说没有`);
    }
    if (!log.some((l) => /^(edit|sneaky|remove|add)/.test(l))) {
      // 没有中途变动时，两边应该完全一致（有链接时不影响文件）
      for (const [p, has] of truth) {
        const rel = `old${p.slice(real(cand).length)}`;
        assert.equal(res.states[rel] === 'HAS_COPY', has, `${rel}: ${res.states[rel]} 裁判=${has}`);
        tally.exact++;
      }
    }
    const clear = Object.keys(res.dirs).filter((d) => res.dirs[d] === 'CLEAR').sort((a, b) => a.length - b.length);
    const tops = clear.filter((d) => !clear.some((o) => o !== d && d.startsWith(`${o}\\`)));
    for (const d of tops) {
      const before = listFiles(real(`E:\\${d}`));
      w.remove(`E:\\${d}`);
      const left = refs.flatMap((x) => listFiles(real(x)).filter((f) => !f.link));
      for (const f of before) {
        assert.ok(!f.link, '「可以清空」的文件夹里不该有链接');
        assert.ok(left.some((g) => g.data.equals(f.data)), `删掉 ${d} 后找不到 ${f.p} 的内容`);
        tally.deleted++;
      }
    }
    await app.close();
  } catch (e) {
    e.message = `第 ${i} 轮（JPC_SEED=${SEED}）${log.join('; ')}\n${e.message}`;
    throw e;
  } finally { w.cleanup(); }
}

/** 分成几份给不同进程同时跑 */
export async function rounds(from, to) {
  const tally = { copies: 0, exact: 0, deleted: 0 };
  let next = from;
  await Promise.all(Array.from({ length: 3 }, async () => { while (next < to) await round(next++, tally); }));
  console.log(tally);
  assert.ok(tally.copies > 50 && tally.exact > 50 && tally.deleted > 15, `样本太少：${JSON.stringify(tally)}`);
}
