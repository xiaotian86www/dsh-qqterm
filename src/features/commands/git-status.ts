/** git 工作区状态的只读解析；路径保持 git 的写法（仓库相对、`/` 分隔），转绝对路径由调用方做。 */
import { resolve } from 'node:path';
import type { ShellPort } from '../shell-port.ts';
import { errorMessage } from '../../errors.ts';

/** 一次 git 调用的结果；进程起不来或被杀时 code 为 null */
export interface GitResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** 超时被杀 */
  readonly timedOut: boolean;
  /** git 命令没起来（没装 git / 没有执行权限） */
  readonly failed: boolean;
}

export type GitRunner = (args: readonly string[], cwd: string) => Promise<GitResult>;

/** 本机 git 毫秒级返回；挂住说明目录不可用 */
const GIT_TIMEOUT_MS = 5_000;

/** 命令找不到时 shell 的退出码：POSIX 是 127，cmd 是 9009 */
const COMMAND_NOT_FOUND_CODES = new Set([127, 9009]);

const PLAIN_ARG = /^[A-Za-z0-9_@+=:,./-]+$/;

/** 参数最终经过用户配置的 shell：含空白或元字符的必须包住，不能让路径里的 &、| 或空格变成 shell 语义 */
function quoteGitArg(value: string): string {
  if (PLAIN_ARG.test(value)) return value;
  const escaped = process.platform === 'win32'
    ? value.replace(/"/g, '\\"')
    : value.replace(/([\\"$`])/g, '\\$1');
  return `"${escaped}"`;
}

/** 参数数组是功能层的事实，拼成的命令字符串只交给 ShellPort.run */
export function formatGitCommand(args: readonly string[]): string {
  return ['git', ...args.map(quoteGitArg)].join(' ');
}

/** git 没装时 shell 返回命令找不到的退出码，按 failed 交给上层区分没 git 与不是仓库 */
export function createGitRunner(shell: ShellPort): GitRunner {
  return async (args, cwd) => {
    let outcome;
    try {
      outcome = await shell.run({
        command: formatGitCommand(args),
        cwd,
        timeoutMs: GIT_TIMEOUT_MS,
      });
    } catch (err) {
      return { code: null, stdout: '', stderr: errorMessage(err), timedOut: false, failed: true };
    }
    const failed = outcome.exitCode !== null && COMMAND_NOT_FOUND_CODES.has(outcome.exitCode);
    return {
      code: outcome.exitCode,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      timedOut: outcome.timedOut,
      failed,
    };
  };
}

export interface ChangedFile {
  /** 仓库相对路径，`/` 分隔 */
  path: string;
  /** 重命名 / 复制前的路径（只有索引里的 R / C 会带） */
  from?: string;
  /** 未跟踪（`??`） */
  untracked: boolean;
  /** 索引或工作区里已删除 */
  deleted: boolean;
  /** 索引状态位（porcelain 第一个字符） */
  index: string;
  /** 工作区状态位（porcelain 第二个字符） */
  worktree: string;
}

export type ChangeKind = 'added' | 'deleted' | 'renamed' | 'modified';

/** 改动类型的唯一判定处，渲染层不再自己拼 */
export function changeKind(file: ChangedFile): ChangeKind {
  if (file.untracked || file.index === 'A' || file.index === 'C') return 'added';
  if (file.deleted) return 'deleted';
  if (file.index === 'R' || file.from !== undefined) return 'renamed';
  return 'modified';
}

export interface WorktreeState {
  /** 仓库根（绝对路径） */
  root: string;
  files: ChangedFile[];
}

/** 区分「没装 git」与「这里不是仓库」 */
export type RepoLookup = { root: string } | { error: 'no-git' | 'not-repo' };

/** `-z` 下以 NUL 分隔，重命名 / 复制多带一段旧路径；不要先 trim，路径本身可能以空格结尾 */
export function parsePorcelainZ(raw: string): ChangedFile[] {
  const tokens = raw.split('\0');
  const files: ChangedFile[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index] ?? '';
    if (entry.length < 4 || entry[2] !== ' ') continue;
    const indexStatus = entry[0] ?? ' ';
    const worktreeStatus = entry[1] ?? ' ';
    const path = entry.slice(3);
    if (path === '') continue;
    let from: string | undefined;
    if (indexStatus === 'R' || indexStatus === 'C') {
      const next = tokens[index + 1];
      if (next !== undefined && next !== '') {
        from = next;
        index += 1;
      }
    }
    files.push({
      path,
      ...(from === undefined ? {} : { from }),
      untracked: indexStatus === '?' && worktreeStatus === '?',
      deleted: indexStatus === 'D' || worktreeStatus === 'D',
      index: indexStatus,
      worktree: worktreeStatus,
    });
  }
  return files;
}

/** `no-git` 与 `not-repo` 分开，命令才能说清是哪一种 */
export async function findRepoRoot(git: GitRunner, dir: string): Promise<RepoLookup> {
  const result = await git(['rev-parse', '--show-toplevel'], dir);
  if (result.failed) return { error: 'no-git' };
  const root = result.code === 0 ? result.stdout.trim() : '';
  return root === '' ? { error: 'not-repo' } : { root: resolve(root) };
}

export async function readWorktreeStateFrom(
  git: GitRunner,
  root: string,
): Promise<WorktreeState | undefined> {
  const status = await git(
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    root,
  );
  if (status.failed || status.code !== 0 || status.timedOut) return undefined;
  return { root, files: parsePorcelainZ(status.stdout) };
}

export async function readWorktreeState(
  git: GitRunner,
  dir: string,
): Promise<WorktreeState | undefined> {
  const lookup = await findRepoRoot(git, dir);
  if ('error' in lookup) return undefined;
  return readWorktreeStateFrom(git, lookup.root);
}
