// Builds a ZIP that includes Node.js, so people only have to extract it. Usage: npm run pack
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Change both when updating. The checksum comes from https://nodejs.org/dist/v<version>/SHASUMS256.txt
export const NODE = { version: '26.15.1', sha256: 'd2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e' };
export const NAME = 'jiupan-checker-win-x64.zip'; // The download link relies on this name, so don't change it

const HOME = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const APP = 'Old Drive Checker';
const PARTS = [`${APP}.cmd`, 'src', 'web', 'docs', 'README.md', 'LICENSE'];
const SYSTEM = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

export const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Throws when the checksum is wrong, so the file never gets into the package */
export function verify(file, expected) {
  const got = sha256(file);
  if (got !== expected) throw new Error(`Wrong checksum, can't be used: ${path.basename(file)}\n  expected ${expected}\n  actual   ${got}`);
}

/** Gets the official ZIP, verifies it, and takes out node.exe and its licence */
async function official(cache) {
  const name = `node-v${NODE.version}-win-x64`;
  const file = path.join(cache, `${name}.zip`);
  fs.mkdirSync(cache, { recursive: true });
  if (!fs.existsSync(file)) {
    const url = `https://nodejs.org/dist/v${NODE.version}/${name}.zip`;
    console.log(`Downloading ${url}`);
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Download failed: ${r.status}`);
    fs.writeFileSync(`${file}.part`, Buffer.from(await r.arrayBuffer()));
    fs.renameSync(`${file}.part`, file);
  }
  verify(file, NODE.sha256);
  return unpack(cache, name);
}

/** Takes out node.exe and its licence. tar.exe can't handle non-ASCII paths in its arguments, so it runs inside the folder instead */
export function unpack(cache, name) {
  execFileSync(path.join(SYSTEM, 'tar.exe'), ['-xf', `${name}.zip`, `${name}/node.exe`, `${name}/LICENSE`], { cwd: cache });
  return { node: path.join(cache, name, 'node.exe'), license: path.join(cache, name, 'LICENSE') };
}

/** The program files that belong in the package, with forward slashes */
const parts = () => PARTS.flatMap((p) => (fs.statSync(path.join(HOME, p)).isDirectory()
  ? fs.readdirSync(path.join(HOME, p), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(HOME, path.join(e.parentPath, e.name)).replaceAll('\\', '/'))
  : [p]));

/** Puts the program and Node.js into one folder. File by file: when an older Node on GitHub's machine built the package, cpSync missed whole folders without an error */
export function assemble({ node, license, dir }) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const p of parts()) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.copyFileSync(path.join(HOME, p), path.join(dir, p)); }
  fs.mkdirSync(path.join(dir, 'runtime'));
  fs.copyFileSync(node, path.join(dir, 'runtime', 'node.exe'));
  fs.copyFileSync(license, path.join(dir, 'runtime', 'LICENSE'));
}

/** Compresses with what Windows has built in. File by file, because compressing a whole folder uses backslashes, which some tools don't recognise as folders */
export function zip(dir, out, level = 'Optimal') {
  fs.rmSync(out, { force: true });
  execFileSync(path.join(SYSTEM, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command',
    "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; Add-Type -AssemblyName System.IO.Compression; $from = [IO.Path]::GetDirectoryName($env:PACK_DIR).Length + 1; $zip = [IO.Compression.ZipFile]::Open($env:PACK_OUT, 'Create'); try { foreach ($f in [IO.Directory]::GetFiles($env:PACK_DIR, '*', 'AllDirectories')) { [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $f, $f.Substring($from).Replace('\\', '/'), $env:PACK_LEVEL) } } finally { $zip.Dispose() }"],
  { env: { ...process.env, PACK_DIR: dir, PACK_OUT: out, PACK_LEVEL: level }, stdio: ['ignore', 'inherit', 'inherit'] });
}

/** Reads the ZIP's directory directly: [file name, whether it is marked as UTF-8, original size] */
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

/** Not one file more or less in the package, and the sizes have to match too */
export function check(file) {
  // Plain ASCII names need no UTF-8 mark; without it, any other name comes out garbled
  const got = new Map(entries(file).map(([name, utf8, size]) => [name, utf8 || /^[\x00-\x7f]*$/.test(name) ? size : -1]));
  const want = new Map(parts().map((p) => [`${APP}/${p}`, fs.statSync(path.join(HOME, p)).size]));
  const wrong = [...want].filter(([n, s]) => got.get(n) !== s).map(([n]) => n);
  for (const n of [`${APP}/runtime/node.exe`, `${APP}/runtime/LICENSE`]) { if (!(got.get(n) > 0)) wrong.push(n); want.set(n, 0); }
  wrong.push(...[...got.keys()].filter((n) => !want.has(n)));
  if (wrong.length) throw new Error(`The package is wrong. Files missing, extra or with the wrong size: ${wrong.length}\n  ${wrong.slice(0, 10).join('\n  ')}`);
  return got.size;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dist = path.join(HOME, 'dist');
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: HOME, encoding: 'utf8' }).trim();
  if (dirty) console.log('Note: there are uncommitted changes, so this package differs from the repository.');
  const dir = path.join(dist, APP);
  const out = path.join(dist, NAME);
  assemble({ ...await official(path.join(dist, 'node')), dir });
  zip(dir, out);
  console.log(`Done: ${path.relative(HOME, out)}, ${check(out)} files, ${(fs.statSync(out).size / 1e6).toFixed(1)} MB\nSHA-256 ${sha256(out)}`);
}
