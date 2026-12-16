/**
 * 工作区状态 —— 把 `git status --porcelain=v1 -z` 解析成可渲染的改动清单。
 *
 * 只读：`/diff` 用它判断文件是未跟踪、重命名还是删除，也用它列会话工作区的改动。
 * 路径一律按 git 的写法（仓库相对、`/` 分隔），转绝对路径由调用方做。
 */
import { resolve } from 'node:path';
import { errorMessage } from "../shared/utils.js";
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
function quoteGitArg(value) {
    if (PLAIN_ARG.test(value))
        return value;
    const escaped = process.platform === 'win32'
        ? value.replace(/"/g, '\\"')
        : value.replace(/([\\"$`])/g, '\\$1');
    return `"${escaped}"`;
}
/** 拼出一条 git 命令；参数数组是功能层的事实，命令字符串只交给 ShellPort.run */
export function formatGitCommand(args) {
    return ['git', ...args.map(quoteGitArg)].join(' ');
}
/**
 * 把 ShellPort.run 适配成只读 git 执行器。
 *
 * git 与 /run 走同一个执行面：命令字符串交给配置的 shell，在 cwd 里执行。git 没装
 * 时 shell 返回命令找不到的退出码，按 failed 交给上层区分没 git 与不是仓库。
 */
export function createGitRunner(shell) {
    return async (args, cwd) => {
        let outcome;
        try {
            outcome = await shell.run({
                command: formatGitCommand(args),
                cwd,
                timeoutMs: GIT_TIMEOUT_MS,
            });
        }
        catch (err) {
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
/**
 * 判定一个改动属于新增 / 删除 / 重命名 / 修改。
 *
 * 未跟踪与索引里的新增（`A`）、复制（`C`）都算新增；删除按两列里的 `D`；重命名
 * 按索引里的 `R`；其余（含内容修改）算修改。判定只在这里做，渲染层不再自己拼。
 */
export function changeKind(file) {
    if (file.untracked || file.index === 'A' || file.index === 'C')
        return 'added';
    if (file.deleted)
        return 'deleted';
    if (file.index === 'R' || file.from !== undefined)
        return 'renamed';
    return 'modified';
}
/**
 * 解析 `git status --porcelain=v1 -z` 的输出。
 *
 * `-z` 下条目以 NUL 分隔，重命名 / 复制多带一段旧路径（新路径在前）。不要先 trim：
 * 路径本身可能以空格结尾，NUL 才是唯一可靠的分隔符。
 */
export function parsePorcelainZ(raw) {
    const tokens = raw.split('\0');
    const files = [];
    for (let index = 0; index < tokens.length; index += 1) {
        const entry = tokens[index] ?? '';
        // 最短是「XY <path>」；`!!` 被忽略的条目不会出现在这里（没传 --ignored）
        if (entry.length < 4 || entry[2] !== ' ')
            continue;
        const indexStatus = entry[0] ?? ' ';
        const worktreeStatus = entry[1] ?? ' ';
        const path = entry.slice(3);
        if (path === '')
            continue;
        let from;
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
export async function findRepoRoot(git, dir) {
    const result = await git(['rev-parse', '--show-toplevel'], dir);
    if (result.failed)
        return { error: 'no-git' };
    const root = result.code === 0 ? result.stdout.trim() : '';
    return root === '' ? { error: 'not-repo' } : { root: resolve(root) };
}
/** 读一次已知仓库根的工作区状态；命令失败返回 undefined（调用方决定怎么报） */
export async function readWorktreeStateFrom(git, root) {
    const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], root);
    if (status.failed || status.code !== 0 || status.timedOut)
        return undefined;
    return { root, files: parsePorcelainZ(status.stdout) };
}
/** 从 `dir` 往上找仓库并读一次状态；不是仓库、git 不可用或命令失败都返回 undefined */
export async function readWorktreeState(git, dir) {
    const lookup = await findRepoRoot(git, dir);
    if ('error' in lookup)
        return undefined;
    return readWorktreeStateFrom(git, lookup.root);
}
//# sourceMappingURL=git-status.js.map