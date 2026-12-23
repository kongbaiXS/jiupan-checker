// 打一个自带 Node.js 的压缩包，别人解压就能用。用法：npm run pack
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 换版本时两处一起改。校验值来自 https://nodejs.org/dist/v版本号/SHASUMS256.txt
export const NODE = { version: '26.15.1', sha256: 'd2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e' };
export const NAME = 'jiupan-checker-win-x64.zip'; // GitHub 会改掉中文文件名，所以用英文

const HOME = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PARTS = ['旧盘核对器.cmd', 'src', 'web', 'docs', 'README.md', 'LICENSE'];
const SYSTEM = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

export const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** 校验值不对就报错，绝不打进包里 */
export function verify(file, expected) {
  const got = sha256(file);
  if (got !== expected) throw new Error(`校验值不对，不能用：${path.basename(file)}\n  应该是 ${expected}\n  实际是 ${got}`);
}

/** 拿到官方压缩包，核对后取出 node.exe 和它的许可证 */
async function official(cache) {
  const name = `node-v${NODE.version}-win-x64`;
  const file = path.join(cache, `${name}.zip`);
  fs.mkdirSync(cache, { recursive: true });
  if (!fs.existsSync(file)) {
    const url = `https://nodejs.org/dist/v${NODE.version}/${name}.zip`;
    console.log(`正在下载 ${url}`);
    const r = await fetch(url);
    if (!r.ok) throw new Error(`下载失败：${r.status}`);
    fs.writeFileSync(`${file}.part`, Buffer.from(await r.arrayBuffer()));
    fs.renameSync(`${file}.part`, file);
  }
  verify(file, NODE.sha256);
  return unpack(cache, name);
}

/** 取出 node.exe 和它的许可证。tar.exe 认不出参数里的中文路径，所以先进到文件夹里 */
export function unpack(cache, name) {
  execFileSync(path.join(SYSTEM, 'tar.exe'), ['-xf', `${name}.zip`, `${name}/node.exe`, `${name}/LICENSE`], { cwd: cache });
  return { node: path.join(cache, name, 'node.exe'), license: path.join(cache, name, 'LICENSE') };
}

/** 包里该有的程序文件，路径用正斜杠 */
const parts = () => PARTS.flatMap((p) => (fs.statSync(path.join(HOME, p)).isDirectory()
  ? fs.readdirSync(path.join(HOME, p), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(HOME, path.join(e.parentPath, e.name)).replaceAll('\\', '/'))
  : [p]));

/** 把程序和 Node.js 摆到一个文件夹里。逐个复制：在 GitHub 的电脑上用旧版 Node 打包时，cpSync 漏掉了整个文件夹，还不报错 */
export function assemble({ node, license, dir }) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const p of parts()) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.copyFileSync(path.join(HOME, p), path.join(dir, p)); }
  fs.mkdirSync(path.join(dir, 'runtime'));
  fs.copyFileSync(node, path.join(dir, 'runtime', 'node.exe'));
  fs.copyFileSync(license, path.join(dir, 'runtime', 'LICENSE'));
}

/** 用 Windows 自带的功能压缩。逐个放进去，因为整个文件夹一起压时它会用反斜杠，有的解压软件认不出文件夹 */
export function zip(dir, out, level = 'Optimal') {
  fs.rmSync(out, { force: true });
  execFileSync(path.join(SYSTEM, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command',
    "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; Add-Type -AssemblyName System.IO.Compression; $from = [IO.Path]::GetDirectoryName($env:PACK_DIR).Length + 1; $zip = [IO.Compression.ZipFile]::Open($env:PACK_OUT, 'Create'); try { foreach ($f in [IO.Directory]::GetFiles($env:PACK_DIR, '*', 'AllDirectories')) { [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $f, $f.Substring($from).Replace('\\', '/'), $env:PACK_LEVEL) } } finally { $zip.Dispose() }"],
  { env: { ...process.env, PACK_DIR: dir, PACK_OUT: out, PACK_LEVEL: level }, stdio: ['ignore', 'inherit', 'inherit'] });
}

/** 直接读压缩包的目录：[文件名, 有没有标明是 UTF-8, 原来的大小] */
export function entries(file) {
  const b = fs.readFileSync(file);
  let e = b.length - 22; while (b.readUInt32LE(e) !== 0x06054b50) e--;
  let p = b.readUInt32LE(e + 16);
  return Array.from({ length: b.readUInt16LE(e + 10) }, () => {
    const n = b.readUInt16LE(p + 28);
    const r = [b.toString('utf8', p + 46, p + 46 + n), (b.readUInt16LE(p + 8) & 0x800) !== 0, b.readUInt32LE(p + 24)];
    p += 46 + n + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
    return r;
  });
}

/** 包里的文件一个不能多、一个不能少，大小也要对 */
export function check(file) {
  const got = new Map(entries(file).map(([name, utf8, size]) => [name, utf8 ? size : -1]));
  const want = new Map(parts().map((p) => [`旧盘核对器/${p}`, fs.statSync(path.join(HOME, p)).size]));
  const wrong = [...want].filter(([n, s]) => got.get(n) !== s).map(([n]) => n);
  for (const n of ['旧盘核对器/runtime/node.exe', '旧盘核对器/runtime/LICENSE']) { if (!(got.get(n) > 0)) wrong.push(n); want.set(n, 0); }
  wrong.push(...[...got.keys()].filter((n) => !want.has(n)));
  if (wrong.length) throw new Error(`打出来的包不对，有 ${wrong.length} 个文件缺了、多了或大小不同：\n  ${wrong.slice(0, 10).join('\n  ')}`);
  return got.size;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dist = path.join(HOME, 'dist');
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: HOME, encoding: 'utf8' }).trim();
  if (dirty) console.log('注意：有改动还没提交，打出来的包和仓库里的不一样。');
  const dir = path.join(dist, '旧盘核对器');
  const out = path.join(dist, NAME);
  assemble({ ...await official(path.join(dist, 'node')), dir });
  zip(dir, out);
  console.log(`打好了：${path.relative(HOME, out)}，${check(out)} 个文件，${(fs.statSync(out).size / 1e6).toFixed(1)} MB\nSHA-256 ${sha256(out)}`);
}
