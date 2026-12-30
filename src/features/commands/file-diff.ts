import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  changeKind,
  findRepoRoot,
  readWorktreeState,
  type ChangeKind,
  type GitRunner,
} from './git-status.ts';

export const DIFF_MAX_LINES = 300;
export const DIFF_MAX_BYTES = 12_000;
const UNTRACKED_MAX_BYTES = 1_000_000;
/** 空树：仓库还没有第一个 commit 时拿它当 HEAD 比 */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export type FileDiffResult =
  | { kind: 'diff'; path: string; absolute: string; text: string; change: ChangeKind; from?: string }
  | { kind: 'unchanged' }
  | { kind: 'missing' }
  | { kind: 'no-git' }
  | { kind: 'not-repo' }
  | { kind: 'outside' }
  | { kind: 'error'; message: string };

/** 删掉的文件为 false，但仓库里仍有它的删除记录 */
function existsAsFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

export function repoRelative(root: string, target: string): string | undefined {
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) return undefined;
  return rel.split(sep).join('/');
}

/** 文件头里只重复标题路径的行；`new file mode`、`Binary files` 这类保留 */
const FILE_HEADER_LINE = /^(?:diff --git |index |--- |\+\+\+ )/;

/** 只处理第一个 hunk 之前：hunk 里以 `--- ` 开头的删除行（原文是 `-- `）不能被误删。 */
function stripFileHeaders(text: string): string {
  const lines = text.split('\n');
  const firstHunk = lines.findIndex((line) => line.startsWith('@@'));
  const end = firstHunk === -1 ? lines.length : firstHunk;
  const kept = lines.slice(0, end).filter((line) => !FILE_HEADER_LINE.test(line));
  return [...kept, ...lines.slice(end)].join('\n');
}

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

/** 单文件改动正文按行数与字节数切页；每页至少留一行，超长单行不拆开。 */
export function splitDiffPages(text: string): string[] {
  const lines = text.split('\n').filter((row) => !row.startsWith('@@'));
  const pages: string[] = [];
  let current: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(line, 'utf8') + 1;
    if (current.length > 0 && (current.length >= DIFF_MAX_LINES || bytes + size > DIFF_MAX_BYTES)) {
      pages.push(current.join('\n'));
      current = [];
      bytes = 0;
    }
    current.push(line);
    bytes += size;
  }
  if (current.length > 0) pages.push(current.join('\n'));
  return pages.length > 0 ? pages : [''];
}

function addedFileDiff(absolute: string, path: string): string {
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

/** baseDir 是找不到仓库时的兜底起点；先按目标文件所在目录找，删掉的文件目录通常还在，子目录里的文件也能对到正确的仓库。 */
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
    text,
    change: entry === undefined ? 'modified' : changeKind(entry),
    from: entry?.from,
  };
}
