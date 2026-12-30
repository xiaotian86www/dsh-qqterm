import { basename, isAbsolute, resolve } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { cleanInline, clip } from "../format/inline.js";
import { worktreeSourceRoot } from "./worktree.js";
/** 存在的路径取物理路径（宿主主目录是 realpath），不存在时按字面 resolve */
function canonicalPath(path) {
    let value = path;
    try {
        value = realpathSync.native(path);
    }
    catch {
        // 路径不存在或不可读：保持字面值，由调用方按普通比较处理
    }
    return resolve(value).replace(/[\\/]+$/, '');
}
export function samePath(a, b) {
    if (a === '' || b === '')
        return false;
    const left = canonicalPath(a);
    const right = canonicalPath(b);
    return process.platform === 'win32'
        ? left.toLowerCase() === right.toLowerCase()
        : left === right;
}
export function isDirectory(path) {
    if (path === '')
        return false;
    try {
        return statSync(path).isDirectory();
    }
    catch {
        return false;
    }
}
const SHORT_ID_PREFIX = '%';
const SHORT_ID_MIN = 4;
const PRINT_MAX = 28;
/** 工作区短 id：固定前缀加宿主 id 前 8 位；只用于展示与匹配，不持久化 */
export function workspaceShortId(id) {
    return `${SHORT_ID_PREFIX}${id.slice(0, 8)}`;
}
/** 工作区目标只认绝对路径与 `%` 短 id；标题与目录名不参与匹配。 */
export function matchWorkspaceTarget(entries, raw) {
    const target = raw.trim();
    if (target === '')
        return { ok: false, reason: 'not-found', arg: target };
    if (target.startsWith(SHORT_ID_PREFIX)) {
        const suffix = target.slice(SHORT_ID_PREFIX.length);
        if (suffix.length < SHORT_ID_MIN) {
            return { ok: false, reason: 'too-short', arg: target };
        }
        const needle = target.toLowerCase();
        const matches = entries.filter((entry) => entry.shortId !== undefined
            && entry.shortId.toLowerCase().startsWith(needle));
        const [only] = matches;
        if (matches.length === 1 && only !== undefined)
            return { ok: true, target: only };
        if (matches.length > 1) {
            return { ok: false, reason: 'ambiguous', matches: matches.map((entry) => entry.path) };
        }
        return { ok: false, reason: 'not-found', arg: target };
    }
    if (isAbsolute(target)) {
        const picked = entries.find((entry) => entry.path !== '' && samePath(entry.path, resolve(target)));
        if (picked !== undefined)
            return { ok: true, target: picked };
    }
    return { ok: false, reason: 'not-found', arg: target };
}
function safeArg(raw) {
    const cleaned = cleanInline(raw);
    return cleaned === '' ? '—' : clip(cleaned, PRINT_MAX);
}
/** 失败原因只写事实，不带下一步建议；`/new --dir`、`/new --workspace` 与 `/sessions pin` 共用这套文案。 */
export function workspaceTargetFailureText(failure) {
    switch (failure.reason) {
        case 'missing':
            return `路径不存在或不是目录: \`${failure.path}\``;
        case 'ambiguous':
            return `工作区短 id 匹配到 ${failure.matches.length} 个工作区，多写几位再试`;
        case 'too-short':
            return `工作区短 id 至少 ${SHORT_ID_MIN} 位: \`${safeArg(failure.arg)}\``;
        case 'not-found':
            return `没有匹配的工作区: \`${safeArg(failure.arg)}\``;
        case 'not-absolute':
            return '只支持绝对路径: `/new --dir D:\\项目\\目录`';
    }
}
export class SessionWorkspace {
    host;
    prefs;
    chatKey;
    chatDir;
    constructor(host, prefs, chatKey, fallbackWorkspacePath, _logger) {
        this.host = host;
        this.prefs = prefs;
        this.chatKey = chatKey;
        this.chatDir = this.host.defaultWorkspacePath() ?? fallbackWorkspacePath;
        const savedDir = this.prefs.getDirectory(this.chatKey());
        if (savedDir !== undefined && isDirectory(savedDir))
            this.chatDir = savedDir;
    }
    chatDirectory() {
        return this.chatDir;
    }
    setChatDir(directory) {
        if (this.chatDir === directory)
            return;
        this.chatDir = directory;
        this.prefs.setDirectory(this.chatKey(), directory);
    }
    workspaceInfoOf(directory) {
        const info = this.host.workspaceList().find((item) => samePath(item.path, directory));
        if (info) {
            return {
                id: info.id,
                shortId: workspaceShortId(info.id),
                title: info.title,
                path: info.path,
                missing: !isDirectory(info.path),
            };
        }
        return { title: basename(directory), path: directory, missing: !isDirectory(directory) };
    }
    listWorkspaceInfos() {
        return this.host.workspaceList().map((item) => ({
            id: item.id,
            shortId: workspaceShortId(item.id),
            title: item.title,
            path: item.path,
            missing: !isDirectory(item.path),
        }));
    }
    /** `--dir` 只表示工作目录：必须是已存在的绝对目录，原样使用，不折到主仓库根也不认短 id。 */
    resolveDirectory(arg) {
        const target = arg.trim();
        if (target === '')
            return { ok: false, reason: 'not-found', arg: target };
        if (!isAbsolute(target))
            return { ok: false, reason: 'not-absolute', arg: target };
        const path = resolve(target);
        if (!isDirectory(path))
            return { ok: false, reason: 'missing', path };
        const existing = this.listWorkspaceInfos().find((info) => info.path !== '' && samePath(info.path, path));
        return { ok: true, title: existing?.title ?? basename(path), path, isNew: existing === undefined };
    }
    /**
     * `--workspace` 按工作区寻址：认 `%` 短 id 或绝对路径。绝对路径先归到工作区主目录
     * （链接工作树目录折回主仓库根）；命中登记工作区取它的标题，否则作为新工作区，
     * 目录必须存在。标题与目录名不参与匹配。
     */
    resolveWorkspace(arg) {
        const target = arg.trim();
        if (target === '')
            return { ok: false, reason: 'not-found', arg: target };
        const infos = this.listWorkspaceInfos().filter((info) => info.path !== '');
        if (!target.startsWith(SHORT_ID_PREFIX) && isAbsolute(target)) {
            const path = worktreeSourceRoot(resolve(target)) ?? resolve(target);
            const existing = infos.find((info) => samePath(info.path, path));
            if (existing !== undefined) {
                if (existing.missing)
                    return { ok: false, reason: 'missing', path: existing.path };
                return { ok: true, title: existing.title, path: existing.path, isNew: false };
            }
            if (!isDirectory(path))
                return { ok: false, reason: 'missing', path };
            return { ok: true, title: basename(path), path, isNew: true };
        }
        const picked = matchWorkspaceTarget(infos, target);
        if (!picked.ok)
            return picked;
        if (picked.target.missing)
            return { ok: false, reason: 'missing', path: picked.target.path };
        return { ok: true, title: picked.target.title, path: picked.target.path, isNew: false };
    }
    async changeChatDirectory(arg, logger) {
        const resolved = this.resolveDirectory(arg);
        if (!resolved.ok)
            return resolved;
        this.setChatDir(resolved.path);
        logger.info(`chat directory changed: dir=${resolved.path}`);
        return resolved;
    }
    setWorkspacePinned(workspaceId, pinned) {
        this.prefs.setWorkspacePinned(workspaceId, pinned);
    }
}
//# sourceMappingURL=workspace.js.map