// Windows 助手的 Node 端：查云端标记和 USN、列出磁盘、阻止睡眠。一次只发一个请求。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunError } from './rules.mjs';

const SCRIPT = fileURLToPath(new URL('./win-helper.ps1', import.meta.url));
const BATCH = 256;

let spare = null;
/**
 * 检查组件要在临时文件夹里现场编译，路径里有当前系统编码写不出的字时会失败。这里给它换一个纯英文的位置：
 * 先用默认的个人临时文件夹；它也不行，就在系统临时文件夹里新建一个。名字是随机的，别的账户没法事先占住。
 * 用完是空的，留给系统去清：这个程序里不放任何删除文件的调用。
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

/** retry：上一次没能启动。多半是编译不了，换个位置再试 */
export function spawnHelper(retry = false, env = process.env) {
  let use = env;
  if (retry) try { use = plainTemp(env); } catch { /* 换不了就照原样再试一次 */ }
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

  /** 失败一次返回 null（调用方按「没查到」处理），连续第二次失败就抛 HELPER_LOST */
  function request(text, check) {
    const job = chain.then(async () => {
      if (stopped) throw new RunError('HELPER_LOST');
      try {
        if (!child && awake && text[0] !== 'K') await send('K 1'); // 助手重启过，要重新阻止睡眠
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
    /** 返回与 ioPaths 等长的 [{attr, usn, at} | null]。null 表示没查到，不能打开那个文件。 */
    async gate(ioPaths) {
      const out = [];
      for (let i = 0; i < ioPaths.length; i += BATCH) {
        const part = ioPaths.slice(i, i + BATCH);
        const at = now(); // 取发出请求的时刻，偏早不偏晚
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
      try { await request(`K ${on ? 1 : 0}`, (p) => p[0] === 'ok'); } catch { /* 只影响睡眠，不影响结论 */ }
    },
    resetFailures() { failures = 0; },
    stop() { stopped = true; drop(new Error('stopped')); },
  };
}
