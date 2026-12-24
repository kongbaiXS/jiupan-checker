// Runs everything with the real helper, thread pool and disks, inside the temporary directory only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

test('a real run: start the program, check, stop, copy, single instance', { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'jpc-real-'));
  const put = (p, d) => { const f = path.join(dir, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, d); };
  for (let i = 0; i < 120; i++) { put(`old/d${i % 5}/f${i}.txt`, `file ${i}`); put(`lib/${i % 3}/g${i}.dat`, `file ${i}`); }
  put('old/照片/只有这里.jpg', 'solo'); put('old/big.bin', Buffer.alloc(40 << 20, 7)); put('lib/big copy.bin', Buffer.alloc(40 << 20, 7));
  fs.mkdirSync(path.join(dir, 'keep'));
  const env = { ...process.env, JPC_DATA_DIR: path.join(dir, 'data'), JPC_NO_OPEN: '1' };
  const run = () => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/main.mjs'], { cwd: new URL('..', import.meta.url), env });
  const child = run();
  try {
    const url = await new Promise((res, rej) => { let t = ''; child.stdout.on('data', (d) => { t += d; const m = /http:\/\/127\.0\.0\.1:\d+\/#\w+/.exec(t); if (m) res(m[0]); }); child.stderr.on('data', (d) => rej(new Error(String(d)))); child.on('exit', () => rej(new Error('it quit'))); });
    const [base, token] = url.split('#');
    const api = async (p, body) => { const r = await fetch(base.slice(0, -1) + p, { method: body ? 'POST' : 'GET', headers: { 'X-Token': token }, body: body && JSON.stringify(body) }); const j = await r.json(); assert.ok(r.ok, JSON.stringify(j)); return j; };
    const until = async (f) => { for (;;) { const s = await api('/api/state'); if (f(s)) return s; await new Promise((r) => { setTimeout(r, 50); }); } };
    const check = async (refs) => {
      const p = await api('/api/plan', { mode: 'clean', cand: path.join(dir, 'old'), refs });
      assert.ok(p.ok, JSON.stringify(p));
      await api('/api/run', { planId: p.planId });
      return (await until((s) => s.run.status !== 'running')).run;
    };
    const lib = path.join(dir, 'lib');
    let r = await check([lib]);
    assert.equal(r.status, 'concluded', r.detail);
    assert.deepEqual([r.verdict, r.counts.only, r.counts.verified], ['KEEP', 1, 121]);
    const c = await api('/api/copy/plan', { dest: path.join(dir, 'keep') });
    assert.ok(c.ok, JSON.stringify(c));
    await api('/api/copy/start', { copyId: c.copyId });
    const done = (await until((s) => s.copy?.status !== 'running')).copy;
    assert.deepEqual([done.status, done.done, done.failed], ['done', 1, 0]);
    r = await check([lib, done.destPath]);
    assert.equal(r.verdict, 'CLEAR');
    assert.match(r.title, /OK to clear this folder, but don’t format or throw away this disk/);
    const second = run();
    let said = ''; second.stdout.on('data', (d) => { said += d; });
    await new Promise((res) => { second.on('exit', res); });
    assert.match(said, /already open/);
  } finally {
    child.removeAllListeners('exit');
    const gone = new Promise((res) => { child.on('exit', res); });
    child.kill(); await gone;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
