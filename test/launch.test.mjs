// Double-clicking the .cmd has to give an understandable message even when the PC isn't ready.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CMD = 'Old Drive Checker.cmd';

test('double-clicked inside the ZIP without extracting: says to extract it first', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'jpc-test-'));
  try {
    fs.copyFileSync(path.join(HOME, CMD), path.join(dir, CMD)); // Explorer extracts only this one file
    const r = spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `""${path.join(dir, CMD)}""`], { windowsVerbatimArguments: true, input: '', encoding: 'utf8', timeout: 20_000, env: { ...process.env, JPC_NO_OPEN: '1', JPC_DATA_DIR: path.join(dir, 'data') } });
    assert.match(r.stdout, /run this file from the extracted folder/);
    assert.match(r.stdout, /extract the whole ZIP/);
    assert.equal(r.stderr, '');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an old Node also gets as far as “version too old”: only options that have existed for long are used at startup', () => {
  const text = fs.readFileSync(path.join(HOME, CMD), 'utf8');
  assert.deepEqual([...text.matchAll(/^(?:runtime\\)?node(?:\.exe)? (.*)$/gm)].map((m) => m[1].trim()), ['--no-warnings src\\main.mjs', '--no-warnings src\\main.mjs']);
  // Before the version check, main.mjs may only use built-in modules
  const main = fs.readFileSync(path.join(HOME, 'src', 'main.mjs'), 'utf8');
  for (const m of main.matchAll(/^import .* from '([^']+)'/gm)) assert.match(m[1], /^node:/);
  assert.match(text, /^[\x00-\x7f]*$/, 'ASCII only, since the code page of the window is unknown');
});
