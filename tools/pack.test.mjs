// 自带 Node.js 的压缩包：真的打一个、解压、在找不到 Node.js 的环境里双击。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { assemble, sha256, unpack, verify, zip } from './pack.mjs';

const SYSTEM = path.join(process.env.SystemRoot, 'System32');
const CMD = '旧盘核对器.cmd';
const temp = () => fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'jpc-pack '));
/** 只有系统自带程序的环境。extra 里放一个假的 node，看会不会用错 */
const bare = (dir, extra) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(path$|node|psmodulepath$)/i.test(k))), Path: [extra, SYSTEM, path.join(SYSTEM, 'WindowsPowerShell', 'v1.0')].filter(Boolean).join(';'), JPC_NO_OPEN: '1', JPC_DATA_DIR: path.join(dir, 'data') });
const fake = (dir) => { const d = path.join(dir, 'fake'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'node.cmd'), '@echo FAKE NODE %*\r\n'); return d; };
/** 直接读压缩包的目录：[文件名, 有没有标明是 UTF-8] */
const entries = (file) => { const b = fs.readFileSync(file); let e = b.length - 22; while (b.readUInt32LE(e) !== 0x06054b50) e--; let p = b.readUInt32LE(e + 16); return Array.from({ length: b.readUInt16LE(e + 10) }, () => { const n = b.readUInt16LE(p + 28); const r = [b.toString('utf8', p + 46, p + 46 + n), (b.readUInt16LE(p + 8) & 0x800) !== 0]; p += 46 + n + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32); return r; }); };
const line = (file) => ['/d', '/s', '/c', `""${file}""`];

test('校验值不对的 Node.js 不会被打进去', () => {
  const dir = temp();
  try {
    const f = path.join(dir, 'a.zip'); fs.writeFileSync(f, 'x');
    verify(f, sha256(f));
    assert.throws(() => verify(f, '0'.repeat(64)), /校验值不对/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('项目放在中文路径里，也能取出官方压缩包里的东西', () => {
  const dir = temp();
  try {
    const cache = path.join(dir, '旧盘 核对'); const src = path.join(dir, 'node-v1-win-x64'); fs.mkdirSync(cache); fs.mkdirSync(src);
    for (const f of ['node.exe', 'LICENSE', 'npm']) fs.writeFileSync(path.join(src, f), f);
    zip(src, path.join(cache, 'node-v1-win-x64.zip'));
    const r = unpack(cache, 'node-v1-win-x64');
    assert.deepEqual([fs.readFileSync(r.node, 'utf8'), fs.readFileSync(r.license, 'utf8')], ['node.exe', 'LICENSE']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('包里没有 Node.js 时，用电脑上装的', () => {
  const dir = temp();
  try {
    for (const p of [CMD, 'src', 'web']) fs.cpSync(new URL(`../${encodeURIComponent(p)}`, import.meta.url), path.join(dir, 'app', p), { recursive: true });
    const r = spawnSync(process.env.ComSpec, line(path.join(dir, 'app', CMD)), { windowsVerbatimArguments: true, input: '', encoding: 'utf8', timeout: 20_000, env: bare(dir, fake(dir)) });
    assert.match(r.stdout, /^FAKE NODE --no-warnings src\\main\.mjs/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('自带 Node.js 的压缩包：解压后双击就能核对，不用电脑上的 Node.js', { timeout: 90_000 }, async () => {
  const dir = temp();
  let child;
  try {
    const license = path.join(dir, 'LICENSE'); fs.writeFileSync(license, 'node license');
    const out = path.join(dir, 'a.zip');
    assemble({ node: process.execPath, license, dir: path.join(dir, '旧盘核对器') });
    zip(path.join(dir, '旧盘核对器'), out, 'Fastest');
    const list = entries(out);
    for (const [name, utf8] of list) assert.ok(utf8 && name.startsWith('旧盘核对器/') && !name.includes('\\'), `别的解压软件会认不出：${name}`);
    for (const f of [CMD, 'runtime/node.exe', 'src/main.mjs', 'web/index.html']) assert.ok(list.some(([n]) => n === `旧盘核对器/${f}`), f);
    // 从网上下载的文件带着「来自互联网」的记号，用系统自带的解压
    const to = path.join(dir, '下载 & 解压 (1)');
    execFileSync(path.join(SYSTEM, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command', '$ErrorActionPreference = "Stop"; $ProgressPreference = "SilentlyContinue"; Expand-Archive -LiteralPath $env:A -DestinationPath $env:B'], { env: { ...bare(dir), A: out, B: to }, stdio: 'pipe' });
    const app = path.join(to, '旧盘核对器');
    assert.deepEqual(fs.readdirSync(app).sort(), ['LICENSE', 'README.md', 'docs', 'runtime', 'src', 'web', CMD].sort());
    assert.deepEqual(fs.readdirSync(path.join(app, 'runtime')).sort(), ['LICENSE', 'node.exe']);
    assert.equal(sha256(path.join(app, 'runtime', 'node.exe')), sha256(process.execPath), '一个字节都不能变，不然官方签名会失效');
    for (const f of [CMD, 'runtime/node.exe', 'src/main.mjs', 'src/win-helper.ps1']) fs.writeFileSync(`${path.join(app, f)}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');

    for (let i = 0; i < 8; i++) for (const d of ['old', 'lib']) { fs.mkdirSync(path.join(dir, d), { recursive: true }); fs.writeFileSync(path.join(dir, d, `${d}${i}.txt`), `file ${i}`); }
    child = spawn(process.env.ComSpec, line(path.join(app, CMD)), { windowsVerbatimArguments: true, env: bare(dir, fake(dir)), stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    const url = await new Promise((res, rej) => {
      child.stdout.on('data', (d) => { said += d; const m = /http:\/\/127\.0\.0\.1:\d+\/#\w+/.exec(said); if (m) res(m[0]); });
      child.stderr.on('data', (d) => { said += d; }); child.on('exit', () => rej(new Error(`没启动起来：${said}`)));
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
