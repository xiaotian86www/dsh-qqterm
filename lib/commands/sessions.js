/**
 * 会话管理命令：/sessions（别名 /session）
 *
 * 子命令：
 *   /sessions                     按工作区分组列出全部会话（行尾 ✅ 标当前，生成中「⚡ 状态」，
 *                                 带工作树的会话在短 id 后标 🌳）
 *   /sessions <页码>              列表的下一页（超过一页时才用）
 *   /sessions workspaces [页码]   列出全部工作区（含没有会话的，路径可直接开新会话）
 *   /sessions archived [页码]     列出已归档的会话（每条都可点击取消归档）
 *   /sessions resume <id>         把当前聊天切到指定会话，接上历史继续
 *   /sessions archive <目标[,目标…]>   归档会话（从列表与 Web 侧栏隐藏，日志保留）
 *   /sessions unarchive <目标[,目标…]> 取消归档，让它重新可用
 *
 * 归档目标只收一段：多个会话用逗号写在同一个词里，或整段写到 `--` 之后。
 *
 * **句柄规则（唯一要记住的一条）**：会话目标一律用 8 位短 id（行首 `#` 后那串），
 * 列表不编号——序号只适合单页列表，翻页、分组后容易和「第几条」对不上。
 *
 * 工作区目标只认完整路径：置顶入口里那个词就是列表展示的路径。
 *
 * 会话目标写 id 前缀（至少 4 位，8 位短 id 正好）或完整 id；多个目标用英文逗号
 * 分隔，一次最多 10 个，逐个执行、逐个报告，单个失败不影响其它。
 *
 * 输出统一走 sendMarkdownChunked（与 /model、/preset 一致）：普通字符串回复
 * 不会按 markdown 渲染，`###` 和 `<qqbot-cmd-input>` 会原样显示成文本。
 * 列表里每条会话渲染成可点击命令，点一下就把对应子命令填进输入框；
 * 工作区组标题只把路径做成这样的命令（填入 `/new --dir <路径> -- `），名字保持纯文本。
 *
 * 归档走宿主 `workspaceRegistry.archiveSession`：只往 registry 的全局归档集里
 * 加一个 id，Web 侧栏与本命令都不再列出它，磁盘日志原样保留，随时可取消归档。
 *
 * 归档相关子命令只在部署提供 workspaceRegistry 时存在：没有该服务时按未知子命令
 * 处理，用法页也不列这几行。
 *
 * 本插件**不提供物理删除**：宿主没有删除 API，按下层存储布局删目录既不可恢复，
 * 又容易撞上文件占用（Windows 上会话被 Web 端打开就删不掉）。归档是可逆的，
 * 足够满足「从列表里拿掉」的需求。
 */
import { isAbsolute } from 'node:path';
import { ownerOnlyAuth } from "./auth.js";
import { ArgError, parseArgs, quoteArg } from "./args.js";
import { getScopePeer, formatRelativeTime, sendMarkdownChunked, shortSessionId } from "../shared/index.js";
import { cleanInline, clip, commandLink, commandLinkRaw } from "../shared/inline.js";
import { sessionDiffLink, sessionReferenceLink, sessionReplyLink, sessionResumeLink, sessionStatusLink, sessionTargetLabel, } from "../transport/session-source.js";
import { errorMessage } from "../shared/utils.js";
import { pageCount, pageLinks, pageOutOfRange, pageSlice } from "../shared/paging.js";
/** 标题渲染上限（日志标题可能很长） */
const TITLE_MAX = 28;
/** 一次最多处理多少个目标：够用，又不至于一条命令刷出几十行 */
const MAX_TARGETS = 10;
/** 用户输入只用于展示：净化 + 截断，空值给 — */
function safeArg(raw) {
    const cleaned = cleanInline(raw);
    return cleaned === '' ? '—' : clip(cleaned, TITLE_MAX);
}
/**
 * 会话管理鉴权：与聊天同一权限面，只允许唯一绑定用户。
 *
 * 归档会让会话从列表里消失，列表里还能看到会话标题，因此未绑定用户一律拒绝
 * （fail-closed），直接复用命令层的 ownerOnlyAuth。
 */
export const sessionAdminAuth = ownerOnlyAuth;
/**
 * 用法页：归档相关子命令只在部署提供 workspaceRegistry 时出现，
 * 免得用户看到一条注定回「不支持」的命令。
 */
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
/**
 * 把用户输入解析成清单里的一条目标。
 *
 * 句柄只有一种：id。完整 id、带 `session-` 前缀的 id、列表里那 8 位短 id 都认，
 * 前面可以带 `#`。短 id 可能是纯数字（uuid 前 8 位恰好都是数字的概率约 2%），
 * 所以数字串同样按 id 前缀处理，没有「第几个」的含义。
 *
 * 泛型版本让 `/stop <id>` 这类「在别的清单里找目标」的命令复用同一套匹配与报错，
 * 不在命令里另写一份前缀规则。
 */
export function matchSessionTarget(entries, raw) {
    const arg = raw.trim().replace(/^#/, '');
    const printable = safeArg(raw.trim());
    if (arg === '')
        return { ok: false, error: '缺少目标（会话短 id）' };
    if (arg.length < 4) {
        return {
            ok: false,
            error: /^\d+$/.test(arg)
                ? `不能按序号选，用列表里的 8 位短 id（收到 ${printable}）`
                : 'id 至少 4 位，列表里的 8 位短 id 直接可用',
        };
    }
    // 完整 id、带 session- 前缀的 id、列表里展示的短 id 都认
    const matches = entries.filter((entry) => entry.id === arg
        || entry.id.startsWith(arg)
        || shortId(entry.id).startsWith(arg));
    if (matches.length === 0)
        return { ok: false, error: `没有匹配的会话: ${printable}` };
    if (matches.length > 1)
        return { ok: false, error: `id 前缀匹配到 ${matches.length} 个会话，多写几位再试` };
    const entry = matches[0];
    return entry ? { ok: true, entry } : { ok: false, error: `没有匹配的会话: ${printable}` };
}
/** 会话清单版：规则与 `matchSessionTarget` 同一份 */
export function resolveSessionTarget(entries, raw) {
    return matchSessionTarget(entries, raw);
}
/**
 * 把分组列表摊平成可解析的会话清单（按 id 去重）。
 *
 * 列表按工作区分组，解析与批量目标都按全量清单找：同一会话可能出现在多个组里，
 * 摊平后只留第一条。
 */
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
/**
 * 按短 id 解析用户指名的会话：先查宿主全量清单（与 /sessions 同一份），
 * 清单读不到时退回已获取集合。
 *
 * 只在列表里出现、QQ 还没获取的会话也算「存在」：命令要读现场时再调用
 * openNamedSession 接回来，不把「没获取」当成「没有」。
 */
export async function resolveNamedSession(manager, scope, peerId, raw, logger) {
    let entries;
    try {
        entries = flattenGroups(await manager.listWorkspaceGroups(scope, peerId));
    }
    catch (err) {
        const message = errorMessage(err);
        logger?.warn(`列举会话失败: ${message}`);
        entries = manager.listAcquiredSessions().map((record) => ({ id: record.sessionId }));
    }
    const target = matchSessionTarget(entries, raw);
    return target.ok ? { ok: true, entry: target.entry } : { ok: false, text: target.error };
}
/**
 * 读会话现场前先接回来：还没获取的按 /pull、/to 同一条路接进已获取集合
 * （`openOnly`，不切指针）。已归档的不接，交回执去说。
 *
 * @param verb 这条命令在做的事（「读取会话状态」「停止」「插话」），只用于失败文案
 */
export async function openNamedSession(manager, scope, peerId, senderId, replyTarget, entry, verb, logger) {
    const label = sessionTargetLabel(entry.id, entry.title);
    const existing = manager.getSessionRecord(scope, peerId, entry.id);
    if (existing !== undefined)
        return { ok: true, record: existing };
    let opened;
    try {
        opened = await manager.switchSession(scope, peerId, entry.id, senderId, replyTarget, {
            openOnly: true,
        });
    }
    catch (err) {
        const message = errorMessage(err);
        logger?.warn(`${verb}接回会话失败 sessionId=${entry.id}: ${message}`);
        return { ok: false, text: `❌ ${verb}失败: ${label}\n${message}` };
    }
    if (!opened.ok)
        return { ok: false, text: openSessionFailure(opened, entry.id, label, verb) };
    const record = manager.getSessionRecord(scope, peerId, entry.id);
    if (record === undefined)
        return { ok: false, text: `❌ ${verb}失败: ${label}\n会话没接回来` };
    return { ok: true, record };
}
/** 接回失败时的话：只报哪件事没成与原因；已归档的给取消归档入口 */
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
/** 工作区在文案里的名字：没有标题时落到路径 */
function workspaceLabel(group) {
    return group.title.trim() !== '' ? group.title : group.path;
}
/** 路径比较口径：Windows 大小写与斜杠不敏感，末尾分隔符忽略 */
function foldWorkspacePath(path) {
    const trimmed = path.replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? trimmed.replace(/\//g, '\\').toLowerCase() : trimmed;
}
/**
 * 把用户输入解析成一个工作区。
 *
 * 只认完整路径：置顶入口显示的就是列表里的路径，用户照着打或直接点。路径按平台
 * 口径比较（Windows 大小写与斜杠不敏感、忽略末尾分隔符）。不认名字与 id——名字
 * 允许重名，id 是 36 位 uuid、没人愿意对着数位数。未分组没有路径，不参与置顶。
 */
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
/**
 * 把 `1,3,9d2c4410` 这样的输入拆成多个目标 token。
 *
 * 英文逗号是约定写法；全角逗号一并接受（手机上更容易打出来）。空段忽略，
 * 允许逗号前后带空格。
 */
export function parseTargetTokens(raw) {
    return raw
        .split(/[,，]/)
        .map((token) => token.trim())
        .filter((token) => token !== '');
}
/**
 * 逐个解析目标；某个 token 解析失败只记错误，不影响其它 token。
 *
 * 所有目标都按 `all`（全量，含别的项目与已归档）解析——列表上看到哪个短 id
 * 都能直接操作，不管它出现在哪个视图里。
 */
function resolveTargets(all, tokens) {
    const picks = [];
    const errors = [];
    const seen = new Set();
    for (const token of tokens) {
        const result = resolveSessionTarget(all, token);
        if (!result.ok) {
            errors.push(result.error);
            continue;
        }
        // 不同写法可能指向同一个会话，去重后再执行，避免重复归档/恢复
        if (seen.has(result.entry.id))
            continue;
        seen.add(result.entry.id);
        picks.push(result.entry);
    }
    return { picks, errors };
}
const TARGET_FORMAT = '⚠️ 目标只能一段：多个会话用逗号写在一个词里，或写到 -- 之后 · 用法: /help sessions';
/**
 * 目标只收一段：多个会话用逗号写在一个词里，或整段写到 `--` 之后。
 *
 * 返回 undefined 表示写法不对：`--` 之前还有词，或没包引号又写成多段。
 */
function targetTextOf(rest, afterTerminator) {
    if (afterTerminator !== undefined)
        return rest.length === 0 ? afterTerminator : undefined;
    return rest.length > 1 ? undefined : rest[0] ?? '';
}
/** 拆 token 并做数量校验；返回字符串表示要直接回给用户 */
function parseTargetsOrError(raw) {
    const tokens = parseTargetTokens(raw);
    if (tokens.length === 0)
        return { message: '⚠️ 缺少目标 · 用法: /help sessions' };
    if (tokens.length > MAX_TARGETS) {
        return { message: `⚠️ 一次最多处理 ${MAX_TARGETS} 个会话，分两次执行` };
    }
    return { tokens };
}
/** 展示用短 id：去掉统一的 `session-` 前缀，避免只显示出一个前缀 */
export function shortId(id) {
    return shortSessionId(id);
}
/**
 * 展示用 id：短 id 前面加 `#`。
 *
 * 列表行首只有这一种句柄，`#` 让它在正文里一眼能认出来，也能直接粘进命令里
 * ——解析时会去掉这个前缀。
 */
function displayId(id) {
    return `#${shortId(id)}`;
}
/** 标题压缩成单行短文本（换行会打散列表，引号会破坏命令标签属性） */
function shortTitle(entry) {
    const raw = cleanInline(entry.title ?? '');
    if (raw === '')
        return '未命名会话';
    return clip(raw, TITLE_MAX);
}
/**
 * 工作区路径做成可点击命令：点一下把 `/new --dir <绝对路径> -- ` 填进输入框。
 *
 * `--` 之后整段原样是提示词：用户点开只补正文，带空格或以 `-` 开头的提示词
 * 都不用再补 `--` 或包引号。
 *
 * 路径不走 cleanInline——它会把 `_` `*` `~` 之类删掉，按钮上的地址就和
 * 真实目录对不上；这里只去换行，再按属性值转义。
 */
function workspaceLink(path) {
    const label = path.replace(/[\r\n]+/g, ' ').trim();
    // 路径带空格时必须加引号：切词器会把 `--dir` 的值截到第一个空格，后半截变成提示词
    const quoted = quoteArg(label);
    if (quoted === undefined)
        return undefined;
    return commandLinkRaw(`/new --dir ${quoted} -- `, label);
}
/**
 * 工作区标题旁的置顶快捷入口。
 *
 * 用完整路径寻址：名字允许重名，id 太长。路径放不进命令（同时含两种引号）或
 * 未分组时不给入口，不编一条点了会出错的命令。
 */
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
/**
 * 工作区标题行。
 *
 * `linkable` 只在浏览视图里开：目录存在时把路径渲染成 `/new --dir <路径> -- ` 命令，
 * 工作区名保持纯文本。未分组、目录不存在、不是绝对路径时保持纯文本——
 * 点了也到不了那个目录。目录不存在时单独一行：状态图标只能放行首。
 * `pinLink` 是工作区标题旁的置顶 / 取消置顶快捷入口，由调用方按 `group.pinned` 生成。
 */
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
    // 引号包不住的值（同时含两种引号）退回纯文本，不编一条执行不了的命令
    const target = (linkable && !missing && absolute ? workspaceLink(path) : undefined) ?? `\`${path}\``;
    // 没有 registry 的部署只有路径：不编造工作区名，整行就是入口
    const body = pinLink === undefined ? target : `${target} · ${pinLink}`;
    const lines = name === '' ? [`${pin}${body}`] : [`${pin}**${name}** · ${body}`];
    if (missing)
        lines.push('⚠️ 目录不存在');
    return lines;
}
/** 生成中的状态标记：跟在「状态」入口前 */
export const RUNNING_MARK = '⚡';
/** 等后台任务结束的状态标记；与 ⚡ 互斥，生成优先 */
export const WAITING_MARK = '⏳';
/** 带工作树的会话标记：跟在短 id 后，不占行首 */
export const WORKTREE_MARK = '🌳';
/**
 * 会话状态判定：看是否生成、名下有没有仍在跑的后台任务。
 *
 * 判定只在这一个函数里，/status 与会话行不各自比较字段。⚡ 与 ⏳ 互斥：
 * 生成中优先——后台任务结束前这一轮仍会继续，不能读成「只在等任务」。
 */
export function sessionActivity(running, liveJobs) {
    if (running)
        return 'running';
    return liveJobs > 0 ? 'waiting' : 'idle';
}
/** 状态标记（带尾随空格）：拼在「状态」入口前；空闲不占位置 */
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
/**
 * 把一行渲染成可点击命令。
 *
 * 当前会话这一行也走同一个命令：`/sessions resume` 自身会识别「已是当前会话」
 * 并直接提示，链接层不需要为当前项换命令。仍用按钮渲染是因为 QQ 把
 * `<qqbot-cmd-input>` 渲染成带内边距的块，纯文本行是齐左的，混在一起会错位。
 */
function renderLine(entry, label) {
    return commandLink(`/sessions resume ${displayId(entry.id)}`, label);
}
/**
 * 会话行尾的快捷操作：不改当前指针的几个动作，按行给。
 *
 * - `回复`：把 `/to #短id -- ` 填进输入框，给这个会话发消息。列表不区分是不是
 *   当前会话、也不区分是否已打开，一律给——会话还没打开时 `/to` 会先把它接回来。
 * - `引用`：把 `@session:#短id ` 填进输入框，让模型引用这个会话的内容；当前会话也给，
 *   入口不按是否为当前会话区分，是否引用得成由宿主判定。
 * - `回放`：`/pull #短id`，把这个会话最近一条到达 QQ 的内容再收回一遍；
 *   当前会话也给，不必先切过去。
 * - `差异`：`/diff #短id`，看这个会话工作区的未提交改动；当前会话也给，不必切过去。
 * - `状态` / `停止`：`/status #短id` 与 `/stop #短id`，恒定给出，不按这一行是否在生成
 *   决定给不给；运行状态由「状态」入口上的 ⚡ / ⏳ 说，空闲时点开由 `/stop` 自己回答
 *   「没有进行中的生成」。
 * - `归档`：`/sessions archive #短id`，从列表与 Web 侧栏收走（日志保留，可取消归档）。
 *   部署没有 `workspaceRegistry` 时这条命令按未知子命令处理，所以也不给入口。
 *
 * 只有未归档、当页可见的会话才走到这里：列表滤掉了已归档的行（它们在 `/sessions archived`
 * 里各有「取消归档」入口，已归档的也拉不出来）。另起一行，行首直接是动作，动作之间用
 * ` · ` 分隔，位置不随标题长短移动（不靠缩进：markdown 会丢掉行首空格）。
 */
function quickLinks(entry, archivable, referenceable) {
    const links = [sessionReplyLink(entry.id)];
    // 引用只在部署有跨会话引用时给：没有该服务时 mention 只是普通文本。当前会话也给，
    // 入口本身不区分是不是当前会话。
    if (referenceable)
        links.push(sessionReferenceLink(entry.id));
    links.push(commandLink(`/pull ${displayId(entry.id)}`, '回放'));
    links.push(sessionDiffLink(entry.id));
    // 状态与停止恒定给出：生成中 / 等后台任务的标记跟「状态」入口放在一起，
    // 点开就是进度与模型；停止紧跟其后，看到标记就知道该点哪里。
    const mark = sessionMark(sessionActivity(entry.running, entry.liveJobs));
    links.push(sessionStatusLink(entry.id, `${mark}状态`));
    links.push(commandLink(`/stop ${displayId(entry.id)}`, '停止'));
    if (archivable)
        links.push(commandLink(`/sessions archive ${displayId(entry.id)}`, '归档'));
    return links.join(' · ');
}
export function sessionsCommand({ manager, config, logger }) {
    return {
        name: ['sessions', 'session'],
        // 会话里可能含其它 chat 的历史标题，归档会影响所有人的列表：只允许私聊 + 唯一绑定用户
        scope: 'c2c',
        authorized: sessionAdminAuth(config, logger),
        description: '管理会话',
        // getter：命令列表构建时不读服务（可选服务可能还没就绪），/help 取用时才判断
        get usage() {
            return usageFor(manager.workspaceRegistryAvailable());
        },
        handler: async (cmdCtx) => {
            // 切词按约定俗成：空格分隔，带空格的目标或标题用引号包起来；认不出的参数
            // 由 parseArgs 直接回绝
            let parsed;
            try {
                parsed = parseArgs((cmdCtx.command?.raw ?? '').trim(), {
                    command: 'sessions',
                    // 标题写到 `--` 之后时整段原样；其余子命令照旧
                    terminator: true,
                });
            }
            catch (error) {
                if (!(error instanceof ArgError))
                    throw error;
                // 参数写错也要走 markdown 通道（与 render 的返回同一出口）
                await sendMarkdownChunked(error.message);
                return { kind: 'noop' };
            }
            const words = [...parsed.words];
            let sub = words[0] ?? '';
            const rest = words.slice(1);
            const { scope, peerId } = getScopePeer(cmdCtx);
            // 没有 workspaceRegistry 的部署：列表照常按目录分组，只是没有工作区名与归档
            const archivable = manager.workspaceRegistryAvailable();
            // `/sessions 2` = 全部会话第二页；`archived 2` / `list 2` / `workspaces 2` 同理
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
                    return await manager.listWorkspaceGroups(scope, peerId);
                }
                catch (err) {
                    const message = errorMessage(err);
                    logger?.warn(`/sessions 列举工作区失败: ${message}`);
                    return `⚠️ 读取会话失败: ${message}`;
                }
            };
            /**
             * 解析单个目标：查全量清单（含别的项目与已归档）。
             * 返回字符串表示已经是要直接回给用户的错误。
             */
            const resolveOne = async (arg) => {
                const groups = await loadGroups();
                if (typeof groups === 'string')
                    return groups;
                return resolveSessionTarget(flattenGroups(groups), arg);
            };
            const render = async () => {
                // 没有 registry 时归档子命令按未知子命令处理，与其它拼错的子命令同一句话
                if (!archivable && (sub === 'archive' || sub === 'a'
                    || sub === 'archived' || sub === 'unarchive' || sub === 'u' || sub === 'restore')) {
                    return `⚠️ 未知子命令: ${safeArg(sub)} · 用法: /help sessions`;
                }
                switch (sub) {
                    case '':
                    case 'list': {
                        const groups = await loadGroups();
                        if (typeof groups === 'string')
                            return groups;
                        // 先按活跃顺序排好工作区再切页：补标题与渲染必须落在同一批行上
                        const ordered = orderGroupsByRecency(groups);
                        // 只为当前页的行读标题：列表不知道会翻到哪一页，不能一次全读
                        const rows = pageSlice(groupRows(ordered), page).shown;
                        const entries = rows.flatMap((row) => (row.entry === undefined ? [] : [row.entry]));
                        await manager.fillSessionTitles(entries);
                        // 工作树同样只为当页的行读：冷会话要扫一次日志，翻页后再补下一页
                        await manager.fillSessionWorktrees(entries);
                        return renderGroups(ordered, page, archivable, manager.sessionReferencesAvailable());
                    }
                    case 'workspaces':
                    case 'workspace':
                    case 'ws': {
                        const groups = await loadGroups();
                        if (typeof groups === 'string')
                            return groups;
                        // workspace / ws 与 workspaces 同义，统一走工作区列表
                        return renderWorkspaces(groups, page);
                    }
                    case 'archived': {
                        const groups = await loadGroups();
                        if (typeof groups === 'string')
                            return groups;
                        const rows = archivedRows(groups);
                        await manager.fillSessionTitles(pageSlice(rows, page).shown.map((row) => row.entry));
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
                        if (target.entry.current)
                            return '✅ 已是当前会话';
                        // 回执要写会话名；列表按页补标题，这里只补命中的这一条
                        await manager.fillSessionTitles([target.entry]);
                        const outcome = await manager.switchSession(scope, peerId, target.entry.id, cmdCtx.message.senderId ?? peerId, { scope, targetId: peerId });
                        if (outcome.ok) {
                            const unarchived = outcome.unarchived ? '（已取消归档）' : '';
                            return `✅ 已切换到会话「${shortTitle(target.entry)}」 · \`${displayId(target.entry.id)}\`${unarchived}`;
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
                        // 标题只收一段：引号包起来的一段，或 `--` 之后的整段，不把词拼回字符串
                        const rawTitle = parsed.rest !== undefined
                            ? (rest.length > 1 ? undefined : parsed.rest)
                            : (rest.length > 2 ? undefined : rest[1] ?? '');
                        if (arg.trim() === '') {
                            return '⚠️ 缺少目标 · 用法: /help sessions';
                        }
                        if (rawTitle === undefined) {
                            return '⚠️ 标题只能一段：有空格就用引号包起来，或写到 -- 之后 · 用法: /help sessions';
                        }
                        const title = rawTitle.trim();
                        if (title === '') {
                            return '⚠️ 缺少新标题 · 用法: /help sessions';
                        }
                        const target = await resolveOne(arg);
                        if (typeof target === 'string')
                            return target;
                        if (!target.ok) {
                            return `⚠️ ${target.error} · ${commandLink('/sessions', '查看会话')}`;
                        }
                        const outcome = await manager.renameSessionWithOpen(target.entry.id, title, scope, peerId, cmdCtx.message.senderId ?? peerId, { scope, targetId: peerId });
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
                        // 目标只收一段：引号包起来的一段，或 `--` 之后的整段
                        const rawTarget = parsed.rest !== undefined
                            ? (rest.length > 1 ? undefined : parsed.rest)
                            : (rest.length > 1 ? undefined : rest[0] ?? '');
                        if (rawTarget === undefined) {
                            return '⚠️ 工作区只能一段：有空格就用引号包起来，或写到 -- 之后 · 用法: /help sessions';
                        }
                        if (rawTarget.trim() === '') {
                            return '⚠️ 缺少工作区 · 用法: /help sessions';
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
                        // 目标需要跨工作区全量清单（可能来自别的项目）
                        const groups = await loadGroups();
                        if (typeof groups === 'string')
                            return groups;
                        const all = flattenGroups(groups);
                        const batch = resolveTargets(all, targets.tokens);
                        // 跳过项与结果行都写会话名，按命中目标补标题
                        await manager.fillSessionTitles(batch.picks);
                        const skipped = batch.picks
                            .filter((entry) => entry.archived)
                            .map((entry) => `「${shortTitle(entry)}」本来就在归档里，跳过`);
                        const picks = batch.picks.filter((entry) => !entry.archived);
                        if (picks.length === 0) {
                            return formatNoPicks(batch.errors, skipped, '没有可归档的会话', commandLink('/sessions', '查看会话'));
                        }
                        // 先记下有没有树：归档会释放记录，之后查不到
                        const withWorktree = picks.some((entry) => manager.hasWorktree(entry.id));
                        const results = [];
                        for (const entry of picks) {
                            results.push({ entry, outcome: await manager.archiveSession(entry.id) });
                        }
                        const text = renderArchiveResults('archive', results, skipped, batch.errors);
                        return withWorktree
                            ? `${text}\n\n> 💡 工作树随归档清理：干净则删目录，分支保留。`
                            : text;
                    }
                    case 'unarchive':
                    case 'u':
                    case 'restore': {
                        const groups = await loadGroups();
                        if (typeof groups === 'string')
                            return groups;
                        const all = flattenGroups(groups);
                        const archived = all.filter((entry) => entry.archived);
                        if (archived.length === 0) {
                            return `⚠️ 没有已归档的会话 · ${commandLink('/sessions', '全部会话')}`;
                        }
                        if (rest.length === 0 && parsed.rest === undefined) {
                            return `⚠️ 缺少目标 · ${commandLink('/sessions archived', '已归档')}`;
                        }
                        const rawTargets = targetTextOf(rest, parsed.rest);
                        if (rawTargets === undefined)
                            return TARGET_FORMAT;
                        const targets = parseTargetsOrError(rawTargets);
                        if ('message' in targets)
                            return targets.message;
                        const batch = resolveTargets(all, targets.tokens);
                        // 跳过项与结果行都写会话名，按命中目标补标题
                        await manager.fillSessionTitles(batch.picks);
                        const skipped = batch.picks
                            .filter((entry) => !entry.archived)
                            .map((entry) => `「${shortTitle(entry)}」没有归档，跳过`);
                        const picks = batch.picks.filter((entry) => entry.archived);
                        if (picks.length === 0) {
                            return formatNoPicks(batch.errors, skipped, '没有可恢复的已归档会话', commandLink('/sessions archived', '已归档'));
                        }
                        const results = [];
                        for (const entry of picks) {
                            results.push({ entry, outcome: await manager.unarchiveSession(entry.id) });
                        }
                        return renderArchiveResults('unarchive', results, skipped, batch.errors, manager.sessionReferencesAvailable());
                    }
                    case 'help':
                        return usageFor(archivable);
                    default:
                        return `⚠️ 未知子命令: ${safeArg(sub)} · 用法: /help sessions`;
                }
            };
            // 统一走 markdown 通道：否则 `###` 与 <qqbot-cmd-input> 会成为字面文本
            await sendMarkdownChunked(await render());
            return { kind: 'noop' };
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
/**
 * `全部会话` 的工作区顺序：与 `/sessions` 同一口径。
 *
 * 置顶工作区按传入顺序排在最前；其余工作区先把可展示的行按最近人类消息
 * 时间倒序（同一时间按会话 id 升序），再按组内第一行出现的位置排组——组顺序
 * 就是组内最新会话的活跃顺序，不跟随侧栏顺序。没有可展示行的工作区（整组
 * 已归档、空工作区）沉底并保持传入顺序；未置顶的这类组渲染时不出标题。
 */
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
/**
 * 渲染全部工作区（`/sessions workspaces`，按工作区分页）。
 *
 * 与 `/sessions` 不同，这里以工作区为单位：没有会话的工作区也占一行，路径仍可
 * 点开新会话。组顺序沿用宿主返回的顺序（Web 侧栏的记账顺序）；只列工作区与
 * 路径，不展示会话信息；未分组没有工作区路径，不算工作区。
 *
 * @param groups 工作区分组，保持传入顺序
 * @param page 页码（1 起）
 */
function renderWorkspaces(groups, page = 1) {
    // 置顶工作区排在前面，组内保持宿主返回的顺序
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
        lines.push('', nav.join(' · '));
    lines.push('', commandLink('/sessions', '全部会话'));
    return lines.join('\n');
}
/**
 * 渲染全部会话的分组列表（`/sessions`，按会话分页）。
 *
 * 每行只给 8 位短 id，不编号；生成中的「状态」入口标 ⚡、等后台任务的标 ⏳，当前项
 * 在本页时行尾标 ✅。当前项在别的页时，标题下单独写一行 `**当前**:`，
 * 翻页后也知道当前是哪个；清单里没有当前行就什么都不写。
 *
 * 一页 10 条会话，跨工作区连续；翻页后仍会重复当前页首条所属工作区的
 * 标题。没有未归档会话的工作区（空工作区、整组已归档）默认不占位；置顶
 * 工作区例外，始终保留标题行。全部工作区走 `/sessions workspaces`，已
 * 归档的会话走 `/sessions archived`。
 * 页脚常给「全部工作区」，有归档会话时再加「已归档」。
 *
 * 组标题来自 registry 的工作区名；没有 registry 时只有目录路径。
 *
 * @param groups 工作区分组，已按展示顺序排好（见 `orderGroupsByRecency`）
 * @param page 页码（1 起）
 * @param archivable 部署里有没有 registry（决定页脚是否给已归档入口）
 */
function renderGroups(groups, page = 1, archivable = true, referenceable = false) {
    // 只列有未归档会话的工作区：空工作区、整组已归档的工作区都不在这里占位，
    // 否则标题下没有一行会话（全部工作区看 workspaces，归档看 archived）。
    // 置顶工作区例外：它必须始终出现，没有会话时只留标题行。
    const displayable = groups.filter((group) => group.pinned || group.sessions.some((entry) => !entry.archived));
    const rows = groupRows(displayable);
    // 置顶组没有会话时只有标题行；这一行参与分页，但不能算进会话数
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
        ? [`**当前**: ${sessionMark(sessionActivity(current.running, current.liveJobs))}${displayId(current.id)}`]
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
        // 没有会话的置顶组只留标题；下一条会话的组标题前由下一组补空行
        if (entry === undefined)
            continue;
        // 组标题与第一条会话之间空一行
        if (shown[i - 1]?.group.id !== group.id)
            lines.push('');
        lines.push(renderLine(entry, renderRow(entry, { showCurrent: true })));
        lines.push(quickLinks(entry, archivable, referenceable));
    }
    const nav = pageLinks(page, pages, (next) => `/sessions ${next}`);
    if (nav.length > 0)
        lines.push('', nav.join(' · '));
    lines.push(...sessionsFooter(archivable, archivedTotal > 0));
    return lines.join('\n').trimEnd();
}
/**
 * 全部会话的页脚：常给「全部工作区」，有归档会话时再加「已归档」。
 *
 * 页脚先空一行，入口用 ` · ` 连成一行。
 */
function sessionsFooter(archivable, hasArchived) {
    const links = [commandLink('/sessions workspaces', '全部工作区')];
    if (archivable && hasArchived)
        links.push(commandLink('/sessions archived', '已归档'));
    return ['', links.join(' · ')];
}
/**
 * 已归档会话的行序列，保持工作区分组的顺序与组内原顺序。
 *
 * 渲染与补标题共用这一份顺序，切片才能落在同一批行上。
 */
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
/**
 * 渲染已归档列表（可分页）。
 *
 * 与 `/sessions` 同一套分组：组标题写工作区名与路径，
 * 行里只留短 id、标题与时间，不再重复工作区。每条都是取消归档的按钮。
 */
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
        lines.push('', nav.join(' · '));
    lines.push('', commandLink('/sessions', '全部会话'));
    return lines.join('\n');
}
/**
 * 没有可执行目标时的回包：错误项带 ⚠️，跳过项用 `· ` 单列。
 *
 * 第一行必须是图标开头——命令回复要和大模型正文一眼分开；只有跳过项时
 * 先补一行汇总，避免整条消息以 `· ` 开头。
 */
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
/**
 * 渲染归档 / 取消归档结果。
 *
 * 单目标时保留逐条详情；多目标时给一份清单（每行一个 ✅/⚠️），跳过项与解析
 * 失败项单列，避免一条命令几十行把聊天刷屏。
 */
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
/** 渲染单条归档结果 */
function renderArchive(entry, outcome) {
    if (!outcome.ok) {
        return `⚠️ ${archiveFailureText(entry, outcome, 'archive')} · ${commandLink('/sessions', '查看会话')}`;
    }
    const lines = [`🗄 已归档「${shortTitle(entry)}」 · \`${displayId(entry.id)}\``];
    if (outcome.alreadyArchived)
        lines.push('它本来就在归档里');
    if ((outcome.remapped ?? 0) > 0)
        lines.push('当前聊天已切到新会话');
    // 按钮单独成块：与 /status 的停止入口、批量结果一样，先空一行再给按钮
    lines.push('', commandLink(`/sessions unarchive ${displayId(entry.id)}`, '取消归档'));
    return lines.join('\n');
}
/** 渲染单条取消归档结果 */
function renderUnarchive(entry, outcome, referenceable) {
    if (!outcome.ok) {
        return `⚠️ ${archiveFailureText(entry, outcome, 'unarchive')} · ${commandLink('/sessions archived', '已归档')}`;
    }
    // 取消归档后，这个会话和其它会话没有区别：尾部按统一顺序给回复、引用、回放、切换。
    // 状态入口不给——此状态下点开状态只会回一句「没有这个会话」。
    const links = [sessionReplyLink(entry.id)];
    if (referenceable)
        links.push(sessionReferenceLink(entry.id));
    links.push(commandLink(`/pull ${displayId(entry.id)}`, '回放'), sessionDiffLink(entry.id), sessionResumeLink(entry.id));
    return [
        `♻️ 已取消归档「${shortTitle(entry)}」 · \`${displayId(entry.id)}\``,
        '',
        links.join(' · '),
    ].join('\n');
}
/** 归档 / 取消归档失败的原因文案（不含 ⚠️ 前缀，单条与批量共用） */
function archiveFailureText(entry, outcome, verb) {
    const action = verb === 'archive' ? '归档' : '取消归档';
    switch (outcome.reason) {
        case 'not-found':
            return `${action}失败: 宿主找不到会话 \`${displayId(entry.id)}\`（可能已被删除）`;
        case 'busy':
            return `${action}失败: 该会话还有工作在运行`;
        default:
            return `${action}失败: ${outcome.message ?? '未知错误'}`;
    }
}
//# sourceMappingURL=sessions.js.map