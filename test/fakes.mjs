// A make-believe PC for the tests: each drive letter is a folder in the temporary directory.
// All file system operations are real (real locks, hard links, junctions). Only the disk number, format, USN and cloud flag can be set at will.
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
    const d = { letter, guid: `Volume{fake-${letter}}`, fs: 'NTFS', label: `Drive ${letter}`, size: 1e12, free: 5e11, diskNo: n, bus: 7, usn: true, online: true, serial: BigInt(1000 + n), dir: `${root}\\${letter}`, ...o };
    fs.mkdirSync(d.dir, { recursive: true });
    map.set(letter, d);
  }
  const w = {
    root, drives: map, opens: [], bytesRead: 0, calls: 0,
    attr: new Map(), // Displayed path -> attributes, or null (couldn't be looked up)
    onCall: null, // (op, displayed path) => throws, or does nothing
    patchStat: null, // (displayed path, st) => void
    patchNames: null, // (displayed path, names) => names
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

  // ---- Putting files in place ----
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

  // ---- Running the program once ----
  /** Changes a drive letter the way Windows does; optionally the volume GUID too (a memory card in another reader) */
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
  w.cleanup = () => { if (!keep) try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* When a test fails the database may still be open; don't hide the real error */ } };
  return w;
}

/** Sets up a make-believe PC and cleans up afterwards */
export async function withWorld(opts, fn) {
  const w = createWorld(opts);
  const apps = [];
  const boot = w.boot;
  w.boot = (o) => { const a = boot(o); apps.push(a); return a; };
  try { await fn(w); } finally {
    for (const a of apps) try { await a.close(); } catch { /* Already closed */ }
    w.cleanup();
  }
}

export const EF = { drives: { E: {}, F: {} } };
