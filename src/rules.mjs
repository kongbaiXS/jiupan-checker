// 全部判定都在这里。只有 HAS_COPY 算有副本，其他任何状态（包括以后新增的）都会挡住「可以清空」。

export const CLOUD_MASK = 0x441000; // RECALL_ON_DATA_ACCESS | RECALL_ON_OPEN | OFFLINE
export const EXLOCK = 0x10000000; // libuv 的 UV_FS_O_EXLOCK，Node 没有公开
export const SEQ = 0x20; // 顺序读提示
export const GATE_TTL = 10_000;
export const REF_HASH_MAX_AGE = 24 * 3600_000;
export const CAND_HASH_MAX_AGE = 30 * 24 * 3600_000;
export const FRESH_MS = 60 * 60_000;
export const WATCH_MS = 2_000;
export const WATCH_GAP_MS = 30_000;
export const WITNESS_MAX = 8;
export const READ_BUF = 1024 * 1024;
export const FRESH_WRITE_MS = 5_000;

export const FILE_STATES = [
  'PENDING', 'HAS_COPY', 'ONLY_HERE', 'JUNK', 'LINK', 'SYSTEM',
  'CLOUD_ONLY', 'UNPROVEN', 'UNREADABLE', 'IN_USE', 'CHANGED', 'NAME_UNSAFE',
];
export const NOTE_STATES = ['LINK', 'SYSTEM', 'JUNK'];
export const VERDICTS = ['INCOMPLETE', 'KEEP', 'UNSURE', 'EMPTY', 'EXCEPT', 'CLEAR'];

const JUNK_NAMES = new Set(['desktop.ini', 'thumbs.db', 'ehthumbs.db', '.ds_store']);
const JUNK_MAX = 1024 * 1024;

/** 会让整次核对没有结论的错误 */
export class RunError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
}

export function isCloud(attr) {
  return attr !== null && attr !== undefined && (attr & CLOUD_MASK) !== 0;
}

/** 以前算过的指纹能不能沿用 */
export function reusable(row, { ident, stamp, side, now }) {
  if (!row || !stamp) return false;
  if (row.ident !== ident || row.stamp !== stamp) return false;
  const age = now - row.read_at;
  if (!(age >= 0)) return false;
  return age <= (side === 1 ? REF_HASH_MAX_AGE : CAND_HASH_MAX_AGE);
}

/** 本程序复制到一半停下时留下的文件 */
export const isLeftover = (name) => /\.未完成[2-9]?$/.test(name);

/**
 * 一个候选文件的最终状态。
 * f: { kind, name, size, nameUnsafe, recheck, seen, attr, hashState, hashCode,
 *      sizeInRef, refUnread, matched, proof }
 */
export function fileState(f) {
  const r = rawState(f);
  if (r.state === 'ONLY_HERE' && isLeftover(f.name)) return { state: r.state, reason: 'LEFTOVER' };
  if (r.state === 'ONLY_HERE' && JUNK_NAMES.has(f.name.toLowerCase()) && f.size <= JUNK_MAX) {
    return { state: 'JUNK', reason: r.reason };
  }
  return r;
}

function rawState(f) {
  const is = (state, reason = null) => ({ state, reason });
  if (f.kind === 'system') return f.seen === 2 ? is('SYSTEM') : is('CHANGED', 'GONE');
  if (f.kind === 'link') return f.recheck || f.seen !== 2 ? is('CHANGED', f.recheck ?? 'GONE') : is('LINK');
  if (f.nameUnsafe) return is('NAME_UNSAFE');
  if (f.kind !== 'file') return is('UNREADABLE', 'ODD');
  if (f.recheck) return is('CHANGED', f.recheck);
  if (f.seen !== 2) return is('CHANGED', 'GONE');
  if (isCloud(f.attr) || f.hashState === 'cloud') return is('CLOUD_ONLY');
  if (!f.sizeInRef) return is('ONLY_HERE', 'NO_SAME_SIZE');
  if (f.hashState === 'no_attr') return is('UNREADABLE', 'NO_ATTR');
  if (f.hashState === 'in_use') return is('IN_USE', f.hashCode ?? null);
  if (f.hashState === 'changed') return is('CHANGED', f.hashCode ?? 'EDITED');
  if (f.hashState === 'unreadable') return is('UNREADABLE', f.hashCode ?? null);
  if (f.hashState !== 'ok') return is('PENDING');
  if (!f.matched) return f.refUnread ? is('UNPROVEN', 'REF_UNREAD') : is('ONLY_HERE', 'NO_SAME_CONTENT');
  if (f.proof === 'ok') return is('HAS_COPY');
  if (f.proof === 'same_only' && !f.refUnread) return is('ONLY_HERE', 'SAME_FILE');
  if (f.proof === 'c_busy') return is('IN_USE');
  if (f.proof === 'c_changed') return is('CHANGED', 'EDITED');
  if (f.proof === 'w_failed' || f.proof === 'same_only') return is('UNPROVEN', 'WITNESS_FAILED');
  return is('PENDING');
}

/** 没能确认的数量只用减法得到，程序没预料到的状态会自动落在这里 */
export function otherOf(c) {
  return c.total - c.verified - c.only - c.notes;
}

export function folderVerdict(c, runOk) {
  if (runOk !== true) return 'INCOMPLETE';
  const nums = [c.total, c.verified, c.only, c.notes, c.dirProblems];
  if (!nums.every((n) => Number.isSafeInteger(n) && n >= 0)) return 'UNSURE';
  if (c.only > 0) return 'KEEP';
  if (c.dirProblems > 0 || otherOf(c) !== 0) return 'UNSURE';
  if (c.verified === 0) return 'EMPTY';
  if (c.notes > 0) return 'EXCEPT';
  if (c.verified === c.total) return 'CLEAR';
  return 'UNSURE';
}

/**
 * 结论现在还作不作数。
 * run: { status, revoked, session, concluded_at, epochs }；ctx: { now, session, isLatest, epochOf }
 */
export function isFresh(run, ctx) {
  if (!run || run.status !== 'concluded' || run.revoked) return false;
  if (run.session !== ctx.session || ctx.isLatest !== true) return false;
  const age = ctx.now - run.concluded_at; // 下结论前已经把候选和用到的副本又查过一遍
  if (!(age >= 0 && age <= FRESH_MS)) return false;
  if (!Array.isArray(run.epochs) || run.epochs.length === 0) return false;
  return run.epochs.every(([key, epoch]) => ctx.epochOf(key) === epoch);
}

export function extOf(name) {
  const i = name.lastIndexOf('.');
  return i > 0 && i < name.length - 1 ? name.slice(i + 1).toLowerCase() : '';
}

/** rows: [{ext, state, n}]，只含普通文件 */
export function extReport(rows) {
  const by = new Map();
  for (const { ext, state, n } of rows) {
    const e = by.get(ext) ?? { ext, total: 0, copied: 0, only: 0, unsure: 0, missing: false };
    e.total += n;
    if (state === 'HAS_COPY') e.copied += n;
    else if (state === 'ONLY_HERE') e.only += n;
    else if (!NOTE_STATES.includes(state)) e.unsure += n;
    by.set(ext, e);
  }
  for (const e of by.values()) e.missing = e.copied === 0 && e.only > 0;
  return [...by.values()].sort((a, b) => b.missing - a.missing || b.only - a.only || b.total - a.total);
}
