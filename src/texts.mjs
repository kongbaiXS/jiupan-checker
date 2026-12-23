// 全部给人看的中文都在这里。页面只显示，不自己推断结论。
import { otherOf } from './rules.mjs';

export const num = (n) => Number(n).toLocaleString('en-US');

export function bytes(n) {
  const u = ['字节', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return i === 0 ? `${v} 字节` : `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}

const two = (n) => String(n).padStart(2, '0');
export function when(ms) {
  const d = new Date(ms);
  return `${d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日 ${two(d.getHours())}:${two(d.getMinutes())}`;
}

const GAP = '参照里有 {n} 处没读到，里面也许有这些文件的副本。照样复制出来不会错。';

/**
 * 大标题。input: {mode, status, verdict, fresh, counts, asOf, refGaps, failCode}
 * 返回 {tone, title, detail, lines}
 */
export function headline(x) {
  const gray = (title, detail, lines = []) => ({ tone: 'gray', title, detail, lines });
  if (x.status === 'failed') return gray('这次没有结论', failText(x.failCode));
  if (x.status !== 'concluded') return gray('还没核对完', '没有结论。重新开始时，能沿用的内容不会再读。在那之前，请别改动这些文件。');
  const c = x.counts;
  const clean = x.mode === 'clean';
  const n = otherOf(c) + c.dirProblems;
  const lines = [];
  const old = `这是 ${when(x.asOf)} 的结果。`;
  if (!x.fresh && !['KEEP', 'UNSURE'].includes(x.verdict)) {
    return gray('这个结论已经过期', `${old}${clean ? '清空前请' : '请'}重新核对一次。`);
  }
  if (!x.fresh) lines.push(`${old}现在的情况可能已经变了。`);
  if (c.only > 0 && x.refGaps > 0) lines.push(GAP.replace('{n}', num(x.refGaps)));
  const amber = (title, detail) => ({ tone: x.fresh ? 'amber' : 'gray', title, detail, lines });

  switch (x.verdict) {
    case 'CLEAR': {
      const proofLines = [`复核于 ${when(x.asOf)}。之后动过这里或参照位置，请重新核对。`];
      proofLines.push('只比较文件内容，不包括文件名、日期、权限和附加信息。'
        + (clean ? '如果参照是自动同步来的，这里清空后那边也可能跟着删。' : ''));
      if (clean) {
        return c.sameDisk > 0
          ? { tone: 'green', title: '可以清空这个文件夹，但别格式化或丢掉这块硬盘', detail: `这里的 ${num(c.total)} 个文件都有副本，但其中 ${num(c.sameDisk)} 个的副本也在这块硬盘上。`, lines: proofLines }
          : { tone: 'green', title: '可以清空', detail: `这里的 ${num(c.total)} 个文件，在参照位置都有内容完全相同的副本。`, lines: proofLines };
      }
      return c.sameDisk > 0
        ? { tone: 'amber', title: `都有副本，但有 ${num(c.sameDisk)} 个在同一块硬盘上`, detail: '硬盘坏了会一起丢。最好再备份到另一块盘。', lines: proofLines }
        : { tone: 'green', title: '都备份好了', detail: `这里的 ${num(c.total)} 个文件，在备份位置都有内容完全相同的副本。`, lines: proofLines };
    }
    case 'EXCEPT':
      if (c.sameDisk > 0) lines.push(clean ? '部分副本也在这块硬盘上，别格式化或丢掉它。' : '部分副本在同一块硬盘上，硬盘坏了会一起丢。');
      lines.push(`复核于 ${when(x.asOf)}。之后动过这里或参照位置，请重新核对。`);
      return amber(clean ? `除了 ${num(c.notes)} 项，其余文件都有副本` : `除了 ${num(c.notes)} 项，都备份好了`,
        `这 ${num(c.notes)} 项是系统文件夹、链接、系统小文件或本工具自己的记录，没有副本或没有核对。请先看一眼。`);
    case 'KEEP': {
      const tail = n > 0 ? `，还有 ${num(n)} 处没能确认` : '';
      // 全是复制到一半留下的：再复制一遍也不会变绿，不能叫人去复制
      if (c.leftovers === c.only) return amber(`${clean ? '先别清空：' : ''}有 ${num(c.only)} 个没复制完的文件${clean ? '只在这里' : '没备份'}${tail}`, REASON.LEFTOVER);
      if (c.leftovers > 0) lines.push(`其中 ${num(c.leftovers)} 个${REASON.LEFTOVER}`);
      return clean
        ? amber(`先别清空：有 ${num(c.only)} 个文件只在这里${tail}`, `共 ${bytes(c.bytesOnly)}。先把它们复制出来，再重新核对。`)
        : amber(`有 ${num(c.only)} 个文件没备份${tail}`, `共 ${bytes(c.bytesOnly)}。把它们复制到备份盘，再重新核对。`);
    }
    case 'UNSURE':
      return clean
        ? amber(`还不能下结论：有 ${num(n)} 处没能确认`, '目前没有发现只在这里的文件。下面写了原因和办法。')
        : amber(`没发现漏掉的，但有 ${num(n)} 处没能确认`, '下面写了原因和办法。');
    case 'EMPTY':
      return c.notes > 0
        ? gray('这里没有可以核对的文件', `只有 ${num(c.notes)} 项系统小文件、系统文件夹或链接。清空前请先看一眼。`)
        : gray('这里没有可以核对的文件', '请看看是不是选错了位置。');
    default:
      return gray('不能确定', '请重新核对一次。');
  }
}

/** 文件夹树里一行的标签。返回 {label, tone} */
export function rowLabel({ mode, verdict, fresh, counts: c }) {
  const n = otherOf(c) + c.dirProblems;
  const tone = fresh ? 'amber' : 'gray';
  switch (verdict) {
    case 'CLEAR':
      if (!fresh) return { label: '当时都有副本', tone: 'gray' };
      if (mode === 'clean') return { label: c.sameDisk > 0 ? '可以清空，副本在同一块硬盘' : '可以清空', tone: 'green' };
      return c.sameDisk > 0 ? { label: '有副本，但在同一块硬盘', tone: 'amber' } : { label: '都备份好了', tone: 'green' };
    case 'EXCEPT': return { label: `除 ${num(c.notes)} 项外都有副本`, tone };
    case 'KEEP': return { label: `${num(c.only)} 个${mode === 'clean' ? '只在这里' : '没备份'}${n > 0 ? `，${num(n)} 处没能确认` : ''}`, tone };
    case 'UNSURE': return { label: `${num(n)} 处没能确认`, tone };
    case 'EMPTY': return { label: c.notes > 0 ? `只有 ${num(c.notes)} 项附注` : '没有文件', tone: 'gray' };
    default: return { label: '不能确定', tone: 'gray' };
  }
}

const UNSURE = {
  CLOUD_ONLY: ['仅在云端', '内容不在这台电脑上。打开会触发下载，所以没有打开。', '在资源管理器里右键选“始终保留在此设备上”，下载完再重新核对。'],
  'UNPROVEN/REF_UNREAD': ['可能有副本，但没核实', '参照里有同样大小的文件，但它仅在云端、被占用或读不出来。', '先让参照里的文件能读，再重新核对。也可以直接复制出来。'],
  'UNPROVEN/WITNESS_FAILED': ['找到了相同内容，但复核没成功', '副本正被占用、刚变过，或这块盘不支持复核。', '关掉正在用它的程序，再重新核对。'],
  UNREADABLE: ['读不出来', '没有权限，或磁盘读取出错。', '能打开就先手动复制一份。读取出错较多时，盘可能快坏了。'],
  IN_USE: ['正被占用', '有程序开着它。', '关掉那个程序，再重新核对。'],
  CHANGED: ['核对期间有变化', '文件在核对时被改动、新增或移走。', '等它不再变化，再重新核对。'],
  NAME_UNSAFE: ['名字无法可靠识别', '名字含异常字符，或同一文件夹里有只差大小写的名字，不能保证打开的是它。它也可能是一个文件夹。', '在资源管理器里改个名字，再重新核对。'],
  PENDING: ['没处理完', '程序没有得到这个文件的结果。', '重新核对。'],
};

export function unsureGroup(code) {
  const [title, why, fix] = UNSURE[code] ?? UNSURE[code.split('/')[0]] ?? UNSURE.PENDING;
  return { title, why, fix };
}

const DIRS = {
  DIR_DENIED: ['现在的账户没有权限，里面有多少文件不知道。', '在资源管理器里打开它，确认能看到内容后重新核对。'],
  DIR_ERROR: ['列不出里面的内容。', '请自己打开看一眼。'],
  DIR_NAME: ['名字含异常字符，或和旁边的文件夹只差大小写，没有进入。', '在资源管理器里改个名字，再重新核对。'],
  CROSSING: ['它其实指向别的盘或别的位置，没有进入。', '请自己打开看一眼。'],
  DIR_GONE: ['核对期间不见了。', '重新核对一次。'],
};
export function dirProblemText(code) {
  const [text, fix] = DIRS[code] ?? DIRS.DIR_ERROR;
  return { text, fix };
}

const STATE = {
  HAS_COPY: '有副本', ONLY_HERE: '只在这里', JUNK: '系统小文件，没有副本', LINK: '链接，没有跟进', SYSTEM: '系统或本工具自己的文件，没有核对',
  CLOUD_ONLY: '仅在云端', UNPROVEN: '没能核实', UNREADABLE: '读不出来', IN_USE: '正被占用', CHANGED: '有变化', NAME_UNSAFE: '名字无法可靠识别', PENDING: '没处理完',
};
const REASON = {
  NO_SAME_SIZE: '参照里能算作副本的文件，没有一个和它一样大。', NO_SAME_CONTENT: '参照里能算作副本的文件，有一样大的，但内容不同。',
  LEFTOVER: '名字以“.未完成”结尾，是复制到一半停下时留下的，复制出来也不会算作副本。不要就删掉；要留就先改个名字。',
  SAME_FILE: '参照里的那个只是同一个文件的另一个名字（硬链接），不是另一份。',
  EDITED: '核对期间被改动。', NEW: '核对期间新出现。', GONE: '核对期间不见了。', NO_ATTR: '没能查到它是不是仅在云端，所以没有打开。',
  ODD: '不是普通文件，或读不到它的信息。', REF_UNREAD: '参照里有同样大小的文件没读成。', WITNESS_FAILED: '有相同内容的文件，但复核没成功。',
  EIO: '磁盘读取出错。', EPERM: '没有权限。', EACCES: '没有权限。', EBUSY: '有程序开着它。',
};
export function stateText(state, reason) {
  return { state: STATE[state] ?? STATE.PENDING, reason: reason ? REASON[reason] ?? `系统错误：${reason}` : '' };
}

const was = (a) => (a.was ? `，当时的位置是 ${a.was}` : '');

/** 参照里碰到以前说过可以清空的文件，每个文件夹一条，让用户勾选会保留的 */
export function movedText(m) {
  const names = `${m.names.join('、')}${m.count > m.names.length ? ' 等' : ''}`;
  return `${m.deep ? '里面（包括子文件夹）' : '直接放在这里'}的 ${num(m.count)} 个文件：${names}。`
    + (m.sure ? `${when(m.date)} 核对 ${m.was} 时说过可以清空。` : `和 ${when(m.date)} 核对 ${m.was} 时说过可以清空的文件看起来一样，分不清是不是同一份。`)
    + (m.deep ? '只留其中一部分的话，不要勾选，改用要留的那几个文件夹当参照。' : '');
}

const PLAN = {
  NOT_LOCAL: () => '只支持电脑里的盘和 USB 盘，不支持网络位置。请选 C:\\ 这样开头的位置。',
  NO_ANSWER: () => '这块盘没有回应，可能接触不良，或刚从休眠中醒来。请过几秒再检查一次；还不行，就拔下来重新插好。',
  NO_REAL_DISK: () => '找不到它对应的真实硬盘，可能是网盘或虚拟盘。读取可能触发下载，所以不能选。',
  BAD_FS: () => '不支持这种磁盘格式。支持 NTFS、exFAT 和 FAT32。',
  NOT_FOUND: () => '找不到这个文件夹。',
  CROSSING: () => '这个文件夹其实在另一个盘上。请直接选那个盘。',
  IO_MISMATCH: () => '这个文件夹其实在另一个盘上。请直接选那个盘。',
  PASSING: () => '这是回收站或旧系统留下的文件夹，迟早会被自动清掉，不能当参照。',
  RECYCLE: () => '回收站和系统文件夹不能选。',
  NO_REF: () => '还没有选参照位置。',
  REF_INSIDE_CAND: () => '参照不能是要检查的位置，也不能在它里面。清空时会一起没掉。',
  REF_PROMISED: (a) => `${a.path} 在 ${when(a.date)} 按“清理旧盘”核对过${was(a)}。如果要整个清空它，就不能当参照。不会整个清空的话，点下面继续；里面说过可以清空的文件，核对后会再问你留不留。`,
  PROMISED_INSIDE_REF: (a) => `参照里的 ${a.path} 在 ${when(a.date)} 按“清理旧盘”核对过${was(a)}，这次跳过它，不算副本。`,
  CAND_INSIDE_REF: () => '要检查的位置在参照里面，比对时会跳过它自己。',
  NESTED_REF: () => '它已经包含在另一个参照里，只保留外层。',
  SAME_DISK: () => '它和要检查的位置在同一块硬盘上。硬盘坏了，两边会一起丢。',
  REREAD: (a) => `${a.path} 需要重读：这种格式的盘，每次核对都要从头读一遍，只有中途点“停止”的才能接着读。大盘可以分文件夹核对。`,
  ONEDRIVE: () => '这个位置在 OneDrive 里。在这里删除，云端和其他电脑上也会删除。',
  DEST_INSIDE: () => '这个位置就在正要清理的文件夹里，清空时会一起没掉。请换一个。',
  DEST_PROMISED: (a) => `${a.path} 在 ${when(a.date)} 按“清理旧盘”核对过${was(a)}。复制进去的文件会一直留在这里才行。如果你选的位置还要清空，请换一个。`,
  ONLY_UNSURE: (a) => `没有确定只在这里的文件，但有 ${num(a.count)} 个没能确认。要复制它们，请勾选上面那一项。`,
  CANT_COPY: (a) => `没有可以复制的文件。还有 ${num(a.count)} 个没能确认的，程序不能替你复制（仅在云端，或名字无法可靠识别），请自己打开看。`,
  DB_FULL: () => '放核对记录的盘满了（一般是 C 盘），记录写不进去。请腾出一些空间再试。',
  NO_SPACE: (a) => `空间不够，还差 ${bytes(a.short)}。`,
  NOTHING: () => '没有需要复制的文件。',
  TOO_BIG: (a) => `有 ${num(a.count)} 个文件达到 4 GB，这块盘（FAT32）放不下，不会复制。请换一块 NTFS 或 exFAT 的盘。`,
};
export function planText(code, args = {}) {
  return (PLAN[code] ?? (() => `不能使用这个位置（${code}）。`))(args);
}

const FAIL = {
  DB_FULL: PLAN.DB_FULL(),
  DISK_LOST: '磁盘断开过，或电脑睡眠过。这次没有结论，请插好后重新核对。',
  HELPER_LOST: 'Windows 检查组件停止了，分不清哪些文件仅在云端，所以停了下来。请重启程序。',
  BALANCE: '结果对不上账，这次不下结论。请重新核对。',
};
export function failText(code) {
  return FAIL[code] ?? `程序出错，这次没有结论。（${code ?? '未知'}）`;
}

const COPY_FAIL = {
  CHANGED: '文件和核对时不一样了，没有复制。', CLOUD: '仅在云端，没有打开。', NO_ATTR: '没能查到它是不是仅在云端，没有打开。',
  STOPPED: '复制到一半停了，不算数。留下的“.未完成”文件可以删掉。', EEXIST: '目标里已经有同名文件，没有覆盖。', VERIFY: '写完后重读，内容对不上。', EIO: '磁盘读取出错。', EPERM: '没有权限。', EACCES: '没有权限。',
  EBUSY: '有程序开着它。', ENOSPC: '目标盘满了。', ENOENT: '文件不见了。', TOO_BIG: '达到 4 GB，FAT32 放不下。', WAITING: '还没轮到就停了。', DISK_LOST: '磁盘断开过。',
};
export function copyFailText(code) { return COPY_FAIL[code] ?? `系统错误：${code ?? '未知'}。`; }

export function copyTitle({ status, done, failed, total, code, skipped = 0 }) {
  const rest = skipped > 0 ? `，另有 ${num(skipped)} 个达到 4 GB，没有复制` : '';
  if (status === 'planned') return `准备复制 ${num(total)} 个文件`;
  if (status === 'running') return `正在复制 ${num(done + failed)} / ${num(total)}`;
  if (status === 'stopped') return `已停止，复制好 ${num(done)} 个`;
  if (status === 'failed') return `复制中断：${copyFailText(code)}已复制好 ${num(done)} 个`;
  return failed > 0 ? `复制好 ${num(done)} 个，${num(failed)} 个没成功${rest}` : `${num(done)} 个文件${rest ? '' : '都'}复制好了，内容核对一致${rest}`;
}

export const PHASES = [
  ['scan', '扫描文件'], ['read', '读取内容'], ['prove', '逐对复核'], ['recheck', '再看一遍'], ['conclude', '汇总'],
];
