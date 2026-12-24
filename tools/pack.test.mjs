// The ZIP that includes Node.js: really builds one, extracts it, and double-clicks it where no Node.js can be found.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { assemble, check, sha256, unpack, verify, zip } from './pack.mjs';

const SYSTEM = path.join(process.env.SystemRoot, 'System32');
const APP = 'Old Drive Checker';
const CMD = `${APP}.cmd`;
const READY = process.env.PACK_ZIP && path.resolve(process.env.PACK_ZIP); // Set before publishing to the package that will be published, so that very file is tested
const temp = () => fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'jpc-pack '));
/** An environment with only the programs that come with Windows. extra adds a fake node, to see whether it gets used by mistake */
const bare = (dir, extra) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(path$|node|psmodulepath$)/i.test(k))), Path: [extra, SYSTEM, path.join(SYSTEM, 'WindowsPowerShell', 'v1.0')].filter(Boolean).join(';'), JPC_NO_OPEN: '1', JPC_DATA_DIR: path.join(dir, 'data') });
const fake = (dir) => { const d = path.join(dir, 'fake'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'node.cmd'), '@echo FAKE NODE %*\r\n'); return d; };
const line = (file) => ['/d', '/s', '/c', `""${file}""`];

test('a Node.js with the wrong checksum never gets in', () => {
  const dir = temp();
  try {
    const f = path.join(dir, 'a.zip'); fs.writeFileSync(f, 'x');
    verify(f, sha256(f));
    assert.throws(() => verify(f, '0'.repeat(64)), /Wrong checksum/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the official ZIP can be unpacked even when the project is in a non-ASCII path', () => {
  const dir = temp();
  try {
    const cache = path.join(dir, '旧盘 核对'); const src = path.join(dir, 'node-v1-win-x64'); fs.mkdirSync(cache); fs.mkdirSync(src);
    for (const f of ['node.exe', 'LICENSE', 'npm']) fs.writeFileSync(path.join(src, f), f);
    zip(src, path.join(cache, 'node-v1-win-x64.zip'));
    const r = unpack(cache, 'node-v1-win-x64');
    assert.deepEqual([fs.readFileSync(r.node, 'utf8'), fs.readFileSync(r.license, 'utf8')], ['node.exe', 'LICENSE']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('missing and extra files in the package are both reported', () => {
  const dir = temp();
  try {
    const small = path.join(dir, 'node.exe'); fs.writeFileSync(small, 'x'); const app = path.join(dir, APP); const out = path.join(dir, 'a.zip');
    const make = (change) => { assemble({ node: small, license: small, dir: app }); change(); zip(app, out, 'Fastest'); };
    make(() => {}); assert.ok(check(out) > 20);
    make(() => fs.rmSync(path.join(app, 'src'), { recursive: true })); assert.throws(() => check(out), /src\/main\.mjs/);
    make(() => fs.writeFileSync(path.join(app, 'web', 'app.js'), '')); assert.throws(() => check(out), /wrong size: 1\n[\s\S]*web\/app\.js/);
    make(() => fs.writeFileSync(path.join(app, '多出来的.txt'), 'x')); assert.throws(() => check(out), /多出来的\.txt/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('without Node.js in the package, the one installed on the PC is used', () => {
  const dir = temp();
  try {
    for (const p of [CMD, 'src', 'web']) fs.cpSync(new URL(`../${encodeURIComponent(p)}`, import.meta.url), path.join(dir, 'app', p), { recursive: true });
    const r = spawnSync(process.env.ComSpec, line(path.join(dir, 'app', CMD)), { windowsVerbatimArguments: true, input: '', encoding: 'utf8', timeout: 20_000, env: bare(dir, fake(dir)) });
    assert.match(r.stdout, /^FAKE NODE --no-warnings src\\main\.mjs/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the ZIP that includes Node.js works with a double-click after extracting, without using a Node.js installed on the PC', { timeout: 90_000 }, async () => {
  const dir = temp();
  let child;
  try {
    const license = path.join(dir, 'LICENSE'); fs.writeFileSync(license, 'node license');
    const out = READY || path.join(dir, 'a.zip');
    if (!READY) { assemble({ node: process.execPath, license, dir: path.join(dir, APP) }); zip(path.join(dir, APP), out, 'Fastest'); }
    check(out);
    // Downloaded files carry the “came from the internet” mark. Extracted with what Windows has built in
    const to = path.join(dir, '下载 & 解压 (1)');
    execFileSync(path.join(SYSTEM, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command', '$ErrorActionPreference = "Stop"; $ProgressPreference = "SilentlyContinue"; Expand-Archive -LiteralPath $env:A -DestinationPath $env:B'], { env: { ...bare(dir), A: out, B: to }, stdio: 'pipe' });
    const app = path.join(to, APP);
    assert.deepEqual(fs.readdirSync(app).sort(), ['LICENSE', 'README.md', 'docs', 'runtime', 'src', 'web', CMD].sort());
    assert.deepEqual(fs.readdirSync(path.join(app, 'runtime')).sort(), ['LICENSE', 'node.exe']);
    assert.equal(sha256(path.join(app, 'runtime', 'node.exe')), sha256(process.execPath), 'not a single byte may change, or the official signature breaks');
    for (const f of [CMD, 'runtime/node.exe', 'src/main.mjs', 'src/win-helper.ps1']) fs.writeFileSync(`${path.join(app, f)}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');

    for (let i = 0; i < 8; i++) for (const d of ['old', 'lib']) { fs.mkdirSync(path.join(dir, d), { recursive: true }); fs.writeFileSync(path.join(dir, d, `${d}${i}.txt`), `file ${i}`); }
    child = spawn(process.env.ComSpec, line(path.join(app, CMD)), { windowsVerbatimArguments: true, env: bare(dir, fake(dir)), stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    const url = await new Promise((res, rej) => {
      child.stdout.on('data', (d) => { said += d; const m = /http:\/\/127\.0\.0\.1:\d+\/#\w+/.exec(said); if (m) res(m[0]); });
      child.stderr.on('data', (d) => { said += d; }); child.on('exit', () => rej(new Error(`it did not start: ${said}`)));
    });
    assert.doesNotMatch(said, /FAKE NODE/);
    const [base, token] = url.split('#');
    const api = async (p, body) => { const r = await fetch(base.slice(0, -1) + p, { method: body ? 'POST' : 'GET', headers: { 'X-Token': token }, body: body && JSON.stringify(body) }); const j = await r.json(); assert.ok(r.ok, JSON.stringify(j)); return j; };
    const p = await api('/api/plan', { mode: 'clean', cand: path.join(dir, 'old'), refs: [path.join(dir, 'lib')] });
    assert.ok(p.ok, JSON.stringify(p));
    await api('/api/run', { planId: p.planId });
    let s; do { await new Promise((r) => { setTimeout(r, 50); }); s = await api('/api/state'); } while (s.run.status === 'running');
    assert.deepEqual([s.run.status, s.run.verdict, s.run.counts.verified], ['concluded', 'CLEAR', 8]);
  } finally {
    if (child?.exitCode === null) { child.removeAllListeners('exit'); const gone = new Promise((r) => { child.on('exit', r); }); spawnSync(path.join(SYSTEM, 'taskkill.exe'), ['/T', '/F', '/PID', String(child.pid)]); await gone; }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
});
