import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createCopier } from '../src/copyout.mjs';
import { startServer } from '../src/server.mjs';
import { withWorld, EF } from './fakes.mjs';

const token = 'a'.repeat(64);
function ask(port, { method = 'GET', path = '/api/state', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { 'X-Token': token, ...headers } }, (res) => {
      const parts = []; res.on('data', (d) => parts.push(d)); res.on('end', () => { const t = Buffer.concat(parts).toString(); let j = null; try { j = JSON.parse(t); } catch { /* A static file */ } resolve({ status: res.statusCode, text: t, json: j, headers: res.headers }); });
    });
    r.on('error', reject); if (body !== undefined) r.write(typeof body === 'string' ? body : JSON.stringify(body)); r.end();
  });
}
const T = (name, fn) => test(name, () => withWorld(EF, async (w) => {
  const app = w.boot();
  const copier = createCopier({ db: app.db, helper: w.helper, volumes: app.volumes, pool: app.pool, engine: app.engine, now: w.now, io: w.io });
  const s = await startServer({ db: app.db, engine: app.engine, copier, volumes: app.volumes, token, session: app.session, now: w.now, io: w.io });
  try { await fn(w, app, (o) => ask(s.port, o), s); } finally { await s.close(); }
}));

T('41 the interface is safe', async (w, app, call, s) => {
  assert.equal((await call()).status, 200);
  for (const headers of [{ 'X-Token': '' }, { 'X-Token': 'b'.repeat(64) }, { 'X-Token': 'é'.repeat(32) }, { Host: 'evil.com' }, { Host: `localhost:${s.port}` }, { Origin: 'https://evil.com' }, { Origin: 'null' }]) {
    assert.equal((await call({ headers })).status, 403, JSON.stringify(headers));
  }
  assert.equal((await call({ method: 'POST', path: '/api/run', headers: { Origin: 'https://evil.com' }, body: { planId: 1 } })).status, 403);
  assert.equal((await call({ method: 'POST', path: '/api/plan', body: 'x'.repeat(70_000) })).status, 400);
  assert.equal((await call({ method: 'POST', path: '/api/plan', body: '[]' })).status, 400);
  assert.equal((await call({ method: 'POST', path: '/api/plan', body: { mode: 'x', cand: 'E:\\', refs: [] } })).status, 400);
  for (const path of ['/../src/main.mjs', '/src/main.mjs', '/data/instance.json', '/%2e%2e/package.json']) assert.equal((await call({ path })).status, 404, path);
  assert.equal((await call({ path: '/api/constructor' })).status, 404);
  const page = await call({ path: '/', headers: { 'X-Token': '' } });
  assert.match(page.headers['content-security-policy'], /default-src 'self'/); assert.equal(page.headers['access-control-allow-origin'], undefined);
});

T('a full run: plan, check, view the result, export', async (w, app, call) => {
  const evil = '=cmd,"quoted".txt';
  w.write('E:\\old\\a', 'a'); w.write(`E:\\old\\s\\${evil.replace(/"/g, "'")}`, 'only'); w.write('F:\\lib\\a', 'a');
  const post = (path, body) => call({ method: 'POST', path, body });
  assert.deepEqual((await call({ path: '/api/browse?path=' + encodeURIComponent('E:\\old') })).json.dirs, ['s']);
  assert.equal((await call({ path: '/api/browse?path=' + encodeURIComponent('E:\\none') })).json.error.text, 'This folder can’t be found.');
  assert.equal((await call({ path: '/api/drives' })).json.drives.length, 2);
  assert.equal((await call({ path: '/api/tree' })).status, 409);
  const p = (await post('/api/plan', { mode: 'clean', cand: 'E:\\old', refs: ['F:\\lib'] })).json;
  assert.equal(p.ok, true);
  assert.equal((await post('/api/run', { planId: 999 })).status, 409);
  assert.equal((await post('/api/run', { planId: p.planId })).status, 200);
  await app.engine.idle();
  assert.equal((await post('/api/run', { planId: p.planId })).status, 409, 'a plan can be used only once');
  const st = (await call()).json.run;
  assert.match(st.title, /^Don’t clear it yet: 1 file is only here$/);
  const tree = (await call({ path: '/api/tree' })).json;
  assert.deepEqual(tree.children.map((c) => [c.name, c.label, c.tone]), [['s', '1 only here', 'amber']]);
  assert.equal((await call({ path: `/api/files?dir=${tree.dir.id}&group=only` })).json.files.length, 1);
  assert.equal((await call({ path: `/api/files?dir=${tree.dir.id}&group=zzz` })).status, 400);
  assert.equal((await call({ path: `/api/files?dir=1;drop&group=only` })).status, 400);
  assert.equal((await call({ path: '/api/summary' })).json.exts.length, 2);
  const csv = (await call({ path: '/api/export?group=only' })).text;
  assert.ok(csv.startsWith('\uFEFF"Path"')); assert.equal(csv.trim().split('\r\n').length, 2);
  assert.equal((await call({ path: '/api/runs' })).json.runs[0].promised, true);
});

T('things changed after planning, so it can not just start', async (w, app, call) => {
  w.write('E:\\old\\a', 'a'); w.mkdir('F:\\lib');
  const p = (await call({ method: 'POST', path: '/api/plan', body: { mode: 'clean', cand: 'E:\\old', refs: ['F:\\lib'] } })).json;
  w.remove('F:\\lib');
  assert.equal((await call({ method: 'POST', path: '/api/run', body: { planId: p.planId } })).json.error.code, 'PLAN_EXPIRED');
});

test('41b the source has no calls that could delete or move user files', () => {
  const dir = new URL('../src/', import.meta.url);
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.mjs'))) {
    const code = fs.readFileSync(new URL(f, dir), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(code, /\b(rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync|truncate|truncateSync|ftruncateSync|cp|cpSync)\s*\(/, f);
    const renames = code.match(/renameSync|\brename\s*\(/g) ?? [];
    assert.equal(renames.length, f === 'worker.mjs' ? 1 : 0, f);
    if (f !== 'worker.mjs') assert.doesNotMatch(code, /openSync|createReadStream|promises\.open\(/, f);
    if (/readFileSync|copyFileSync/.test(code)) assert.ok(['server.mjs', 'main.mjs', 'db.mjs'].includes(f), `${f} may only read files of the program itself`);
  }
  assert.doesNotMatch(fs.readFileSync(new URL('win-helper.ps1', dir), 'utf8'), /DeleteFile|MoveFile|WriteFile|Remove-Item|Move-Item|0x40000000/);
  assert.doesNotMatch(fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
});
