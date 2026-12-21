/** 不提供物理删除：宿主没有删除 API，按存储布局删目录不可恢复，也容易撞上文件占用（Windows 上会话被 Web 端打开就删不掉）；归档可逆，足够满足「从列表里拿掉」。 */
import { isAbsolute } from 'node:path';
import { ArgError, parseArgs, quoteArg, usageHint } from "./args.js";
import { matchSessionTarget } from "../session/session-id.js";
import { formatRelativeTime } from "../format/time.js";
import { shortSessionId } from "../session/session-id.js";
import { actionRow, cleanInline, clip, commandLink, commandLinkRaw } from "../format/inline.js";
import { sessionLinkRow, sessionTargetLabel, } from "../session-source.js";
import { errorMessage } from "../../errors.js";
import { pageCount, pageLinks, pageOutOfRange, pageSlice } from "./paging.js";
/** 标题渲染上限（日志标题可能很长） */
const TITLE_MAX = 28;
/** 一次最多处理多少个目标：够用，又不至于一条命令刷出几十行 */
const MAX_TARGETS = 10;
function safeArg(raw) {
    const cleaned = cleanInline(raw);
    return cleaned === '' ? '—' : clip(cleaned, TITLE_MAX);
}
function usageFor(archivable) {
    return [
        '### 📖 /sessions 用法',
        '',
        '`/sessions [页码]` 全部会话',
        '`/sessions workspaces [页码]` 全部工作区',
        ...(archivable ? ['`/sessions archived [页码]` 已归档会话'] : []),
        '`/sessions resume <id>` 切换到指定会话',
        '`/sessions rename <id> <新标题>` 重命名会话',
        '`/sessions pin <路径>` 置顶工作区',
        '`/sessions unpin <路径>` 取消置顶',
        ...(archivable
            ? [
                '`/sessions archive <id>[,…]` 归档会话',
                '`/sessions unarchive <id>[,…]` 取消归档',
            ]
            : []),
        '',
        '会话目标用 8 位短 id（行首 `#` 后那串）；工作区目标用完整路径；多个会话用逗号写在同一个词里，或整段写到 `--` 之后',
    ].join('\n');
}
export { matchSessionTarget };
export function resolveSessionTarget(entries, raw) {
    return matchSessionTarget(entries, raw);
}
/** 同一会话可能出现在多个工作区分组里，只能算一次。 */
export function flattenGroups(groups) {
    const seen = new Set();
    const out = [];
    for (const group of groups) {
        for (const session of group.sessions) {
            if (seen.has(session.id))
                continue;
            seen.add(session.id);
            out.push(session);
        }
    }
    return out;
}
/** 「没获取」不等于「不存在」：只在列表里的会话也参与匹配，打开前由 manager 接回来。 */
export async function openTargetSession(manager, raw, verb) {
    const opened = await manager.openSessionTarget(raw, { verb });
    if (opened.ok)
        return { ok: true, record: opened.record };
    if (opened.stage === 'resolve')
        return { ok: false, text: `⚠️ ${opened.error}` };
    const label = sessionTargetLabel(opened.target.sessionId, opened.target.title);
    return { ok: false, text: openSessionFailure(opened, opened.target.sessionId, label, verb) };
}
export function openSessionFailure(outcome, sessionId, label, verb) {
    switch (outcome.reason) {
        case 'not-found':
            return `⚠️ 没有这个会话: ${label}`;
        case 'locked':
            return `⚠️ 这个会话正在别处使用: ${label}`;
        case 'archived':
            return `⚠️ 这个会话已归档 · ${commandLink(`/sessions unarchive #${shortId(sessionId)}`, '取消归档')}`;
        default:
            return `❌ ${verb}失败: ${label}\n${outcome.message ?? '未知错误'}`;
    }
}
function workspaceLabel(group) {
    return group.title.trim() !== '' ? group.title : group.path;
}
function foldWorkspacePath(path) {
    const trimmed = path.replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? trimmed.replace(/\//g, '\\').toLowerCase() : trimmed;
}
/** 只认完整路径：名字允许重名，id 太长；未分组没有路径，不参与置顶。 */
export function resolveWorkspaceTarget(groups, raw) {
    const arg = raw.trim();
    const printable = safeArg(arg);
    if (arg === '')
        return { ok: false, error: '缺少目标（工作区路径）' };
    const folded = foldWorkspacePath(arg);
    const group = groups.find((item) => item.path !== '' && foldWorkspacePath(item.path) === folded);
    return group === undefined
        ? { ok: false, error: `没有匹配的工作区: ${printable}` }
        : { ok: true, group };
}
export function parseTargetTokens(raw) {
    return raw
        .split(/[,，]/)
        .map((token) => token.trim())
        .filter((token) => token !== '');
}
async function resolveTargets(manager, tokens) {
    const picks = [];
    const errors = [];
    const seen = new Set();
    for (const token of tokens) {
        const result = await manager.resolveSessionTarget(token);
        if (!result.ok) {
            errors.push(result.error);
            continue;
        }
        // 不同写法可能指向同一个会话，去重后再执行，避免重复归档/恢复
        if (seen.has(result.target.sessionId))
            continue;
        seen.add(result.target.sessionId);
        picks.push({
            id: result.target.sessionId,
            ...(result.target.title === undefined ? {} : { title: result.target.title }),
        });
    }
    return { picks, errors };
}
const TARGET_FORMAT = `⚠️ 目标只能一段：多个会话用逗号写在一个词里，或写到 -- 之后${usageHint('sessions')}`;
function targetTextOf(rest, afterTerminator) {
    if (afterTerminator !== undefined)
        return rest.length === 0 ? afterTerminator : undefined;
    return rest.length > 1 ? undefined : rest[0] ?? '';
}
function parseTargetsOrError(raw) {
    const tokens = parseTargetTokens(raw);
    if (tokens.length === 0)
        return { message: `⚠️ 缺少目标${usageHint('sessions')}` };
    if (tokens.length > MAX_TARGETS) {
        return { message: `⚠️ 一次最多处理 ${MAX_TARGETS} 个会话，分两次执行` };
    }
    return { tokens };
}
/** 展示用短 id：去掉统一的 `session-` 前缀，避免只显示出一个前缀 */
export function shortId(id) {
    return shortSessionId(id);
}
/** 列表行首唯一的句柄；`#` 便于在正文中辨认，也能直接粘进命令里 */
function displayId(id) {
    return `#${shortId(id)}`;
}
/** 换行会打散列表，引号会破坏命令标签属性 */
function shortTitle(entry) {
    const raw = cleanInline(entry.title ?? '');
    if (raw === '')
        return '未命名会话';
    return clip(raw, TITLE_MAX);
}
/** `--` 之后整段原样是提示词，点开只需补正文；路径不走 cleanInline（会删掉 `_` `*` `~`，按钮地址与真实目录对不上），只去换行再转义。 */
function workspaceLink(path) {
    const label = path.replace(/[\r\n]+/g, ' ').trim();
    // 路径带空格时必须加引号，否则 `--dir` 的值截到第一个空格，后半截变成提示词
    const quoted = quoteArg(label);
    if (quoted === undefined)
        return undefined;
    return commandLinkRaw(`/new --dir ${quoted} -- `, label);
}
/** 用完整路径寻址：名字允许重名，id 太长；路径放不进命令或未分组时不给入口。 */
function workspacePinLink(group) {
    if (group.path === '')
        return undefined;
    const path = quoteArg(group.path);
    if (path === undefined)
        return undefined;
    return group.pinned
        ? commandLink(`/sessions unpin ${path}`, '取消置顶')
        : commandLink(`/sessions pin ${path}`, '置顶');
}
function workspaceHeader(title, path, missing, linkable = false, pinned = false, pinLink) {
    const name = clip(cleanInline(title), TITLE_MAX);
    if (path === '') {
        const label = name || '未分组';
        return missing ? [`**${label}**`, '⚠️ 目录不存在'] : [`**${label}**`];
    }
    const pin = pinned ? '📌 ' : '';
    // 宿主的 workspace.path 都是绝对路径；相对路径交给 /new 会落到进程目录，
    // 不是用户点的那个工作区，所以不给入口
    const absolute = isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path);
    const target = (linkable && !missing && absolute ? workspaceLink(path) : undefined) ?? `\`${path}\``;
    const body = pinLink === undefined ? target : `${target} · ${pinLink}`;
    const lines = name === '' ? [`${pin}${body}`] : [`${pin}**${name}** · ${body}`];
    if (missing)
        lines.push('⚠️ 目录不存在');
    return lines;
}
export const RUNNING_MARK = '⚡';
export const WAITING_MARK = '⏳';
export const WORKTREE_MARK = '🌳';
/** ⚡ 与 ⏳ 互斥，生成中优先——后台任务结束前这一轮仍会继续，不能读成「只在等任务」；判定只在这里，/status 与会话行不各自比较字段。 */
export function sessionActivity(running, liveJobs, runningChildren) {
    if (running)
        return 'running';
    return liveJobs > 0 || runningChildren > 0 ? 'waiting' : 'idle';
}
export function sessionMark(activity) {
    if (activity === 'running')
        return `${RUNNING_MARK} `;
    if (activity === 'waiting')
        return `${WAITING_MARK} `;
    return '';
}
function renderRow(entry, options = {}) {
    const body = [];
    const id = displayId(entry.id);
    body.push(entry.worktree === true ? `${id} ${WORKTREE_MARK}` : id);
    body.push(shortTitle(entry));
    const time = formatRelativeTime(entry.updatedAt);
    if (time !== '—')
        body.push(time);
    // 当前项标记放行尾，与 /model、/preset 的按钮标签一致
    const tail = options.showCurrent && entry.current ? ' ✅' : '';
    return `${body.join(' · ')}${tail}`;
}
/** 当前会话这一行也走同一个命令（/sessions resume 会识别「已是当前会话」）；仍用按钮是因为 QQ 把 `<qqbot-cmd-input>` 渲染成带内边距的块，纯文本行混在一起会错位。 */
function renderLine(entry, label) {
    return commandLink(`/sessions resume ${displayId(entry.id)}`, label);
}
/** 行尾快捷操作统一由 sessionLinkRow 拼；列表不给「切换」（行首标题已能打开/接回）。 */
function quickLinks(entry, archivable, referenceable) {
    const mark = sessionMark(sessionActivity(entry.running, entry.liveJobs, entry.runningChildren));
    return sessionLinkRow(entry.id, {
        referenceable,
        pull: true,
        inspectable: true,
        statusLabel: `${mark}状态`,
        resumable: false,
        archivable,
    });
}
export function sessionsCommand({ manager, logger }) {
    return {
        name: ['sessions', 'session'],
        group: '会话',
        description: '管理会话',
        menu: { label: '会话列表', order: 1 },
        // getter：命令列表构建时不读服务（可选服务可能还没就绪），/help 取用时才判断
        get usage() {
            return usageFor(manager.workspaceRegistryAvailable());
        },
        handler: async (cmdCtx) => {
            let parsed;
            try {
                parsed = parseArgs((cmdCtx.raw ?? '').trim(), {
                    command: 'sessions',
                    terminator: true,
                });
            }
            catch (error) {
                if (!(error instanceof ArgError))
                    throw error;
                return error.message;
            }
            const words = [...parsed.words];
            let sub = words[0] ?? '';
            const rest = words.slice(1);
            const archivable = manager.workspaceRegistryAvailable();
            let page = 1;
            if (/^\d+$/.test(sub)) {
                page = Number(sub);
                sub = '';
            }
            else if ((sub === 'archived' || sub === 'list' || sub === 'workspaces'
                || sub === 'workspace' || sub === 'ws')
                && rest[0] !== undefined && /^\d+$/.test(rest[0])) {
                page = Number(rest[0]);
                rest.shift();
            }
            const loadGroups = async () => {
                try {
                    return await manager.listWorkspaceGroups();
                }
                catch (err) {
                    const message = errorMessage(err);
                    logger?.warn(`/sessions 列举工作区失败: ${message}`);
                    return `⚠️ 读取会话失败: ${message}`;
                }
            };
            const resolveOne = async (arg) => {
                const resolved = await manager.resolveSessionTarget(arg);
                return resolved.ok
                    ? {
                        ok: true,
                        entry: {
                            id: resolved.target.sessionId,
                            ...(resolved.target.title === undefined ? {} : { title: resolved.target.title }),
                        },
                    }
                    : { ok: false, error: resolved.error };
            };
            const render = async () => {
                if (!archivable && (sub === 'archive' || sub === 'a'
                    || sub === 'archived' || sub === 'unarchive' || sub === 'u' || sub === 'restore')) {
                    return `⚠️ 未知子命令: ${safeArg(sub)}${usageHint('sessions')}`;
                }
                switch (sub) {
                    case '':
                    case 'list': {
                        const groups = await loadGroups();
                        if (typeof groups === 'string')
                            return groups;
                        const ordered = orderGroupsByRecency(groups);
                        await manager.fillSessionDetails(sessionPageEntries(ordered, page));
                        return renderGroups(ordered, page, archivable, manager.sessionReferencesAvailable());
                    }
                    case 'workspaces':
                    case 'workspace':
                    case 'ws': {
                        const groups = await loadGroups();
                        if (typeof groups === 'string')
                            return groups;
                        return renderWorkspaces(groups, page);
                    }
                    case 'archived': {
                        const groups = await loadGroups();
                        if (typeof groups === 'string')
                            return groups;
                        const rows = archivedRows(groups);
                        const pages = pageCount(rows.length);
                        if (page >= 1 && page <= pages) {
                            await manager.fillSessionTitles(pageSlice(rows, page).shown.map((row) => row.entry));
                        }
                        return renderArchived(rows, page);
                    }
                    case 'resume':
                    case 'r': {
                        const arg = rest[0] ?? '';
                        if (arg.trim() === '')
                            return `⚠️ 缺少目标 · ${commandLink('/sessions', '选择会话')}`;
                        const target = await resolveOne(arg);
                        if (typeof target === 'string')
                            return target;
                        if (!target.ok) {
                            return `⚠️ ${target.error} · ${commandLink('/sessions', '查看会话')}`;
                        }
                        const outcome = await manager.switchSession(target.entry.id);
                        if (outcome.ok) {
                            const unarchived = outcome.unarchived ? '（已取消归档）' : '';
                            return outcome.reason === 'same'
                                ? `✅ 已是当前会话${unarchived}`
                                : `✅ 已切换到会话「${shortTitle(target.entry)}」 · \`${displayId(target.entry.id)}\`${unarchived}`;
                        }
                        switch (outcome.reason) {
                            case 'not-found':
                                return `⚠️ 这个会话已不存在（可能被删除） · ${commandLink('/sessions', '查看会话')}`;
                            case 'locked':
                                return '⚠️ 这个会话正在别的客户端运行，先在那里关闭再切换';
                            default:
                                return `⚠️ 切换失败: ${outcome.message ?? '未知错误'} · ${commandLink('/sessions', '查看会话')}`;
                        }
                    }
                    case 'rename':
                    case 'rn': {
                        const arg = rest[0] ?? '';
                        const rawTitle = parsed.rest !== undefined
                            ? (rest.length > 1 ? undefined : parsed.rest)
                            : (rest.length > 2 ? undefined : rest[1] ?? '');
                        if (arg.trim() === '') {
                            return `⚠️ 缺少目标${usageHint('sessions')}`;
                        }
                        if (rawTitle === undefined) {
                            return `⚠️ 标题只能一段：有空格就用引号包起来，或写到 -- 之后${usageHint('sessions')}`;
                        }
                        const title = rawTitle.trim();
                        if (title === '') {
                            return `⚠️ 缺少新标题${usageHint('sessions')}`;
                        }
                        const target = await resolveOne(arg);
                        if (typeof target === 'string')
                            return target;
                        if (!target.ok) {
                            return `⚠️ ${target.error} · ${commandLink('/sessions', '查看会话')}`;
                        }
                        const outcome = await manager.renameSessionWithOpen(target.entry.id, title);
                        if (outcome.ok) {
                            return `✅ 会话名已改为「${clip(cleanInline(outcome.title), TITLE_MAX)}」 · \`${displayId(target.entry.id)}\``;
                        }
                        switch (outcome.reason) {
                            case 'no-session':
                                return `⚠️ 这个会话没能接上 · ${commandLink('/sessions', '查看会话')}`;
                            case 'invalid':
                                return '⚠️ 新标题不能为空';
                            case 'not-live':
                                return '❌ 改名失败: 会话已关闭';
                            case 'archived':
                                return `⚠️ 这个会话已归档 · ${commandLink(`/sessions unarchive ${displayId(target.entry.id)}`, '取消归档')}`;
                            case 'locked':
                                return '⚠️ 这个会话正在别的客户端运行，先在那里关闭再改名';
                            case 'not-found':
                                return `⚠️ 这个会话已不存在（可能被删除） · ${commandLink('/sessions', '查看会话')}`;
                            default:
                                return `❌ 改名失败: ${outcome.message ?? '未知错误'}`;
                        }
                    }
                    case 'pin':
                    case 'unpin': {
                        const pinning = sub === 'pin';
                        const rawTarget = parsed.rest !== undefined
                            ? (rest.length > 1 ? undefined : parsed.rest)
                            : (rest.length > 1 ? undefined : rest[0] ?? '');
                        if (rawTarget === undefined) {
                            return `⚠️ 工作区只能一段：有空格就用引号包起来，或写到 -- 之后${usageHint('sessions')}`;
                        }
                        if (rawTarget.trim() === '') {
                            return `⚠️ 缺少工作区${usageHint('sessions')}`;
                        }
                        const groups = await loadGroups();
                        if (typeof groups === 'string')
                            return groups;
                        const target = resolveWorkspaceTarget(groups, rawTarget);
                        if (!target.ok) {
                            return `⚠️ ${target.error} · ${commandLink('/sessions workspaces', '全部工作区')}`;
                        }
                        const label = clip(cleanInline(workspaceLabel(target.group)), TITLE_MAX);
                        if (pinning && target.group.pinned) {
                            return `✅ 已置顶: ${label}`;
                        }
                        if (!pinning && !target.group.pinned) {
                            return `✅ 这个工作区本来就没有置顶: ${label}`;
                        }
                        manager.setWorkspacePinned(target.group.id, pinning);
                        return pinning
                            ? `✅ 已置顶工作区「${label}」`
                            : `✅ 已取消置顶工作区「${label}」`;
                    }
                    case 'archive':
                    case 'a': {
                        const rawTargets = targetTextOf(rest, parsed.rest);
                        if (rawTargets === undefined)
                            return TARGET_FORMAT;
                        const targets = parseTargetsOrError(rawTargets);
                        if ('message' in targets)
                            return targets.message;
                        const batch = await resolveTargets(manager, targets.tokens);
                        // 先记下有没有树：归档会释放记录，之后查不到
                        const worktreeIds = new Set(batch.picks.filter((entry) => manager.hasWorktree(entry.id)).map((entry) => entry.id));
                        const results = [];
                        const skipped = [];
                        for (const entry of batch.picks) {
                            const outcome = await manager.archiveSession(entry.id);
                            if (outcome.ok && outcome.alreadyArchived) {
                                skipped.push(`「${shortTitle(entry)}」本来就在归档里，跳过`);
                            }
                            else {
                                results.push({ entry, outcome });
                            }
                        }
                        if (results.length === 0) {
                            return formatNoPicks(batch.errors, skipped, '没有可归档的会话', commandLink('/sessions', '查看会话'));
                        }
                        const withWorktree = results.some((item) => worktreeIds.has(item.entry.id));
                        const text = renderArchiveResults('archive', results, skipped, batch.errors);
                        return withWorktree
                            ? `${text}\n\n> 💡 工作树随归档清理：干净则删目录，分支保留。`
                            : text;
                    }
                    case 'unarchive':
                    case 'u':
                    case 'restore': {
                        if (rest.length === 0 && parsed.rest === undefined) {
                            return `⚠️ 缺少目标 · ${commandLink('/sessions archived', '已归档')}`;
                        }
                        const rawTargets = targetTextOf(rest, parsed.rest);
                        if (rawTargets === undefined)
                            return TARGET_FORMAT;
                        const targets = parseTargetsOrError(rawTargets);
                        if ('message' in targets)
                            return targets.message;
                        const batch = await resolveTargets(manager, targets.tokens);
                        const results = [];
                        const skipped = [];
                        for (const entry of batch.picks) {
                            const outcome = await manager.unarchiveSession(entry.id);
                            if (outcome.ok && outcome.notArchived) {
                                skipped.push(`「${shortTitle(entry)}」没有归档，跳过`);
                            }
                            else {
                                results.push({ entry, outcome });
                            }
                        }
                        if (results.length === 0) {
                            return formatNoPicks(batch.errors, skipped, '没有可恢复的已归档会话', commandLink('/sessions archived', '已归档'));
                        }
                        return renderArchiveResults('unarchive', results, skipped, batch.errors, manager.sessionReferencesAvailable());
                    }
                    case 'help':
                        return usageFor(archivable);
                    default:
                        return `⚠️ 未知子命令: ${safeArg(sub)}${usageHint('sessions')}`;
                }
            };
            return render();
        },
    };
}
function groupRows(groups) {
    const rows = [];
    for (const group of groups) {
        const visible = group.sessions.filter((entry) => !entry.archived);
        if (visible.length === 0) {
            // 置顶工作区即使没有未归档会话也占一行，保证它不会从全部会话里消失
            if (group.pinned)
                rows.push({ group });
            continue;
        }
        for (const entry of visible)
            rows.push({ group, entry });
    }
    return rows;
}
function displayableGroups(groups) {
    return groups.filter((group) => group.pinned || group.sessions.some((entry) => !entry.archived));
}
function sessionPageEntries(groups, page) {
    const rows = groupRows(displayableGroups(groups));
    const pages = pageCount(rows.length);
    if (page < 1 || page > pages)
        return [];
    return pageSlice(rows, page).shown.flatMap((row) => (row.entry === undefined ? [] : [row.entry]));
}
/** 置顶工作区按传入顺序排最前；其余按组内最新会话活跃顺序，不跟随侧栏顺序；没有可展示行的组沉底并保持传入顺序。 */
function orderGroupsByRecency(groups) {
    const pinned = groups.filter((group) => group.pinned);
    const rest = groups.filter((group) => !group.pinned);
    const rows = groupRows(rest)
        .filter((row) => row.entry !== undefined)
        .sort((left, right) => (right.entry.updatedAt - left.entry.updatedAt)
        || (left.entry.id < right.entry.id ? -1 : 1));
    const ranked = new Set();
    const ordered = [];
    for (const { group } of rows) {
        if (ranked.has(group.id))
            continue;
        ranked.add(group.id);
        ordered.push(group);
    }
    return [...pinned, ...ordered, ...rest.filter((group) => !ranked.has(group.id))];
}
function renderWorkspaces(groups, page = 1) {
    const workspaces = [
        ...groups.filter((group) => group.path !== '' && group.pinned),
        ...groups.filter((group) => group.path !== '' && !group.pinned),
    ];
    const total = workspaces.length;
    if (total === 0) {
        return [
            '### 🗂 全部工作区（0 个）',
            '',
            '还没有工作区',
        ].join('\n');
    }
    const pages = pageCount(total);
    if (page < 1 || page > pages) {
        return pageOutOfRange(page, pages, (next) => `/sessions workspaces ${next}`);
    }
    const lines = [
        `### 🗂 全部工作区（${total} 个）`,
        '',
    ];
    for (const group of pageSlice(workspaces, page).shown) {
        lines.push(...workspaceHeader(group.title, group.path, group.missing, true, group.pinned, workspacePinLink(group)));
    }
    const nav = pageLinks(page, pages, (next) => `/sessions workspaces ${next}`);
    if (nav.length > 0)
        lines.push('', actionRow(...nav));
    lines.push('', commandLink('/sessions', '全部会话'));
    return lines.join('\n');
}
function renderGroups(groups, page = 1, archivable = true, referenceable = false) {
    const displayable = displayableGroups(groups);
    const rows = groupRows(displayable);
    const totalSessions = rows.filter((row) => row.entry !== undefined).length;
    const archivedTotal = groups.reduce((sum, group) => sum + group.sessions.filter((entry) => entry.archived).length, 0);
    if (rows.length === 0) {
        const lines = ['### 🗂 全部会话（0 个工作区 · 0 个会话）', ''];
        // 有归档会话时不能说「还没有任何会话」：有入口就把入口一起给出来
        if (archivedTotal > 0) {
            lines.push('会话都已归档');
        }
        else {
            lines.push('还没有任何会话');
        }
        lines.push(...sessionsFooter(archivable, archivedTotal > 0));
        return lines.join('\n');
    }
    const pages = pageCount(rows.length);
    if (page < 1 || page > pages) {
        return pageOutOfRange(page, pages, (next) => `/sessions ${next}`);
    }
    const shown = pageSlice(rows, page).shown;
    // 当前项只从可展示的行里找：指针指向的会话已不在清单里就不显示，不编死 id
    const current = rows.find((row) => row.entry?.current)?.entry;
    const onPage = new Set(shown.flatMap((row) => (row.entry === undefined ? [] : [row.entry.id])));
    // 当前项不在本页时仍把运行状态标在 id 前：这里没有「状态」入口可挂，值首标记是唯一提示
    const fields = current !== undefined && !onPage.has(current.id)
        ? [`**当前**: ${sessionMark(sessionActivity(current.running, current.liveJobs, current.runningChildren))}${displayId(current.id)}`]
        : [];
    const lines = [
        `### 🗂 全部会话（${displayable.length} 个工作区 · ${totalSessions} 个会话）`,
        '',
        ...fields,
        ...(fields.length > 0 ? [''] : []),
    ];
    let lastGroupId;
    for (const [i, { group, entry }] of shown.entries()) {
        if (group.id !== lastGroupId) {
            if (lastGroupId !== undefined)
                lines.push('');
            lines.push(...workspaceHeader(group.title, group.path, group.missing, true, group.pinned, workspacePinLink(group)));
            lastGroupId = group.id;
        }
        if (entry === undefined)
            continue;
        if (shown[i - 1]?.group.id !== group.id)
            lines.push('');
        lines.push(renderLine(entry, renderRow(entry, { showCurrent: true })));
        lines.push(quickLinks(entry, archivable, referenceable));
    }
    const nav = pageLinks(page, pages, (next) => `/sessions ${next}`);
    if (nav.length > 0)
        lines.push('', actionRow(...nav));
    lines.push(...sessionsFooter(archivable, archivedTotal > 0));
    return lines.join('\n').trimEnd();
}
function sessionsFooter(archivable, hasArchived) {
    return ['', actionRow(commandLink('/sessions workspaces', '全部工作区'), archivable && hasArchived && commandLink('/sessions archived', '已归档'))];
}
/** 渲染与补标题共用这一份顺序，切片才能落在同一批行上。 */
function archivedRows(groups) {
    const seen = new Set();
    const rows = [];
    for (const group of groups) {
        for (const entry of group.sessions) {
            if (!entry.archived || seen.has(entry.id))
                continue;
            seen.add(entry.id);
            rows.push({ group, entry });
        }
    }
    return rows;
}
function renderArchived(rows, page = 1) {
    const total = rows.length;
    if (total === 0) {
        return [
            '### 🗄 已归档（0 个工作区 · 0 个会话）',
            '',
            '没有已归档的会话',
            '',
            commandLink('/sessions', '全部会话'),
        ].join('\n');
    }
    const pages = pageCount(total);
    if (page < 1 || page > pages) {
        return pageOutOfRange(page, pages, (next) => `/sessions archived ${next}`);
    }
    const shown = pageSlice(rows, page).shown;
    const workspaceCount = new Set(rows.map((row) => row.group.id)).size;
    const lines = [
        `### 🗄 已归档（${workspaceCount} 个工作区 · ${total} 个会话）`,
        '',
    ];
    let lastGroupId;
    for (const { group, entry } of shown) {
        if (group.id !== lastGroupId) {
            if (lastGroupId !== undefined)
                lines.push('');
            lines.push(...workspaceHeader(group.title, group.path, group.missing), '');
            lastGroupId = group.id;
        }
        lines.push(commandLink(`/sessions unarchive ${displayId(entry.id)}`, renderRow(entry)));
    }
    const nav = pageLinks(page, pages, (next) => `/sessions archived ${next}`);
    if (nav.length > 0)
        lines.push('', actionRow(...nav));
    lines.push('', commandLink('/sessions', '全部会话'));
    return lines.join('\n');
}
function formatNoPicks(errors, skipped, fallback, next) {
    const lines = [
        ...errors.map((error) => `⚠️ ${error}`),
        ...skipped.map((note) => `· ${note}`),
    ];
    if (errors.length === 0)
        lines.unshift(`⚠️ ${fallback}`);
    if (next !== undefined)
        lines.push(next);
    return lines.join('\n');
}
function renderArchiveResults(verb, results, skipped, errors, referenceable = false) {
    if (results.length === 1 && skipped.length === 0 && errors.length === 0) {
        const only = results[0];
        return verb === 'archive'
            ? renderArchive(only.entry, only.outcome)
            : renderUnarchive(only.entry, only.outcome, referenceable);
    }
    const okCount = results.filter((item) => item.outcome.ok).length;
    const failCount = results.length - okCount;
    const action = verb === 'archive' ? '归档' : '取消归档';
    const head = okCount === 0
        ? `⚠️ ${failCount} 个会话${action}失败`
        : verb === 'archive'
            ? `🗄 已归档 ${okCount} 个会话${failCount > 0 ? `，${failCount} 个失败` : ''}`
            : `♻️ 已取消归档 ${okCount} 个会话${failCount > 0 ? `，${failCount} 个失败` : ''}`;
    const lines = [head, ''];
    results.forEach(({ entry, outcome }, index) => {
        const label = `${index + 1}. ${shortTitle(entry)} \`${displayId(entry.id)}\``;
        lines.push(outcome.ok ? `✅ ${label}` : `⚠️ ${label}\n${archiveFailureText(entry, outcome, verb)}`);
    });
    for (const note of skipped)
        lines.push(`· ${note}`);
    for (const error of errors)
        lines.push(`⚠️ ${error}`);
    const remapped = results.reduce((sum, item) => sum + (item.outcome.remapped ?? 0), 0);
    if (remapped > 0)
        lines.push('', '当前聊天已切到新会话');
    // 全部失败时回到操作前的列表；有成功项才去目标列表
    const allFailed = okCount === 0;
    const footer = verb === 'archive'
        ? (allFailed ? commandLink('/sessions', '全部会话') : commandLink('/sessions archived', '已归档'))
        : (allFailed ? commandLink('/sessions archived', '已归档') : commandLink('/sessions', '全部会话'));
    lines.push('', footer);
    return lines.join('\n');
}
function renderArchive(entry, outcome) {
    if (!outcome.ok) {
        return `⚠️ ${archiveFailureText(entry, outcome, 'archive')} · ${commandLink('/sessions', '查看会话')}`;
    }
    const lines = [`🗄 已归档「${shortTitle(entry)}」 · \`${displayId(entry.id)}\``];
    if (outcome.alreadyArchived)
        lines.push('它本来就在归档里');
    if ((outcome.remapped ?? 0) > 0)
        lines.push('当前聊天已切到新会话');
    lines.push('', commandLink(`/sessions unarchive ${displayId(entry.id)}`, '取消归档'));
    return lines.join('\n');
}
function renderUnarchive(entry, outcome, referenceable) {
    if (!outcome.ok) {
        return `⚠️ ${archiveFailureText(entry, outcome, 'unarchive')} · ${commandLink('/sessions archived', '已归档')}`;
    }
    // 取消归档后不给状态入口：此状态下点开只会回「没有这个会话」，停止也无从谈起
    const links = sessionLinkRow(entry.id, {
        referenceable,
        pull: true,
        stoppable: false,
    });
    return [
        `♻️ 已取消归档「${shortTitle(entry)}」 · \`${displayId(entry.id)}\``,
        '',
        links,
    ].join('\n');
}
/** 失败原因文案，不含 ⚠️ 前缀；单条与批量共用 */
function archiveFailureText(entry, outcome, verb) {
    const action = verb === 'archive' ? '归档' : '取消归档';
    switch (outcome.reason) {
        case 'not-found':
            return `${action}失败: 宿主找不到会话 \`${displayId(entry.id)}\`（可能已被删除）`;
        case 'busy':
            return `${action}失败: 该会话还有工作在运行`;
        case 'unavailable':
            return `${action}失败: 当前部署不支持${action}`;
        default:
            return `${action}失败: ${outcome.message ?? '未知错误'}`;
    }
}
//# sourceMappingURL=sessions.js.map