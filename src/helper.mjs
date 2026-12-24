// The Node side of the Windows helper: looks up cloud flags and USNs, lists disks, prevents sleep. One request at a time.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunError } from './rules.mjs';

const SCRIPT = fileURLToPath(new URL('./win-helper.ps1', import.meta.url));
const BATCH = 256;

let spare = null;
/**
 * The helper is compiled on the spot in the temporary folder, which fails when the path has characters the system code page can't write. This finds it a plain ASCII place:
 * first the default personal temporary folder and, if that won't do either, a new folder in the system's temporary folder. Its name is random, so no other account can claim it in advance.
 * It is empty afterwards and left for the system to clean up: this program contains no call that deletes files.
 */
export function plainTemp(env = process.env) {
  const plain = (p) => /^[ -~]+$/.test(p);
  let dir = path.join(env.LOCALAPPDATA ?? '?', 'Temp');
  if (!plain(dir) || !fs.existsSync(dir)) {
    spare ??= fs.mkdtempSync(path.join(env.SystemRoot ?? 'C:\\Windows', 'Temp', 'jiupan-checker-'));
    dir = spare;
  }
  return { ...env, TEMP: dir, TMP: dir };
}

/** retry: the last start failed, most likely because it couldn't compile, so try another place */
export function spawnHelper(retry = false, env = process.env) {
  let use = env;
  if (retry) try { use = plainTemp(env); } catch { /* If there is no other place, just try again as it was */ }
  return spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: use,
  });
}

export function startHelper({ spawnFn = spawnHelper, timeoutMs = 30_000, now = Date.now } = {}) {
  let child = null;
  let buf = '';
  let waiting = null; // {id, resolve, reject, timer}
  let seq = 0;
  let chain = Promise.resolve();
  let failures = 0;
  let stopped = false;
  let awake = false;
  let answered = false;
  let tried = false;

  function drop(err) {
    const c = child;
    child = null;
    buf = '';
    if (c) { c.removeAllListeners(); c.stdout.removeAllListeners(); c.kill(); }
    const w = waiting;
    waiting = null;
    if (w) { clearTimeout(w.timer); w.reject(err); }
  }

  function ensure() {
    if (child) return true;
    const c = spawnFn(tried && !answered);
    tried = true;
    child = c;
    c.on('error', () => { if (child === c) drop(new Error('helper spawn')); });
    c.on('exit', () => { if (child === c) drop(new Error('helper exit')); });
    c.stdin.on('error', () => {});
    c.stdout.setEncoding('ascii');
    c.stdout.on('data', (d) => {
      if (child !== c) return;
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        const parts = line.split(' ');
        if (!waiting || parts[0] !== String(waiting.id)) return drop(new Error('helper id'));
        const w = waiting;
        waiting = null;
        clearTimeout(w.timer);
        w.resolve(parts.slice(1));
      }
    });
    return false;
  }

  function send(text) {
    return new Promise((resolve, reject) => {
      const warm = ensure();
      const id = ++seq;
      const timer = setTimeout(() => drop(new Error('helper timeout')), warm ? timeoutMs : timeoutMs * 2);
      waiting = { id, resolve, reject, timer };
      child.stdin.write(`${id} ${text}\n`);
    });
  }

  /** One failure returns null (the caller treats it as “couldn't be looked up”); a second one in a row throws HELPER_LOST */
  function request(text, check) {
    const job = chain.then(async () => {
      if (stopped) throw new RunError('HELPER_LOST');
      try {
        if (!child && awake && text[0] !== 'K') await send('K 1'); // The helper was restarted, so sleep has to be blocked again
        const parts = await send(text);
        if (!check(parts)) { drop(new Error('helper shape')); throw new Error('helper shape'); }
        failures = 0;
        answered = true;
        return parts;
      } catch {
        if (++failures >= 2) throw new RunError('HELPER_LOST');
        return null;
      }
    });
    chain = job.catch(() => {});
    return job;
  }

  return {
    async volumes() {
      const ok = (p) => p.every((x) => x.split(',').length === 8);
      const parts = (await request('V', ok)) ?? (await request('V', ok));
      return parts.map((p) => {
        const [letter, guid, fs, label, size, free, diskNo, bus] = p.split(',');
        return {
          letter, guid, fs, label: Buffer.from(label, 'base64').toString('utf8'),
          size: Number(size), free: Number(free), diskNo: Number(diskNo), bus: Number(bus),
        };
      });
    },
    /** Returns [{attr, usn, at} | null], as long as ioPaths. null means it couldn't be looked up, so that file must not be opened. */
    async gate(ioPaths) {
      const out = [];
      for (let i = 0; i < ioPaths.length; i += BATCH) {
        const part = ioPaths.slice(i, i + BATCH);
        const at = now(); // Taken when the request is sent: better too early than too late
        const text = 'G ' + part.map((p) => Buffer.from(p, 'utf8').toString('base64')).join(' ');
        const res = await request(text, (p) => p.length === part.length && p.every((x) => /^(x|[0-9a-f]+),-?\d+$/.test(x)));
        for (let k = 0; k < part.length; k++) {
          const [a, usn] = res ? res[k].split(',') : ['x'];
          out.push(a === 'x' ? null : { attr: parseInt(a, 16), usn, at });
        }
      }
      return out;
    },
    async keepAwake(on) {
      awake = on;
      try { await request(`K ${on ? 1 : 0}`, (p) => p[0] === 'ok'); } catch { /* Only affects sleep, not the result */ }
    },
    resetFailures() { failures = 0; },
    stop() { stopped = true; drop(new Error('stopped')); },
  };
}
