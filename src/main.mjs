// 双击 .cmd 后从这里开始：只允许开一个，启动本机网页，打开浏览器。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HOME = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// 放在用户文件夹里，不放在程序旁边：下载了两份程序时，也要共用同一份「打算清理的位置」
const DATA = process.env.JPC_DATA_DIR ?? path.join(os.homedir(), '.jiupan-checker');
const INSTANCE = path.join(DATA, 'instance.json');

function open(target) {
  if (process.env.JPC_NO_OPEN) return;
  spawn('rundll32.exe', ['url.dll,FileProtocolHandler', target], { detached: true, stdio: 'ignore' }).unref();
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 26 || (major === 26 && minor < 15)) {
  open(path.join(HOME, 'web', 'need-node.html'));
  console.error(`需要 Node.js 26.15 或更新的版本，现在是 ${process.versions.node}。`);
  process.exit(1);
}

/** 已经开着一个时，直接打开它的页面 */
async function alreadyRunning() {
  try {
    const { port, token } = JSON.parse(fs.readFileSync(INSTANCE, 'utf8'));
    const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { headers: { 'X-Token': token }, signal: AbortSignal.timeout(1000) });
    if ((await r.json()).app !== 'jiupan') return false;
    open(`http://127.0.0.1:${port}/#${token}`);
    return true;
  } catch { return false; }
}

async function main() {
  fs.mkdirSync(DATA, { recursive: true });
  if (await alreadyRunning()) { console.log('旧盘核对器已经开着，页面已打开。'); return; }

  const [{ openDb }, { startHelper }, { createVolumes }, { createPool }, { createEngine }, { createCopier }, { startServer }] = await Promise.all(
    ['db', 'helper', 'volumes', 'pool', 'engine', 'copyout', 'server'].map((m) => import(`./${m}.mjs`)));
  const session = randomUUID();
  const token = randomBytes(32).toString('hex');
  let db;
  for (let i = 0; !db; i++) {
    try { db = openDb(path.join(DATA, 'data.db'), { session }); } catch (e) {
      if (e.errcode !== 5) throw e;
      // 手快双击了两次：另一个还在启动，等它好了直接打开它的页面
      if (i >= 30) { console.error('另一个旧盘核对器正在使用数据，但没有回应。请先关掉它的窗口。'); process.exitCode = 1; return; }
      await new Promise((r) => { setTimeout(r, 300); });
      if (await alreadyRunning()) { console.log('旧盘核对器已经开着，页面已打开。'); return; }
    }
  }
  const helper = startHelper();
  const volumes = createVolumes({ helper, session });
  const pool = createPool();
  const engine = createEngine({ db, helper, volumes, pool, session, own: DATA, temps: [process.env.TEMP, process.env.TMP] });
  const copier = createCopier({ db, helper, volumes, pool, engine });
  const server = await startServer({ db, engine, copier, volumes, token, session });
  fs.writeFileSync(INSTANCE, JSON.stringify({ port: server.port, token }));

  console.log('\n  旧盘核对器正在运行，页面已在浏览器里打开。');
  console.log('  用完后关掉这个窗口就会退出。核对或复制时请不要关。\n');
  if (db.recovered) console.log(`  上次的数据文件损坏了，或来自别的版本，已另存为 ${path.basename(db.recovered)}，并新建了一个。\n`);
  open(server.url);
  if (process.env.JPC_NO_OPEN) console.log(server.url);

  let closing = false;
  const quit = async () => {
    if (closing) return;
    closing = true;
    engine.stop(); copier.stop();
    await Promise.race([Promise.all([engine.idle(), copier.idle()]), new Promise((r) => { setTimeout(r, 3000); })]);
    await server.close();
    volumes.stop(); helper.stop();
    await pool.close();
    try { db.close(); } catch { /* 正在退出 */ }
    process.exit(0);
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(s, quit);
}

try { await main(); } catch (e) {
  if (process.env.JPC_DEBUG) console.error(e);
  console.error(`旧盘核对器打不开，没法在 ${DATA} 里保存数据。\n请看看那个文件夹能不能写入、C 盘是不是满了，再重新双击。（${e.code ?? e.message}）`);
  process.exit(1);
}
