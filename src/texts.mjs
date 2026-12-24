// All the wording people see lives here. The page only displays it and never draws its own conclusions.
// "disk" is the physical device, "drive" is what has a letter: two drives can sit on one disk.
import { otherOf } from './rules.mjs';

export const num = (n) => Number(n).toLocaleString('en-US');
const some = (n, one, many = `${one}s`) => `${num(n)} ${Number(n) === 1 ? one : many}`;
const files = (n) => some(n, 'file');
const items = (n) => some(n, 'item');
const pick = (n, one, many) => (Number(n) === 1 ? one : many);

export function bytes(n) {
  const u = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return i === 0 ? some(v, 'byte') : `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n) => String(n).padStart(2, '0');
export function when(ms) {
  const d = new Date(ms);
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()}, `}${two(d.getHours())}:${two(d.getMinutes())}`;
}

const gap = (n) => `${some(n, 'place')} in the reference could not be read and may hold copies of these files. Copying them out anyway does no harm.`;
const left = (n) => `${pick(n, 'was', 'were')} left behind by a copy that stopped partway (the name ends in “.unfinished-copy”, or “.未完成” from older versions). `
  + `Copying ${pick(n, 'it', 'them')} out still won’t count as a copy. Delete ${pick(n, 'it', 'them')} if you don’t need ${pick(n, 'it', 'them')}; to keep ${pick(n, 'it', 'them')}, rename ${pick(n, 'it', 'them')} first.`;

/**
 * The big heading. input: {mode, status, verdict, fresh, counts, asOf, refGaps, failCode}
 * Returns {tone, title, detail, lines}
 */
export function headline(x) {
  const gray = (title, detail, lines = []) => ({ tone: 'gray', title, detail, lines });
  if (x.status === 'failed') return gray('No result this time', failText(x.failCode));
  if (x.status !== 'concluded') return gray('The check didn’t finish', 'There is no result. When you start again, anything that can be reused won’t be read twice. Until then, please don’t change these files.');
  const c = x.counts;
  const clean = x.mode === 'clean';
  const n = otherOf(c) + c.dirProblems;
  const lines = [];
  const old = `This result is from ${when(x.asOf)}.`;
  if (!x.fresh && !['KEEP', 'UNSURE'].includes(x.verdict)) {
    return gray('This result has expired', `${old} Please check again${clean ? ' before you clear anything' : ''}.`);
  }
  if (!x.fresh) lines.push(`${old} Things may have changed since then.`);
  if (c.only > 0 && x.refGaps > 0) lines.push(gap(x.refGaps));
  const amber = (title, detail) => ({ tone: x.fresh ? 'amber' : 'gray', title, detail, lines });
  const all = pick(c.total, 'The one file here has a copy', `All ${num(c.total)} files here have a copy`);

  switch (x.verdict) {
    case 'CLEAR': {
      const proofLines = [`Verified ${when(x.asOf)}. If anything here or in the reference changes after that, check again.`];
      proofLines.push('Only file contents are compared, not names, dates, permissions or extra attached data.'
        + (clean ? ' If the reference is synced automatically, clearing this side may delete the files there too.' : ''));
      if (clean) {
        return c.sameDisk > 0
          ? { tone: 'green', title: 'OK to clear this folder, but don’t format or throw away this disk', detail: `${all}, but ${num(c.sameDisk)} of those copies ${pick(c.sameDisk, 'is', 'are')} also on this disk.`, lines: proofLines }
          : { tone: 'green', title: 'OK to clear', detail: `${all} with exactly the same contents in the reference.`, lines: proofLines };
      }
      return c.sameDisk > 0
        ? { tone: 'amber', title: `Everything has a copy, but ${num(c.sameDisk)} ${pick(c.sameDisk, 'is', 'are')} on the same disk`, detail: 'If that disk fails, you lose both. It’s best to back up to another disk as well.', lines: proofLines }
        : { tone: 'green', title: 'Everything is backed up', detail: `${all} with exactly the same contents in the backup.`, lines: proofLines };
    }
    case 'EXCEPT':
      if (c.sameDisk > 0) lines.push(clean ? 'Some of the copies are also on this disk, so don’t format it or throw it away.' : 'Some of the copies are on the same disk. If it fails, you lose both.');
      lines.push(`Verified ${when(x.asOf)}. If anything here or in the reference changes after that, check again.`);
      return amber(clean ? `Everything has a copy except ${items(c.notes)}` : `Everything is backed up except ${items(c.notes)}`,
        `${pick(c.notes, 'This is a system folder, a link, a small system file or this tool’s own records. It has no copy or wasn’t checked.', 'These are system folders, links, small system files or this tool’s own records. They have no copy or weren’t checked.')} Please take a look first.`);
    case 'KEEP': {
      const tail = n > 0 ? `, and ${items(n)} couldn’t be confirmed` : '';
      const them = pick(c.only, 'it', 'them');
      // Only leftovers of an interrupted copy: copying them again would never turn this green, so don't suggest it
      if (c.leftovers === c.only) return amber(`${clean ? 'Don’t clear it yet: ' : ''}${some(c.only, 'partly copied file')} ${pick(c.only, 'is', 'are')} ${clean ? 'only here' : 'not backed up'}${tail}`, `${pick(c.only, 'It', 'They')} ${left(c.only)}`);
      if (c.leftovers > 0) lines.push(`${num(c.leftovers)} of them ${left(c.leftovers)}`);
      return clean
        ? amber(`Don’t clear it yet: ${files(c.only)} ${pick(c.only, 'is', 'are')} only here${tail}`, `${bytes(c.bytesOnly)} in total. Copy ${them} out first, then check again.`)
        : amber(`${files(c.only)} ${pick(c.only, 'is', 'are')} not backed up${tail}`, `${bytes(c.bytesOnly)} in total. Copy ${them} to your backup drive, then check again.`);
    }
    case 'UNSURE':
      return clean
        ? amber(`Can’t say yet: ${items(n)} couldn’t be confirmed`, 'So far, no file was found that is only here. The reasons and what to do are below.')
        : amber(`Nothing missing found, but ${items(n)} couldn’t be confirmed`, 'The reasons and what to do are below.');
    case 'EMPTY':
      return c.notes > 0
        ? gray('There are no files to check here', `Only ${items(c.notes)}: small system files, system folders or links. Take a look before you clear it.`)
        : gray('There are no files to check here', 'Please make sure you picked the right place.');
    default:
      return gray('Can’t be sure', 'Please check again.');
  }
}

/** The label of one row in the folder tree. Returns {label, tone} */
export function rowLabel({ mode, verdict, fresh, counts: c }) {
  const n = otherOf(c) + c.dirProblems;
  const tone = fresh ? 'amber' : 'gray';
  switch (verdict) {
    case 'CLEAR':
      if (!fresh) return { label: 'Had copies back then', tone: 'gray' };
      if (mode === 'clean') return { label: c.sameDisk > 0 ? 'OK to clear, copies on same disk' : 'OK to clear', tone: 'green' };
      return c.sameDisk > 0 ? { label: 'Has copies, but on same disk', tone: 'amber' } : { label: 'All backed up', tone: 'green' };
    case 'EXCEPT': return { label: `Copies of all but ${items(c.notes)}`, tone };
    case 'KEEP': return { label: `${num(c.only)} ${mode === 'clean' ? 'only here' : 'not backed up'}${n > 0 ? `, ${num(n)} unconfirmed` : ''}`, tone };
    case 'UNSURE': return { label: `${num(n)} unconfirmed`, tone };
    case 'EMPTY': return { label: c.notes > 0 ? `Only ${some(c.notes, 'other item')}` : 'No files', tone: 'gray' };
    default: return { label: 'Can’t be sure', tone: 'gray' };
  }
}

const UNSURE = {
  CLOUD_ONLY: ['Online only', 'The contents aren’t on this PC. Opening the file would start a download, so it wasn’t opened.', 'In File Explorer, right-click it and choose “Always keep on this device”. Check again once it has downloaded.'],
  'UNPROVEN/REF_UNREAD': ['May have a copy, not verified', 'The reference has a file of the same size, but it is online only, in use or unreadable.', 'Make that file readable, then check again. You can also just copy this one out.'],
  'UNPROVEN/WITNESS_FAILED': ['Same contents found, but not verified', 'The copy is in use, has just changed, or is on a drive that doesn’t support verification.', 'Close the program that is using it, then check again.'],
  UNREADABLE: ['Can’t be read', 'You don’t have permission, or the disk had a read error.', 'If you can open it, copy it by hand first. Many read errors can mean the disk is about to fail.'],
  IN_USE: ['In use', 'Another program has it open.', 'Close that program, then check again.'],
  CHANGED: ['Changed during the check', 'The file was changed, added or moved while the check was running.', 'Wait until it stops changing, then check again.'],
  NAME_UNSAFE: ['Name can’t be identified reliably', 'The name has invalid characters, or another name in the same folder differs only in upper and lower case, so there’s no guarantee the right one gets opened. It may also be a folder.', 'Rename it in File Explorer, then check again.'],
  PENDING: ['Not processed', 'The program got no result for this file.', 'Check again.'],
};

export function unsureGroup(code) {
  const [title, why, fix] = UNSURE[code] ?? UNSURE[code.split('/')[0]] ?? UNSURE.PENDING;
  return { title, why, fix };
}

const DIRS = {
  DIR_DENIED: ['Your account has no permission to open it, so there’s no telling how many files are inside.', 'Open it in File Explorer, make sure you can see what’s inside, then check again.'],
  DIR_ERROR: ['Its contents can’t be listed.', 'Please open it and look for yourself.'],
  DIR_NAME: ['The name has invalid characters, or differs from a folder next to it only in upper and lower case. It wasn’t entered.', 'Rename it in File Explorer, then check again.'],
  CROSSING: ['It actually points to another drive or another place. It wasn’t entered.', 'Please open it and look for yourself.'],
  DIR_GONE: ['It disappeared during the check.', 'Please check again.'],
};
export function dirProblemText(code) {
  const [text, fix] = DIRS[code] ?? DIRS.DIR_ERROR;
  return { text, fix };
}

const STATE = {
  HAS_COPY: 'Has a copy', ONLY_HERE: 'Only here', JUNK: 'Small system file, no copy', LINK: 'Link, not followed', SYSTEM: 'Belongs to Windows or this tool, not checked',
  CLOUD_ONLY: 'Online only', UNPROVEN: 'Not verified', UNREADABLE: 'Can’t be read', IN_USE: 'In use', CHANGED: 'Changed', NAME_UNSAFE: 'Name can’t be identified reliably', PENDING: 'Not processed',
};
const REASON = {
  NO_SAME_SIZE: 'No file in the reference that could count as a copy has the same size.', NO_SAME_CONTENT: 'Files in the reference that could count as a copy have the same size but different contents.',
  LEFTOVER: `It ${left(1)}`,
  SAME_FILE: 'The one in the reference is just another name for the same file (a hard link), not a second copy.',
  EDITED: 'It was changed during the check.', NEW: 'It appeared during the check.', GONE: 'It disappeared during the check.', NO_ATTR: 'There was no way to tell whether it is online only, so it wasn’t opened.',
  ODD: 'It isn’t a regular file, or its details can’t be read.', REF_UNREAD: 'A file of the same size in the reference couldn’t be read.', WITNESS_FAILED: 'There is a file with the same contents, but verification failed.',
  EIO: 'The disk had a read error.', EPERM: 'No permission.', EACCES: 'No permission.', EBUSY: 'Another program has it open.',
};
export function stateText(state, reason) {
  return { state: STATE[state] ?? STATE.PENDING, reason: reason ? REASON[reason] ?? `System error: ${reason}` : '' };
}

const was = (a) => (a.was ? ` (it was at ${a.was} then)` : '');

/** Files in the reference that an earlier check called OK to clear, one entry per folder, for the user to tick what they will keep */
export function movedText(m) {
  const names = `${m.names.join(', ')}${m.count > m.names.length ? ' and more' : ''}`;
  return `${files(m.count)} ${m.deep ? 'inside, including subfolders' : 'directly in this folder'}: ${names}. `
    + (m.sure ? `Called OK to clear when you checked ${m.was} on ${when(m.date)}.` : `${pick(m.count, 'Looks', 'Look')} the same as what was called OK to clear when you checked ${m.was} on ${when(m.date)}, and there’s no way to tell whether ${pick(m.count, 'it is the same file', 'they are the same files')}.`)
    + (m.deep ? ' If you will only keep some of them, leave this unticked and use just the folders you will keep as the reference.' : '');
}

const PLAN = {
  NOT_LOCAL: () => 'Only drives in this PC and USB drives are supported, not network locations. Please pick a place that starts like C:\\.',
  NO_ANSWER: () => 'This drive isn’t responding. It may have a loose connection, or may just be waking up. Wait a few seconds, then click “Try again”. If that doesn’t help, unplug it and plug it back in.',
  NO_REAL_DISK: () => 'No physical disk was found behind it, so it may be a cloud drive or a virtual drive. Reading it could start downloads, so it can’t be used.',
  BAD_FS: () => 'This drive format isn’t supported. NTFS, exFAT and FAT32 are.',
  NOT_FOUND: () => 'This folder can’t be found.',
  CROSSING: () => 'This folder is actually on another drive. Please pick that drive directly.',
  IO_MISMATCH: () => 'This folder is actually on another drive. Please pick that drive directly.',
  PASSING: () => 'This is a recycle bin or a folder left by an old system. It will be cleaned up automatically sooner or later, so it can’t be a reference.',
  RECYCLE: () => 'The recycle bin and system folders can’t be picked.',
  NO_REF: () => 'No reference location picked yet.',
  REF_INSIDE_CAND: () => 'The reference can’t be the place you are checking, or be inside it. Clearing it would remove both.',
  REF_PROMISED: (a) => `You checked ${a.path} with “Clear an old drive” on ${when(a.date)}${was(a)}. If you are going to clear all of it, it can’t be a reference. If not, use the button below to continue. Files inside that were called OK to clear will be listed after the check, so you can say which ones you will keep.`,
  PROMISED_INSIDE_REF: (a) => `You checked ${a.path}, which is in the reference, with “Clear an old drive” on ${when(a.date)}${was(a)}. It is skipped this time and doesn’t count as a copy.`,
  CAND_INSIDE_REF: () => 'The place you are checking is inside the reference. It will be skipped when looking for copies.',
  NESTED_REF: () => 'It is already inside another reference, so only the outer one is used.',
  SAME_DISK: () => 'It is on the same disk as the place you are checking. If that disk fails, you lose both.',
  REREAD: (a) => `${a.path} has to be read again: drives with this format are read from the start on every check, unless you clicked “Stop” partway. You can check a large drive folder by folder.`,
  ONEDRIVE: () => 'This place is in OneDrive. Deleting files here also deletes them from the cloud and your other PCs.',
  DEST_INSIDE: () => 'This place is inside the folder you are about to clear, so it would be removed too. Please pick another one.',
  DEST_PROMISED: (a) => `You checked ${a.path} with “Clear an old drive” on ${when(a.date)}${was(a)}. The files you copy in need to stay there. If you still plan to clear the place you picked, choose another one.`,
  ONLY_UNSURE: (a) => `No file is known to be only here, but ${files(a.count)} couldn’t be confirmed. To copy ${pick(a.count, 'it', 'them')}, tick the box above.`,
  CANT_COPY: (a) => `There are no files to copy. ${files(a.count)} couldn’t be confirmed and can’t be copied for you (online only, or the name can’t be identified reliably). Please open ${pick(a.count, 'it', 'them')} yourself.`,
  DB_FULL: () => 'The drive that holds the check records is full (usually C:), so they can’t be saved. Please free up some space and try again.',
  NO_SPACE: (a) => `Not enough space: ${bytes(a.short)} short.`,
  NOTHING: () => 'There are no files that need copying.',
  TOO_BIG: (a) => `${files(a.count)} ${pick(a.count, 'is', 'are')} 4 GB or larger. This drive (FAT32) can’t hold ${pick(a.count, 'it, so it', 'them, so they')} won’t be copied. Please use an NTFS or exFAT drive.`,
};
export function planText(code, args = {}) {
  return (PLAN[code] ?? (() => `This place can’t be used (${code}).`))(args);
}

const FAIL = {
  DB_FULL: PLAN.DB_FULL(),
  DISK_LOST: 'A disk was disconnected, or the PC went to sleep. There is no result this time. Plug it back in and check again.',
  HELPER_LOST: 'The Windows helper stopped, so there was no way to tell which files are online only, and the check was stopped. Please restart the program.',
  BALANCE: 'The totals don’t add up, so there is no result this time. Please check again.',
};
export function failText(code) {
  return FAIL[code] ?? `The program ran into an error, so there is no result this time. (${code ?? 'unknown'})`;
}

const COPY_FAIL = {
  CHANGED: 'The file is different from when it was checked, so it wasn’t copied.', CLOUD: 'It is online only, so it wasn’t opened.', NO_ATTR: 'There was no way to tell whether it is online only, so it wasn’t opened.',
  STOPPED: 'Copying stopped partway, so it doesn’t count. You can delete the “.unfinished-copy” file it left.', EEXIST: 'A file with this name already exists there and wasn’t overwritten.', VERIFY: 'It was read back after writing and the contents don’t match.', EIO: 'The disk had a read error.', EPERM: 'No permission.', EACCES: 'No permission.',
  EBUSY: 'Another program has it open.', ENOSPC: 'The destination drive is full.', ENOENT: 'The file is gone.', TOO_BIG: 'It is 4 GB or larger, which FAT32 can’t hold.', WAITING: 'Copying stopped before its turn.', DISK_LOST: 'A disk was disconnected.',
};
export function copyFailText(code) { return COPY_FAIL[code] ?? `System error: ${code ?? 'unknown'}.`; }

export function copyTitle({ status, done, failed, total, code, skipped = 0 }) {
  const rest = skipped > 0 ? `. ${num(skipped)} more ${pick(skipped, 'is', 'are')} 4 GB or larger and ${pick(skipped, 'wasn’t', 'weren’t')} copied` : '';
  if (status === 'planned') return `Ready to copy ${files(total)}`;
  if (status === 'running') return `Copying ${num(done + failed)} / ${num(total)}`;
  if (status === 'stopped') return `Stopped, ${num(done)} copied`;
  if (status === 'failed') return `Copying was interrupted: ${copyFailText(code)} ${num(done)} copied`;
  return failed > 0 ? `${num(done)} copied, ${num(failed)} failed${rest}` : `${files(done)} copied, contents verified${rest}`;
}

export const PHASES = [
  ['scan', 'Find files'], ['read', 'Read contents'], ['prove', 'Verify pairs'], ['recheck', 'Look again'], ['conclude', 'Add up'],
];
