// 测试用的假电脑：每个盘符对应临时目录里的一个文件夹。
// 文件系统操作全是真的（真的锁、硬链接、junction），只有盘号、格式、USN、云端标记可以随意设定。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { createEngine } from '../src/engine.mjs';
import { createVolumes } from '../src/volumes.mjs';
import { JOBS, realEnv } from '../src/worker.mjs';

const TMP = fs.realpathSync.native(os.tmpdir());
const err = (code) => Object.assign(new Error(code), { code });

export function createWorld({ drives = {}, base = null, keep = false } = {}) {
  const root = base ?? fs.mkdtempSync(path.join(TMP, 'jpc-test-'));
  const map = new Map();
  let n = 0;
  for (const [letter, o] of Object.entries(drives)) {
    n++;
    const d = { letter, guid: `Volume{fake-${letter}}`, fs: 'NTFS', label: `盘${letter}`, size: 1e12, free: 5e11, diskNo: n, bus: 7, usn: true, online: true, serial: BigInt(1000 + n), dir: `${root}\\${letter}`, ...o };
    fs.mkdirSync(d.dir, { recursive: true });
    map.set(letter, d);
  }
  const w = {
    root, drives: map, opens: [], bytesRead: 0, calls: 0,
    attr: new Map(), // 显示路径 -> 属性，或 null（查不到）
    onCall: null, // (op, 显示路径) => 抛错或什么都不做
    patchStat: null, // (显示路径, st) => void
    patchNames: null, // (显示路径, names) => names
    clockSkew: 0,
  };
  w.now = () => Date.now() + w.clockSkew;

  function locate(p) {
    const v = /^\\\\\?\\(Volume\{[^}]*\})\\(.*)$/s.exec(p);
    const m = v ?? /^(?:\\\\\?\\)?([A-Za-z]):\\?(.*)$/s.exec(p);
    const d = v ? [...map.values()].find((x) => x.guid === v[1]) : m && map.get(m[1].toUpperCase());
    if (!d) return null;
    return { d, shown: `${d.letter}:\\${m[2]}`, real: `\\\\?\\${d.dir}${m[2] ? '\\' + m[2] : ''}` };
  }
  const enter = (op, p) => {
    w.calls++;
    const at = locate(p);
    if (!at) throw err('ENOENT');
    w.onCall?.(op, at.shown);
    if (!at.d.online) throw err('EIO');
    return at;
  };
  const dress = (at, st) => { st.dev = at.d.serial; w.patchStat?.(at.shown, st); return st; };
  const back = (real) => {
    const r = real.replace(/^\\\\\?\\/, '');
    for (const d of map.values()) {
      if (r === d.dir) return `${d.letter}:\\`;
      if (r.startsWith(d.dir + '\\')) return `${d.letter}:\\${r.slice(d.dir.length + 1)}`;
    }
    return r;
  };
  const fds = new Map();
  w.io = {
    promises: {
      lstat: async (p, o) => { const at = enter('lstat', p); return dress(at, await fs.promises.lstat(at.real, o)); },
      realpath: async (p) => { const at = enter('realpath', p); return back(await fs.promises.realpath(at.real)); },
      readdir: async (p, o) => { const at = enter('readdir', p); const l = await fs.promises.readdir(at.real, o); return w.patchNames?.(at.shown, l) ?? l; },
      opendir: async (p) => { const at = enter('opendir', p); return fs.promises.opendir(at.real); },
    },
    openSync: (p, f) => { const at = enter('open', p); const fd = fs.openSync(at.real, f); w.opens.push(at.shown); fds.set(fd, at); return fd; },
    closeSync: (fd) => { fds.delete(fd); fs.closeSync(fd); },
    fstatSync: (fd, o) => { const at = fds.get(fd); w.calls++; if (!at.d.online) throw err('EIO'); return dress(at, fs.fstatSync(fd, o)); },
    lstatSync: (p, o) => { const at = enter('lstat', p); return dress(at, fs.lstatSync(at.real, o)); },
    readSync: (fd, b, off, len, pos) => {
      const at = fds.get(fd); w.calls++; w.onCall?.('read', at.shown);
      if (!at.d.online) throw err('EIO');
      const k = fs.readSync(fd, b, off, len, pos); w.bytesRead += k; return k;
    },
    writeSync: (fd, b, off, len) => { w.onCall?.('write', fds.get(fd).shown); return fs.writeSync(fd, b, off, len); },
    futimesSync: (...a) => fs.futimesSync(...a),
    fsyncSync: (fd) => fs.fsyncSync(fd),
    renameSync: (a, b) => { const x = enter('rename', a); const y = enter('rename', b); fs.renameSync(x.real, y.real); },
    mkdirSync: (p, o) => { const at = enter('mkdir', p); return fs.mkdirSync(at.real, o); },
    writeFileSync: (p, data, o) => { const at = enter('writeFile', p); return fs.writeFileSync(at.real, data, o); },
  };

  w.helper = {
    volumes: async () => [...map.values()].filter((d) => d.online).map(({ letter, guid, fs: f, label, size, free, diskNo, bus }) => ({ letter, guid, fs: f, label, size, free, diskNo, bus })),
    gate: async (paths) => paths.map((p) => {
      const at = locate(p);
      if (!at || !at.d.online) return null;
      const forced = w.attr.get(at.shown);
      if (forced === null) return null;
      try {
        const st = fs.lstatSync(at.real, { bigint: true });
        return { attr: forced ?? 0x20, usn: at.d.usn ? String(st.ctimeNs) : '-1', at: w.now() };
      } catch { return null; }
    }),
    keepAwake: async () => {}, resetFailures: () => {}, stop: () => {},
  };

  // ---- 摆放文件 ----
  w.path = (shown) => locate(shown).real;
  w.write = (shown, data = shown) => {
    const p = w.path(shown);
    fs.mkdirSync(p.slice(0, p.lastIndexOf('\\')), { recursive: true });
    fs.writeFileSync(p, data);
    return p;
  };
  w.mkdir = (shown) => fs.mkdirSync(w.path(shown), { recursive: true });
  w.junction = (shown, target) => fs.symlinkSync(w.path(target).replace(/^\\\\\?\\/, ''), w.path(shown), 'junction');
  w.hardlink = (from, to) => { w.mkdir(to.slice(0, to.lastIndexOf('\\'))); fs.linkSync(w.path(from), w.path(to)); };
  w.remove = (shown) => fs.rmSync(w.path(shown), { recursive: true, force: true });
  w.exists = (shown) => fs.existsSync(w.path(shown));
  w.read = (shown) => fs.readFileSync(w.path(shown));

  // ---- 跑一次程序 ----
  /** 像 Windows 那样换盘符，也可以连卷 GUID 一起换（存储卡换读卡器） */
  w.reletter = (from, to, guid) => { const d = map.get(from); map.delete(from); d.letter = to; if (guid) d.guid = guid; map.set(to, d); };

  w.boot = ({ session = `s${Math.random()}`, hooks = {}, dbFile = `${root}\\data.db`, pool = null, own = null, temps = [], slowMs } = {}) => {
    const db = openDb(dbFile, { session, now: w.now });
    const volumes = createVolumes({ helper: w.helper, io: w.io, now: w.now, session, slowMs });
    let gen = 0;
    const inline = pool ?? {
      run: async (kind, task) => {
        const g = gen;
        await null;
        return JOBS[kind](task, w.io, { ...realEnv, now: w.now, sleep: () => { w.onSleep?.(); }, aborted: () => g !== gen });
      },
      abort: () => { gen++; },
      close: async () => {},
    };
    const engine = createEngine({ db, helper: w.helper, volumes, pool: inline, session, now: w.now, hooks, io: w.io, own, temps });
    const app = {
      db, volumes, engine, session, pool: inline,
      async check({ cand, refs, mode = 'clean' }) {
        const plan = await engine.makePlan({ mode, cand, refs });
        if (!plan.ok) return { plan, problems: plan.problems.map((p) => p.code) };
        engine.start(plan);
        await engine.idle();
        return { plan, ...app.result() };
      },
      result() {
        const view = engine.view();
        const states = {};
        for (const e of db.sql(`SELECT e.name, e.state, e.reason, d.rel FROM entries e JOIN dirs d ON d.id=e.dir_id WHERE e.side=0`).all()) {
          states[(e.rel ? e.rel + '\\' : '') + e.name] = e.reason ? `${e.state}/${e.reason}` : e.state;
        }
        const dirs = {};
        for (const d of db.sql('SELECT rel, verdict FROM dirs WHERE side=0').all()) dirs[d.rel] = d.verdict;
        return { view, states, dirs };
      },
      async close() { engine.stop(); await engine.idle(); volumes.stop(); await inline.close(); db.close(); },
    };
    return app;
  };
  w.cleanup = () => { if (!keep) try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 测试失败时数据库可能还开着，别盖住真正的错误 */ } };
  return w;
}

/** 建一台假电脑，跑完自动收拾 */
export async function withWorld(opts, fn) {
  const w = createWorld(opts);
  const apps = [];
  const boot = w.boot;
  w.boot = (o) => { const a = boot(o); apps.push(a); return a; };
  try { await fn(w); } finally {
    for (const a of apps) try { await a.close(); } catch { /* 已经关了 */ }
    w.cleanup();
  }
}

export const EF = { drives: { E: {}, F: {} } };
