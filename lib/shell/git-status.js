/**
 * 工作区状态 —— 把 `git status --porcelain=v1 -z` 解析成可渲染的改动清单。
 *
 * 只读：`/diff` 用它判断文件是未跟踪、重命名还是删除，也用它列会话工作区的改动。
 * 路径一律按 git 的写法（仓库相对、`/` 分隔），转绝对路径由调用方做。
 */
import { resolve } from 'node:path';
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
/** 从 `dir` 往上找仓库根；`no-git` 与 `not-repo` 分开，命令层才能说清是哪一种 */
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