/**
 * 工作区状态 —— 把 `git status --porcelain=v1 -z` 解析成可渲染的改动清单。
 *
 * 只读：`/diff` 用它判断文件是未跟踪、重命名还是删除，也用它列会话工作区的改动。
 * 路径一律按 git 的写法（仓库相对、`/` 分隔），转绝对路径由调用方做。
 */
import { resolve } from 'node:path';
import type { ShellPort } from '../shell-port.ts';
import { errorMessage } from '../shared/utils.ts';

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

/** 不含 shell 元字符、可直接原样交给 shell 的参数 */
const PLAIN_ARG = /^[A-Za-z0-9_@+=:,./-]+$/;

/**
 * 把一个 git 参数拼进命令字符串。
 *
 * 工作目录与参数都由插件自己给，但最终仍要经过用户配置的 shell：含空白或 shell
 * 元字符的参数必须成对包住，不能让路径里的 &、| 或空格变成 shell 语义。
 */
function quoteGitArg(value: string): string {
  if (PLAIN_ARG.test(value)) return value;
  const escaped = process.platform === 'win32'
    ? value.replace(/"/g, '\\"')
    : value.replace(/([\\"$`])/g, '\\$1');
  return `"${escaped}"`;
}

/** 拼出一条 git 命令；参数数组是功能层的事实，命令字符串只交给 ShellPort.run */
export function formatGitCommand(args: readonly string[]): string {
  return ['git', ...args.map(quoteGitArg)].join(' ');
}

/**
 * 把 ShellPort.run 适配成只读 git 执行器。
 *
 * git 与 /run 走同一个执行面：命令字符串交给配置的 shell，在 cwd 里执行。git 没装
 * 时 shell 返回命令找不到的退出码，按 failed 交给上层区分没 git 与不是仓库。
 */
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

/** porcelain 的一个条目（只保留插件用得到的判定） */
export interface ChangedFile {
  /** 仓库相对路径，`/` 分隔 */
  path: string;
  /** 重命名 / 复制前的路径（只有索引里的重命名会带） */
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

/** 一个改动文件对用户呈现的变化类型 */
export type ChangeKind = 'added' | 'deleted' | 'renamed' | 'modified';

/**
 * 判定一个改动属于新增 / 删除 / 重命名 / 修改。
 *
 * 未跟踪与索引里的新增（`A`）、复制（`C`）都算新增；删除按两列里的 `D`；重命名
 * 按索引里的 `R`；其余（含内容修改）算修改。判定只在这里做，渲染层不再自己拼。
 */
export function changeKind(file: ChangedFile): ChangeKind {
  if (file.untracked || file.index === 'A' || file.index === 'C') return 'added';
  if (file.deleted) return 'deleted';
  if (file.index === 'R' || file.from !== undefined) return 'renamed';
  return 'modified';
}

/** 一次工作区读取的结果 */
export interface WorktreeState {
  /** 仓库根（绝对路径） */
  root: string;
  files: ChangedFile[];
}

/** 找仓库根的结果：区分「没装 git」与「这里不是仓库」 */
export type RepoLookup = { root: string } | { error: 'no-git' | 'not-repo' };

/**
 * 解析 `git status --porcelain=v1 -z` 的输出。
 *
 * `-z` 下条目以 NUL 分隔，重命名 / 复制多带一段旧路径（新路径在前）。不要先 trim：
 * 路径本身可能以空格结尾，NUL 才是唯一可靠的分隔符。
 */
export function parsePorcelainZ(raw: string): ChangedFile[] {
  const tokens = raw.split('\0');
  const files: ChangedFile[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index] ?? '';
    // 最短是「XY <path>」；`!!` 被忽略的条目不会出现在这里（没传 --ignored）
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

/** 从 `dir` 往上找仓库根；`no-git` 与 `not-repo` 分开，命令才能说清是哪一种 */
export async function findRepoRoot(git: GitRunner, dir: string): Promise<RepoLookup> {
  const result = await git(['rev-parse', '--show-toplevel'], dir);
  if (result.failed) return { error: 'no-git' };
  const root = result.code === 0 ? result.stdout.trim() : '';
  return root === '' ? { error: 'not-repo' } : { root: resolve(root) };
}

/** 读一次已知仓库根的工作区状态；命令失败返回 undefined（调用方决定怎么报） */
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

/** 从 `dir` 往上找仓库并读一次状态；不是仓库、git 不可用或命令失败都返回 undefined */
export async function readWorktreeState(
  git: GitRunner,
  dir: string,
): Promise<WorktreeState | undefined> {
  const lookup = await findRepoRoot(git, dir);
  if ('error' in lookup) return undefined;
  return readWorktreeStateFrom(git, lookup.root);
}
