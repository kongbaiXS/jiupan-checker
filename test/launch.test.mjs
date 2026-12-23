// 双击 .cmd 时，电脑没准备好也要有看得懂的提示。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CMD = '旧盘核对器.cmd';

test('没解压就在压缩包里双击：用中文说要先解压', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'jpc-test-'));
  try {
    fs.copyFileSync(path.join(HOME, CMD), path.join(dir, CMD)); // 资源管理器只会解出这一个文件
    const r = spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `""${path.join(dir, CMD)}""`], { windowsVerbatimArguments: true, input: '', encoding: 'utf8', timeout: 20_000, env: { ...process.env, JPC_NO_OPEN: '1', JPC_DATA_DIR: path.join(dir, 'data') } });
    assert.match(r.stdout, /请先把压缩包全部解压，再到解压出来的文件夹里双击它/);
    assert.match(r.stdout, /extract the whole ZIP/);
    assert.equal(r.stderr, '');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('旧版 Node 也能走到「版本太旧」那一步：启动时只用很早就有的选项', () => {
  const text = fs.readFileSync(path.join(HOME, CMD), 'utf8');
  assert.deepEqual([...text.matchAll(/^(?:runtime\\)?node(?:\.exe)? (.*)$/gm)].map((m) => m[1].trim()), ['--no-warnings src\\main.mjs', '--no-warnings src\\main.mjs']);
  // 版本检查之前，main.mjs 只能用自带模块
  const main = fs.readFileSync(path.join(HOME, 'src', 'main.mjs'), 'utf8');
  for (const m of main.matchAll(/^import .* from '([^']+)'/gm)) assert.match(m[1], /^node:/);
  assert.match(text, /^[\x00-\x7f]*:zip\r\nchcp 65001 >nul\r\n/, '切换编码之前只能有英文字符');
});
