import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { FILE_STATES, NOTE_STATES, VERDICTS, fileState, folderVerdict, isFresh, reusable, extReport } from '../src/rules.mjs';
import { headline, rowLabel } from '../src/texts.mjs';
import { withWorld, EF } from './fakes.mjs';

test('1 CLEAR appears only when everything has a copy (exhaustive)', () => {
  const states = [...FILE_STATES, 'FUTURE_STATE'];
  const pick = new Array(states.length).fill(0);
  let clear = 0;
  let checked = 0;
  // 0 to 2 of every state: 3^13 is about 1.59 million, times dirProblems 0/1
  for (;;) {
    let total = 0; let verified = 0; let only = 0; let notes = 0;
    for (let i = 0; i < states.length; i++) {
      total += pick[i];
      if (states[i] === 'HAS_COPY') verified += pick[i];
      else if (states[i] === 'ONLY_HERE') only += pick[i];
      else if (NOTE_STATES.includes(states[i])) notes += pick[i];
    }
    for (const dirProblems of [0, 1]) {
      checked++;
      const v = folderVerdict({ total, verified, only, notes, dirProblems }, true);
      const should = total > 0 && verified === total && dirProblems === 0;
      if ((v === 'CLEAR') !== should) assert.fail(`${pick} ${dirProblems} => ${v}`);
      if (v === 'CLEAR') clear++;
      if (v === 'EXCEPT' && total !== verified + notes) assert.fail('EXCEPT let something unconfirmed in');
    }
    let i = 0;
    while (i < pick.length && ++pick[i] === 3) pick[i++] = 0;
    if (i === pick.length) break;
  }
  assert.equal(clear, 2);
  assert.ok(checked > 3e6);
  assert.equal(folderVerdict({ total: 1, verified: 1, only: 0, notes: 0, dirProblems: 0 }, false), 'INCOMPLETE');
  assert.equal(folderVerdict({ total: 1, verified: 1, only: NaN, notes: 0, dirProblems: 0 }, true), 'UNSURE');
  assert.equal(folderVerdict({ total: 1, verified: 2, only: 0, notes: -1, dirProblems: 0 }, true), 'UNSURE');
});

test('1b HAS_COPY can be reached in only one way', () => {
  const vals = {
    kind: ['file', 'link', 'system', 'odd'], nameUnsafe: [false, true], recheck: [null, 'EDITED'], seen: [1, 2], attr: [null, 0x20, 0x400000, 0x1000],
    hashState: ['ok', 'none', 'cloud', 'no_attr', 'in_use', 'changed', 'unreadable', 'x'], sizeInRef: [true, false], refUnread: [true, false],
    matched: [true, false], proof: [null, 'ok', 'c_busy', 'c_changed', 'same_only', 'w_failed', 'x'],
  };
  let combos = [{ name: 'a', size: 1 }];
  for (const [k, vs] of Object.entries(vals)) combos = combos.flatMap((c) => vs.map((v) => ({ ...c, [k]: v })));
  for (const f of combos) {
    const s = fileState(f).state;
    assert.ok(FILE_STATES.includes(s));
    if (s === 'HAS_COPY') {
      assert.ok(f.kind === 'file' && !f.nameUnsafe && !f.recheck && f.seen === 2 && f.hashState === 'ok' && f.matched && f.proof === 'ok' && f.sizeInRef);
      assert.ok(f.attr === null || f.attr === 0x20);
    }
  }
});

test('2 the words “OK to clear” appear only when they should', () => {
  const base = { total: 3, verified: 3, only: 0, notes: 0, dirProblems: 0, sameDisk: 0, bytesOnly: 0 };
  for (const verdict of [...VERDICTS, 'WHAT', null]) for (const mode of ['clean', 'backup']) for (const fresh of [true, false]) for (const sameDisk of [0, 2]) for (const status of ['concluded', 'stopped', 'failed', 'running']) {
    const counts = { ...base, sameDisk, only: verdict === 'KEEP' ? 1 : 0, notes: verdict === 'EXCEPT' ? 1 : 0 };
    const h = headline({ mode, status, verdict, fresh, counts, asOf: 1, refGaps: 0 });
    const r = rowLabel({ mode, verdict, fresh, counts });
    const allowed = verdict === 'CLEAR' && mode === 'clean' && fresh;
    assert.equal(/OK to|safe to/i.test(h.title), allowed && status === 'concluded', `${verdict} ${mode} ${fresh} ${status}`);
    assert.equal(/OK to|safe to/i.test(r.label), allowed);
    if (h.tone === 'green') assert.ok(verdict === 'CLEAR' && fresh && status === 'concluded');
    if (r.tone === 'green') assert.ok(verdict === 'CLEAR' && fresh);
    if (allowed && sameDisk && status === 'concluded') assert.match(h.title, /don’t format or throw away this disk/);
  }
});

test('3 the database itself also rejects HAS_COPY without proof (including NULL)', async () => {
  await withWorld(EF, async (w) => {
    const { db } = w.boot();
    const good = { side: 0, kind: "'file'", sha: "x'00'", stamp: "'u:1'", proof: "'ok'", witness_id: 9, seen: 2, recheck: 'NULL' };
    let id = 0;
    const put = (o) => db.exec(`INSERT INTO entries(id,side,root_ix,dir_id,name,ext,kind,size,mtime_ms,ident,blocks,sha,stamp,proof,witness_id,seen,recheck,state)
      VALUES(${++id},${o.side},0,1,'n${id}','',${o.kind},1,1,'i',1,${o.sha},${o.stamp},${o.proof},${o.witness_id},${o.seen},${o.recheck},'HAS_COPY')`);
    put(good);
    for (const bad of [{ sha: 'NULL' }, { stamp: 'NULL' }, { proof: 'NULL' }, { proof: "'w_failed'" }, { witness_id: 'NULL' }, { seen: 1 }, { side: 1 }, { kind: "'link'" }, { recheck: "'NEW'" }]) {
      assert.throws(() => put({ ...good, ...bad }), /CHECK/, JSON.stringify(bad));
    }
    assert.ok(DatabaseSync);
  });
});

test('18a when fingerprints can be reused', () => {
  const H = 3600_000;
  const row = { ident: 'i', stamp: 'u:5', read_at: 100 * H };
  const ask = (o) => reusable({ ...row, ...o.row }, { ident: 'i', stamp: 'u:5', side: 1, now: 101 * H, ...o });
  assert.equal(ask({}), true);
  assert.equal(ask({ ident: 'j' }), false);
  assert.equal(ask({ stamp: 'u:6' }), false);
  assert.equal(ask({ stamp: null }), false);
  assert.equal(ask({ now: 99 * H }), false);
  assert.equal(ask({ now: 125 * H }), false);
  assert.equal(ask({ now: 125 * H, side: 0 }), true);
  assert.equal(ask({ now: 900 * H, side: 0 }), false);
  assert.equal(ask({ now: NaN }), false);
  assert.equal(reusable(undefined, { ident: 'i', stamp: 'u:5', side: 0, now: 1 }), false);
});

test('39a when a result expires', () => {
  const run = { status: 'concluded', revoked: 0, session: 's', concluded_at: 1000, epochs: [['k', 0]] };
  const ctx = { now: 2000, session: 's', isLatest: true, epochOf: () => 0 };
  const M = 60_000;
  assert.equal(isFresh(run, ctx), true);
  assert.equal(isFresh(run, { ...ctx, now: 1000 + 60 * M }), true);
  assert.equal(isFresh(run, { ...ctx, now: 1000 + 61 * M }), false);
  assert.equal(isFresh(run, { ...ctx, now: 999 }), false);
  assert.equal(isFresh(run, { ...ctx, session: 't' }), false);
  assert.equal(isFresh(run, { ...ctx, isLatest: false }), false);
  assert.equal(isFresh(run, { ...ctx, epochOf: () => 1 }), false);
  assert.equal(isFresh({ ...run, revoked: 1 }, ctx), false);
  assert.equal(isFresh({ ...run, status: 'stopped' }, ctx), false);
  assert.equal(isFresh({ ...run, epochs: [] }, ctx), false);
  assert.equal(isFresh({ ...run, epochs: null }, ctx), false);
});

test('counting by extension', () => {
  const r = extReport([{ ext: 'jpg', state: 'HAS_COPY', n: 5 }, { ext: 'psd', state: 'ONLY_HERE', n: 2 }, { ext: 'heic', state: 'CLOUD_ONLY', n: 3 }]);
  assert.deepEqual(r.map((e) => [e.ext, e.missing]), [['psd', true], ['jpg', false], ['heic', false]]);
  assert.equal(r[2].unsure, 3);
});
