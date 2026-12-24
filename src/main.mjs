// Double-clicking the .cmd starts here: allow one instance only, start the local web page, open the browser.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HOME = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Kept in the user's folder, not next to the program: two downloaded copies have to share the same list of places due to be cleared
const DATA = process.env.JPC_DATA_DIR ?? path.join(os.homedir(), '.jiupan-checker');
const INSTANCE = path.join(DATA, 'instance.json');

function open(target) {
  if (process.env.JPC_NO_OPEN) return;
  spawn('rundll32.exe', ['url.dll,FileProtocolHandler', target], { detached: true, stdio: 'ignore' }).unref();
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 26 || (major === 26 && minor < 15)) {
  open(path.join(HOME, 'web', 'need-node.html'));
  console.error(`Node.js 26.15 or newer is needed. This is ${process.versions.node}.`);
  process.exit(1);
}

/** When one is already open, just open its page */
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
  if (await alreadyRunning()) { console.log('Old Drive Checker is already open. Its page has been opened.'); return; }

  const [{ openDb }, { startHelper }, { createVolumes }, { createPool }, { createEngine }, { createCopier }, { startServer }] = await Promise.all(
    ['db', 'helper', 'volumes', 'pool', 'engine', 'copyout', 'server'].map((m) => import(`./${m}.mjs`)));
  const session = randomUUID();
  const token = randomBytes(32).toString('hex');
  let db;
  for (let i = 0; !db; i++) {
    try { db = openDb(path.join(DATA, 'data.db'), { session }); } catch (e) {
      if (e.errcode !== 5) throw e;
      // Double-clicked twice in a hurry: the other one is still starting, so wait for it and then open its page
      if (i >= 30) { console.error('Another Old Drive Checker is using the data but is not responding. Please close its window first.'); process.exitCode = 1; return; }
      await new Promise((r) => { setTimeout(r, 300); });
      if (await alreadyRunning()) { console.log('Old Drive Checker is already open. Its page has been opened.'); return; }
    }
  }
  const helper = startHelper();
  const volumes = createVolumes({ helper, session });
  const pool = createPool();
  const engine = createEngine({ db, helper, volumes, pool, session, own: DATA, temps: [process.env.TEMP, process.env.TMP] });
  const copier = createCopier({ db, helper, volumes, pool, engine });
  const server = await startServer({ db, engine, copier, volumes, token, session });
  fs.writeFileSync(INSTANCE, JSON.stringify({ port: server.port, token }));

  console.log('\n  Old Drive Checker is running. The page is open in your browser.');
  console.log('  Close this window when you are finished. Do not close it while checking or copying.\n');
  if (db.recovered) console.log(`  The last data file was damaged or came from another version. It was saved as ${path.basename(db.recovered)} and a new one was created.\n`);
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
    try { db.close(); } catch { /* Quitting */ }
    process.exit(0);
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(s, quit);
}

try { await main(); } catch (e) {
  if (process.env.JPC_DEBUG) console.error(e);
  console.error(`Old Drive Checker could not start because it cannot save data in ${DATA}.\nPlease check that the folder can be written to and that drive C: is not full, then double-click again. (${e.code ?? e.message})`);
  process.exit(1);
}
