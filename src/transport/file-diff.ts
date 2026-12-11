/**
 * 单个文件的 diff —— `/diff` 的取数层。
 *
 * 已跟踪文件走 `git diff HEAD`（已暂存 + 未暂存一起看）；未跟踪文件 git 没有 diff，
 * 这里按「新增文件」合成一份，内容与 `git diff --no-index /dev/null <file>` 同形。
 * 结果按行数 / 字节截断，避免一条消息超过平台上限。
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { GitRunner } from '../shell/git.ts';
import {
  changeKind,
  findRepoRoot,
  readWorktreeState,
  type ChangeKind,
} from '../shell/git-status.ts';

/** 一条 diff 最多显示多少行 */
export const DIFF_MAX_LINES = 300;
/** 一条 diff 最多显示多少字节 */
export const DIFF_MAX_BYTES = 12_000;
/** 未跟踪文件超过这个大小就不展开内容 */
const UNTRACKED_MAX_BYTES = 1_000_000;
/** 空树：仓库还没有第一个 commit 时，拿它当 HEAD 比 */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export type FileDiffResult =
  | { kind: 'diff'; path: string; absolute: string; text: string; change: ChangeKind; from?: string }
  | { kind: 'unchanged' }
  | { kind: 'missing' }
  | { kind: 'no-git' }
  | { kind: 'not-repo' }
  | { kind: 'outside' }
  | { kind: 'error'; message: string };

/** 目标此刻是不是一个普通文件（删掉的文件为 false，但仓库里仍有它的删除记录） */
function existsAsFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

/** 绝对路径 → 仓库相对路径（`/` 分隔）；不在仓库内返回 undefined */
export function repoRelative(root: string, target: string): string | undefined {
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) return undefined;
  return rel.split(sep).join('/');
}

/** 文件头里只重复标题路径的行；`new file mode`、`Binary files` 这类保留 */
const FILE_HEADER_LINE = /^(?:diff --git |index |--- |\+\+\+ )/;

/**
 * 去掉文件头里对用户没有信息量的行：`diff --git`、`index`、`---`、`+++` 只是把
 * 标题里已有的路径再说一遍。只处理第一个 hunk 之前的部分，hunk 里以 `--- ` 开头的
 * 删除行（原文是 `-- `）不能被误删。
 */
function stripFileHeaders(text: string): string {
  const lines = text.split('\n');
  const firstHunk = lines.findIndex((line) => line.startsWith('@@'));
  const end = firstHunk === -1 ? lines.length : firstHunk;
  const kept = lines.slice(0, end).filter((line) => !FILE_HEADER_LINE.test(line));
  return [...kept, ...lines.slice(end)].join('\n');
}

/** 按行数与字节上限截断，截断后补一行说明 */
export function truncateDiff(text: string): string {
  const lines = text.split('\n');
  let kept = 0;
  let bytes = 0;
  let truncated = false;
  while (kept < lines.length) {
    if (kept >= DIFF_MAX_LINES) {
      truncated = true;
      break;
    }
    const line = lines[kept] ?? '';
    const next = bytes + Buffer.byteLength(line, 'utf8') + 1;
    if (next > DIFF_MAX_BYTES && kept > 0) {
      truncated = true;
      break;
    }
    bytes = next;
    kept += 1;
  }
  if (!truncated) return text;
  return `${lines.slice(0, kept).join('\n')}\n…（共 ${lines.length} 行，只显示前 ${kept} 行）`;
}

/** 未跟踪文件合成一份「新增文件」diff；二进制与大文件只说明，不展开 */
function addedFileDiff(absolute: string, path: string): string {
  // 与 git 的已跟踪 diff 对齐：文件头只留「新增文件」，路径在标题里
  const header = ['new file mode 100644'];
  let buffer: Buffer;
  try {
    buffer = readFileSync(absolute);
  } catch {
    return [...header, '（无法读取文件内容）'].join('\n');
  }
  if (buffer.includes(0)) {
    return [...header, `Binary files /dev/null and b/${path} differ`].join('\n');
  }
  if (buffer.length > UNTRACKED_MAX_BYTES) {
    return [...header, '（文件过大，未展开内容）'].join('\n');
  }
  const lines = buffer.toString('utf8').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const body = lines.map((line) => `+${line}`);
  return [...header, `@@ -0,0 +1,${lines.length} @@`, ...body].join('\n');
}

/**
 * 取一个文件的 diff。
 *
 * `baseDir` 是找不到仓库时的兜底起点（与 `/ls`、`/get` 同一个根）。目标文件所在
 * 目录先找一次仓库：删掉的文件目录通常还在，文件在子目录里也能对到正确的仓库。
 */
export async function fileDiff(
  git: GitRunner,
  target: string,
  baseDir: string,
): Promise<FileDiffResult> {
  let lookup = await findRepoRoot(git, dirname(target));
  if ('error' in lookup && lookup.error === 'not-repo') {
    lookup = await findRepoRoot(git, baseDir);
  }
  if ('error' in lookup) return { kind: lookup.error };

  const root = lookup.root;
  const path = repoRelative(root, target);
  if (path === undefined) return { kind: 'outside' };

  const state = await readWorktreeState(git, root);
  const entry = state?.files.find((file) => file.path === path);
  // 文件不在、git 也不认为它删过：没有可讲的东西，命令层报「文件不存在」
  if (entry === undefined && !existsAsFile(target)) return { kind: 'missing' };
  if (entry?.untracked === true) {
    return {
      kind: 'diff',
      path,
      absolute: join(root, path),
      text: addedFileDiff(target, path),
      change: 'added',
    };
  }

  const head = await git(['rev-parse', '--verify', 'HEAD'], root);
  if (head.failed) return { kind: 'no-git' };
  const args = ['diff', head.code === 0 ? 'HEAD' : EMPTY_TREE, '-M', '--no-color', '--no-ext-diff', '--', path];
  if (entry?.from !== undefined) args.push(entry.from);
  const result = await git(args, root);
  if (result.failed) return { kind: 'no-git' };
  if (result.code !== 0 || result.timedOut) {
    const message = result.stderr.trim().split('\n')[0] ?? '';
    return { kind: 'error', message: message === '' ? 'git diff 没有成功' : message };
  }
  const text = stripFileHeaders(result.stdout);
  if (text.trim() === '') return { kind: 'unchanged' };
  return {
    kind: 'diff',
    path,
    absolute: join(root, path),
    text: truncateDiff(text),
    change: entry === undefined ? 'modified' : changeKind(entry),
    from: entry?.from,
  };
}
