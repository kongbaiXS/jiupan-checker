// The local database: details of the latest check, past results and reusable fingerprints.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { CAND_HASH_MAX_AGE } from './rules.mjs';

// CHECK has to use IS here: with =, a NULL column makes the whole constraint NULL, which lets the row through.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs(
  id INTEGER PRIMARY KEY,
  mode TEXT NOT NULL CHECK(mode IN ('clean','backup')),
  status TEXT NOT NULL CHECK(status IN ('running','concluded','stopped','failed')),
  fail_code TEXT, session TEXT NOT NULL,
  roots TEXT NOT NULL,
  cand_vol TEXT NOT NULL, cand_rel TEXT NOT NULL, cand_ino TEXT NOT NULL, cand_fs TEXT NOT NULL, cand_born TEXT NOT NULL,
  started_at INTEGER NOT NULL, as_of INTEGER, concluded_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0, skipped TEXT,
  totals TEXT, verdict TEXT, epochs TEXT);
CREATE TABLE IF NOT EXISTS dirs(
  id INTEGER PRIMARY KEY, side INTEGER NOT NULL, root_ix INTEGER NOT NULL,
  parent_id INTEGER, name TEXT NOT NULL, rel TEXT NOT NULL,
  problem TEXT, seen INTEGER NOT NULL DEFAULT 1,
  total INTEGER, verified INTEGER, only_here INTEGER, notes INTEGER, other INTEGER,
  dir_problems INTEGER, same_disk INTEGER, bytes_only INTEGER, verdict TEXT,
  UNIQUE(side, root_ix, rel));
CREATE INDEX IF NOT EXISTS d_parent ON dirs(parent_id);
CREATE TABLE IF NOT EXISTS entries(
  id INTEGER PRIMARY KEY, side INTEGER NOT NULL, root_ix INTEGER NOT NULL,
  dir_id INTEGER NOT NULL, name TEXT NOT NULL, ext TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('file','link','system','odd')),
  size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, ident TEXT NOT NULL, blocks INTEGER NOT NULL,
  attr INTEGER, name_unsafe INTEGER NOT NULL DEFAULT 0,
  hash_state TEXT NOT NULL DEFAULT 'none', hash_code TEXT, sha BLOB, stamp TEXT,
  proof TEXT, witness_id INTEGER, same_disk INTEGER NOT NULL DEFAULT 0,
  recheck TEXT, seen INTEGER NOT NULL DEFAULT 1, fid TEXT,
  state TEXT NOT NULL DEFAULT 'PENDING', reason TEXT,
  UNIQUE(dir_id, name),
  CHECK(state IS NOT 'HAS_COPY' OR (side IS 0 AND kind IS 'file' AND sha IS NOT NULL
    AND stamp IS NOT NULL AND proof IS 'ok' AND witness_id IS NOT NULL AND seen IS 2 AND recheck IS NULL)));
CREATE INDEX IF NOT EXISTS e_match ON entries(side, size, sha);
CREATE INDEX IF NOT EXISTS e_state ON entries(side, state, id);
CREATE TABLE IF NOT EXISTS copies(
  entry_id INTEGER PRIMARY KEY, copy_id INTEGER NOT NULL, dest_rel TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting', reason TEXT, sha TEXT);
-- Every file ever called OK to clear. Wherever it is moved later, it can't serve as a copy of another file.
CREATE TABLE IF NOT EXISTS disks(id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS cleared(
  disk INTEGER NOT NULL, fid TEXT NOT NULL, run_id INTEGER NOT NULL, PRIMARY KEY(disk, fid)) WITHOUT ROWID;
-- The one exception: files the user ticked as kept. Valid only for this file, on this drive, in this place; if it is moved away, ask again.
-- On drives without file IDs two files may be impossible to tell apart, so born is stored as well: when the folder it is in was created
CREATE TABLE IF NOT EXISTS spared(
  vol TEXT NOT NULL, fid TEXT NOT NULL, rel TEXT NOT NULL, born TEXT NOT NULL, PRIMARY KEY(vol, fid, rel, born)) WITHOUT ROWID;
-- Files called OK to clear that the latest check came across in the reference. When sure is 0 it only looks the same and may not be the same one
CREATE TABLE IF NOT EXISTS moved(
  id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL, vol TEXT NOT NULL, sure INTEGER NOT NULL, dir TEXT NOT NULL,
  fid TEXT NOT NULL, name TEXT NOT NULL, born TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS hash_cache(
  vol TEXT NOT NULL, rel TEXT NOT NULL, ident TEXT NOT NULL, stamp TEXT NOT NULL,
  sha BLOB NOT NULL, read_at INTEGER NOT NULL, PRIMARY KEY(vol, rel)) WITHOUT ROWID;
`;

// Add 1 whenever the tables above change. Data files from older versions have different columns and can't be used any further
const VERSION = 2;

function connect(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-65536;');
    const ok = db.prepare('PRAGMA quick_check').get();
    if (Object.values(ok)[0] !== 'ok') throw Object.assign(new Error('damaged'), { damaged: true });
    const old = db.prepare('PRAGMA user_version').get().user_version;
    if (old !== VERSION && db.prepare(`SELECT 1 FROM sqlite_master WHERE name='runs'`).get()) throw Object.assign(new Error('version'), { damaged: true });
    db.exec(`PRAGMA user_version=${VERSION}`); // Write the version before creating the tables: if the power fails halfway, the next start carries on
    db.exec(SCHEMA);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

export function openDb(file, { session, now = Date.now } = {}) {
  let db;
  let recovered = null;
  try {
    db = connect(file);
  } catch (e) {
    // 11 = damaged, 26 = not a database. Being locked by another process (5) isn't damage and is thrown as usual.
    if (!e.damaged && e.errcode !== 11 && e.errcode !== 26) throw e;
    recovered = `${file.replace(/\.db$/, '')}.bad-${now()}.db`;
    moveOwnFile(file, recovered);
    for (const s of ['-wal', '-shm']) if (fs.existsSync(file + s)) moveOwnFile(file + s, recovered + s);
    db = connect(file);
  }
  const cache = new Map();
  const sql = (text) => {
    let s = cache.get(text);
    if (!s) cache.set(text, (s = db.prepare(text)));
    return s;
  };
  db.exec(`UPDATE runs SET status='stopped' WHERE status='running'`);
  if (recovered) sql(`INSERT OR REPLACE INTO meta VALUES('lost_at', ?)`).run(now());
  sql(`DELETE FROM hash_cache WHERE (stamp LIKE 's:%' AND stamp NOT LIKE ?) OR read_at < ?`).run(`s:${session}:%`, now() - CAND_HASH_MAX_AGE);

  let depth = 0;
  // When the disk is full SQLite rolls back by itself; rolling back again would throw and hide the real cause
  const undo = () => { try { db.exec('ROLLBACK'); } catch { /* Already rolled back */ } };
  const tx = (fn) => {
    if (depth) return fn();
    db.exec('BEGIN');
    depth = 1;
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      undo();
      throw e;
    } finally { depth = 0; }
  };
  return {
    tx,
    sql,
    recovered,
    /** When the earlier records were lost to damage. null once the user has clicked “Got it” */
    lostAt: () => sql(`SELECT value FROM meta WHERE key='lost_at'`).get()?.value ?? null,
    forgetLost() { sql(`DELETE FROM meta WHERE key='lost_at'`).run(); },
    exec: (t) => db.exec(t),
    /** A long transaction that can yield partway, used only in the last step of a check */
    async longTx(fn) {
      db.exec('BEGIN');
      depth = 1;
      try {
        const r = await fn();
        db.exec('COMMIT');
        return r;
      } catch (e) {
        undo();
        throw e;
      } finally { depth = 0; }
    },
    /** Disk identifiers are long, so a short number stands in for them across hundreds of thousands of rows */
    diskId(key) {
      sql('INSERT OR IGNORE INTO disks(key) VALUES(?)').run(key);
      return sql('SELECT id FROM disks WHERE key=?').get(key).id;
    },
    resetDetails() { tx(() => db.exec('DELETE FROM copies; DELETE FROM moved; DELETE FROM entries; DELETE FROM dirs;')); },
    /** On drives without a change journal (USN), fingerprints are reused only when the user clicked Stop and then carries on */
    forgetWeak() { sql(`DELETE FROM hash_cache WHERE stamp LIKE 's:%'`).run(); },
    cacheGet: (vol, rel) => sql('SELECT ident, stamp, sha, read_at FROM hash_cache WHERE vol=? AND rel=?').get(vol, rel),
    cachePut: (r) => sql(`INSERT INTO hash_cache(vol,rel,ident,stamp,sha,read_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(vol,rel) DO UPDATE SET ident=excluded.ident, stamp=excluded.stamp, sha=excluded.sha, read_at=excluded.read_at`)
      .run(r.vol, r.rel, r.ident, r.stamp, r.sha, r.readAt),
    close() { cache.clear(); db.close(); },
  };
}

/** Only moves the program's own damaged database aside; never touches user files */
function moveOwnFile(from, to) {
  fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(from, '');
}
