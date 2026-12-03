/**
 * 会话管理命令：/sessions（别名 /session）
 *
 * 子命令：
 *   /sessions                     列出 QQ 已持有的会话（跨工作区，生成中行首 ⚡，当前项 ✅）
 *   /sessions <页码>              持有列表的下一页（超过一页时才用）
 *   /sessions all                 按工作区分组列出全部会话（标 📌 与行首 ⚡，不标当前）
 *   /sessions archived [页码]     列出已归档的会话（每条都可点击取消归档）
 *   /sessions resume <id>         把当前聊天切到指定会话，接上历史继续
 *   /sessions archive [页码]       列出可归档的会话，每条都可点击归档
 *   /sessions archive <目标[,目标…]>   归档会话（从列表与 Web 侧栏隐藏，日志保留）
 *   /sessions unarchive <目标[,目标…]> 取消归档，让它重新可用
 *
 * 归档目标只收一段：多个会话用逗号写在同一个词里，或整段写到 `--` 之后。
 *
 * **句柄规则（唯一要记住的一条）**：所有目标一律用 8 位短 id（行首 `#` 后那串），
 * 列表不编号——序号只适合单页列表，翻页、分组后容易和「第几条」对不上。
 *
 * 「目标」是 id 前缀（至少 4 位，8 位短 id 正好）或完整 id；多个目标用英文逗号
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
import { sessionReplyLink, sessionStatusLink } from "../transport/session-source.js";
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
        '`/sessions [页码]` 工作中会话',
        '`/sessions all [页码]` 全部会话',
        ...(archivable ? ['`/sessions archived [页码]` 已归档会话'] : []),
        '`/sessions resume <id>` 切换到指定会话',
        '`/sessions rename <id> <新标题>` 重命名会话',
        ...(archivable
            ? [
                '`/sessions archive [页码]` 列出待归档会话',
                '`/sessions archive <id>[,…]` 归档会话',
                '`/sessions unarchive <id>[,…]` 取消归档',
            ]
            : []),
        '',
        '目标用 8 位短 id（行首 `#` 后那串）；多个会话用逗号写在同一个词里，或整段写到 `--` 之后',
    ].join('\n');
}
/**
 * 把用户输入解析成清单里的一条目标。
 *
 * 句柄只有一种：id。完整 id、带 `session-` 前缀的 id、列表里那 8 位短 id 都认，
 * 前面可以带 `#`。短 id 可能是纯数字（uuid 前 8 位恰好都是数字的概率约 2%），
 * 所以数字串同样按 id 前缀处理，不再有「第几个」的含义。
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
                ? `序号已移除，用列表里的 8 位短 id（收到 ${printable}）`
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
 * 都能直接操作，不再区分「序号只在某个视图里有效」。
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
 * 工作区标题行。
 *
 * `linkable` 只在浏览视图里开：目录存在时把路径渲染成 `/new --dir <路径> -- ` 命令，
 * 工作区名保持纯文本。未分组、目录不存在、不是绝对路径时保持纯文本——
 * 点了也到不了那个目录。目录不存在时单独一行：状态图标只能放行首。
 */
function workspaceHeader(title, path, missing, linkable = false) {
    const name = clip(cleanInline(title), TITLE_MAX);
    if (path === '') {
        const label = name || '未分组';
        return missing ? [`**${label}**`, '⚠️ 目录不存在'] : [`**${label}**`];
    }
    // 宿主的 workspace.path 都是绝对路径；相对路径交给 /new 会落到进程目录，
    // 不是用户点的那个工作区，所以不给入口
    const absolute = isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path);
    // 引号包不住的值（同时含两种引号）退回纯文本，不编一条执行不了的命令
    const target = (linkable && !missing && absolute ? workspaceLink(path) : undefined) ?? `\`${path}\``;
    // 没有 registry 的部署只有路径：不编造工作区名，整行就是入口
    const lines = name === '' ? [target] : [`**${name}** · ${target}`];
    if (missing)
        lines.push('⚠️ 目录不存在');
    return lines;
}
/** 生成中的行首标记 */
export const RUNNING_MARK = '⚡';
/** 等后台任务结束的行首标记；与 ⚡ 互斥，生成优先 */
export const WAITING_MARK = '⏳';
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
/** 行首状态标记（带尾随空格）；空闲不占位置 */
export function sessionMark(activity) {
    if (activity === 'running')
        return `${RUNNING_MARK} `;
    if (activity === 'waiting')
        return `${WAITING_MARK} `;
    return '';
}
function renderRow(entry, options = {}) {
    const body = [];
    body.push(displayId(entry.id));
    body.push(shortTitle(entry));
    const time = formatRelativeTime(entry.updatedAt);
    if (time !== '—')
        body.push(time);
    // 持有标记固定放行尾
    if (options.showHeld && entry.held)
        body.push('📌');
    // 当前项标记放行尾，与 /model、/preset 的按钮标签一致
    const tail = options.showCurrent && entry.current ? ' ✅' : '';
    // 状态图标放行首、标记放行尾：生成中 / 等后台任务的行分别以 ⚡ / ⏳ 开头
    const mark = sessionMark(sessionActivity(entry.running, entry.liveJobs));
    return `${mark}${body.join(' · ')}${tail}`;
}
/**
 * 把一行渲染成可点击命令。
 *
 * 当前会话这一行也走同一个命令：`/sessions resume` 自身会识别「已是当前会话」
 * 并直接提示，链接层不需要为当前项换命令。仍用按钮渲染是因为 QQ 把
 * `<qqbot-cmd-input>` 渲染成带内边距的块，纯文本行是齐左的，混在一起会错位。
 */
function renderLine(entry, label, extra = '') {
    const line = commandLink(`/sessions resume ${displayId(entry.id)}`, label);
    return extra === '' ? line : `${line} · ${extra}`;
}
/**
 * 会话行尾的快捷操作：不改当前指针的四个动作，只给工作中的会话。
 *
 * - `回复`：把 `/to #短id -- ` 填进输入框，给这个会话发消息。当前会话本来就在跟它
 *   说话，不给；其余一律给——列表不区分会话是否已打开，不给入口等于把「冷会话」
 *   这个概念漏到界面上（会话还没打开时 `/to` 会先把它接回来）。
 * - `回放`：`/pull #短id`，把这个会话最近一条到达 QQ 的内容再收回一遍；
 *   当前会话也给，不必先切过去。
 * - `停止`：`/stop #短id`，给正在生成或名下有后台任务的会话；真正空闲时没有可停的东西。
 * - `归档`：`/sessions archive #短id`，从列表与 Web 侧栏收走（日志保留，可取消归档）。
 *   部署没有 `workspaceRegistry` 时这条命令按未知子命令处理，所以也不给入口。
 *
 * 只有工作中的会话才走到这里：两个列表都滤掉已归档的行（它们在 `/sessions archived`
 * 里各有「取消归档」入口，已归档的也拉不出来）。与行首的整行切换入口同处一行，用 ` · ` 分隔。
 */
function quickLinks(entry, archivable) {
    const links = [];
    if (!entry.current) {
        links.push(sessionReplyLink(entry.id));
    }
    links.push(commandLink(`/pull ${displayId(entry.id)}`, '回放'));
    // 活跃行给状态入口：当前会话也能用无参 /status，但行里有链接更好认
    if (entry.running || entry.liveJobs > 0)
        links.push(sessionStatusLink(entry.id));
    if (entry.running || entry.liveJobs > 0)
        links.push(commandLink(`/stop ${displayId(entry.id)}`, '停止'));
    if (archivable)
        links.push(commandLink(`/sessions archive ${displayId(entry.id)}`, '归档'));
    return links.join(' · ');
}
/**
 * 持有列表底部：归档 / 全部视图；当前指针不在列表里时补一个恢复入口，
 * 免得当前会话被同名会话顶掉后只剩一句提示、没有动作。
 */
function heldFooter(recoverId, archivable = true) {
    const parts = [
        ...(archivable ? [commandLink('/sessions archive', '归档')] : []),
        commandLink('/sessions all', '全部会话'),
    ];
    if (recoverId !== undefined) {
        parts.push(commandLink(`/sessions resume ${displayId(recoverId)}`, '恢复当前'));
    }
    return parts.join(' · ');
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
                await sendMarkdownChunked(cmdCtx, error.message, config.textChunkLimit);
                return { kind: 'noop' };
            }
            const words = [...parsed.words];
            let sub = words[0] ?? '';
            const rest = words.slice(1);
            const { scope, peerId } = getScopePeer(cmdCtx);
            // 没有 workspaceRegistry 的部署：列表照常按目录分组，只是没有工作区名与归档
            const archivable = manager.workspaceRegistryAvailable();
            // `/sessions 2` = 持有列表第二页；`all 2` / `archived 2` 同理
            let page = 1;
            if (/^\d+$/.test(sub)) {
                page = Number(sub);
                sub = '';
            }
            else if ((sub === 'archived' || sub === 'all' || sub === 'groups'
                || sub === 'workspaces' || sub === 'list')
                && rest[0] !== undefined && /^\d+$/.test(rest[0])) {
                page = Number(rest[0]);
                rest.shift();
            }
            const loadHeld = async () => {
                try {
                    const entries = await manager.listHeldSessions(scope, peerId);
                    // 按工作区分组后排序：列表顺序固定，翻页不跳组
                    return groupHeldOrder(entries);
                }
                catch (err) {
                    const message = errorMessage(err);
                    logger?.warn(`/sessions 列举工作中会话失败: ${message}`);
                    return `⚠️ 读取工作中会话失败: ${message}`;
                }
            };
            const loadGroups = async () => {
                try {
                    return await manager.listWorkspaceGroups(scope, peerId);
                }
                catch (err) {
                    const message = errorMessage(err);
                    logger?.warn(`/sessions all 列举工作区失败: ${message}`);
                    return `⚠️ 读取工作区失败: ${message}`;
                }
            };
            /** 全量会话（跨工作区、按 id 去重），用于 id 前缀解析与归档页 */
            const flattenGroups = (groups) => {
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
            };
            /**
             * 解析单个目标：先查持有集合，再查全量清单（含别的项目与已归档）。
             * 返回字符串表示已经是要直接回给用户的错误。
             */
            const resolveOne = async (arg) => {
                const held = await loadHeld();
                if (typeof held !== 'string') {
                    const fromHeld = resolveSessionTarget(held, arg);
                    if (fromHeld.ok)
                        return fromHeld;
                }
                const groups = await loadGroups();
                if (typeof groups === 'string')
                    return typeof held === 'string' ? held : groups;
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
                        const loaded = await loadHeld();
                        if (typeof loaded === 'string')
                            return loaded;
                        return renderHeldList(loaded, manager.currentSessionId(), page, archivable);
                    }
                    case 'workspace':
                    case 'ws':
                        return `⚠️ \`/sessions workspace\` 已移除 · 用 ${commandLink('/sessions all', '全部会话')} 找会话`;
                    case 'all':
                    case 'groups':
                    case 'workspaces': {
                        const groups = await loadGroups();
                        if (typeof groups === 'string')
                            return groups;
                        // 先按活跃顺序排好工作区再切页：补标题与渲染必须落在同一批行上
                        const ordered = orderGroupsByRecency(groups);
                        // 只为当前页的行读标题：分组列表不知道会翻到哪一页，不能一次全读
                        const rows = pageSlice(groupRows(ordered), page).shown;
                        await manager.fillSessionTitles(rows.map((row) => row.entry));
                        return renderGroups(ordered, page, archivable);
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
                    case 'archive':
                    case 'a': {
                        // 只给页码 = 翻候选页：没有序号后，1–3 位数字只可能是页码
                        let pickerPage = 1;
                        let listing = rest.length === 0 && parsed.rest === undefined;
                        if (parsed.rest === undefined && rest.length === 1 && /^\d{1,3}$/.test(rest[0])) {
                            pickerPage = Number(rest[0]);
                            listing = true;
                        }
                        // 不带目标 = 页脚「归档」链接的落地页：列所有工作区的候选，与
                        // `/sessions all` 同源；宿主列表暂时没返回的持有会话也补进来
                        if (listing) {
                            const groups = await loadGroups();
                            if (typeof groups === 'string')
                                return groups;
                            const loadedHeld = await loadHeld();
                            if (typeof loadedHeld === 'string')
                                return loadedHeld;
                            const fromGroups = flattenGroups(groups);
                            const known = new Set(fromGroups.map((entry) => entry.id));
                            // 组顺序沿用工作区顺序，工作区由候选视图的组标题交代
                            const candidates = [
                                ...fromGroups,
                                ...loadedHeld.filter((entry) => !known.has(entry.id)),
                            ].filter((entry) => !entry.archived);
                            if (candidates.length === 0) {
                                return groups.length === 0
                                    ? '🗂 还没有任何会话'
                                    : `⚠️ 没有未归档的会话 · ${commandLink('/sessions archived', '查看已归档')}`;
                            }
                            await manager.fillSessionTitles(pageSlice(candidates, pickerPage).shown);
                            return renderArchivePicker(candidates, pickerPage);
                        }
                        const rawTargets = targetTextOf(rest, parsed.rest);
                        if (rawTargets === undefined)
                            return TARGET_FORMAT;
                        const targets = parseTargetsOrError(rawTargets);
                        if ('message' in targets)
                            return targets.message;
                        // 目标需要跨工作区全量清单（可能来自 /sessions all），
                        // 再补上宿主列表暂时没返回的持有会话
                        const groups = await loadGroups();
                        if (typeof groups === 'string')
                            return groups;
                        let all = flattenGroups(groups);
                        const loadedHeld = await loadHeld();
                        if (typeof loadedHeld !== 'string') {
                            const heldIds = new Set(loadedHeld.map((entry) => entry.id));
                            all = [...loadedHeld, ...all.filter((entry) => !heldIds.has(entry.id))];
                        }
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
                            return `⚠️ 没有已归档的会话 · ${commandLink('/sessions archive', '归档会话')}`;
                        }
                        if (rest.length === 0 && parsed.rest === undefined) {
                            return `⚠️ 缺少目标 · ${commandLink('/sessions archived', '查看已归档')}`;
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
                            return formatNoPicks(batch.errors, skipped, '没有可恢复的已归档会话', commandLink('/sessions archived', '查看已归档'));
                        }
                        const results = [];
                        for (const entry of picks) {
                            results.push({ entry, outcome: await manager.unarchiveSession(entry.id) });
                        }
                        return renderArchiveResults('unarchive', results, skipped, batch.errors);
                    }
                    case 'help':
                        return usageFor(archivable);
                    default:
                        return `⚠️ 未知子命令: ${safeArg(sub)} · 用法: /help sessions`;
                }
            };
            // 统一走 markdown 通道：否则 `###` 与 <qqbot-cmd-input> 会成为字面文本
            await sendMarkdownChunked(cmdCtx, await render(), config.textChunkLimit);
            return { kind: 'noop' };
        },
    };
}
/** 分组键：优先路径（同名工作区不合并），没有路径才退回标题 */
function workspaceKey(entry) {
    const path = (entry.workspacePath ?? '').trim().toLowerCase();
    if (path !== '')
        return `path:${path}`;
    const title = (entry.workspace ?? '').trim();
    return title === '' ? 'ungrouped' : `title:${title.toLowerCase()}`;
}
/**
 * 按工作区把一段持有会话聚成组，保持组第一次出现的顺序。
 *
 * 组内行沿用传入顺序，分页切的是这份扁平顺序。
 */
function groupHeldEntries(entries) {
    const groups = [];
    const byKey = new Map();
    for (const entry of entries) {
        const key = workspaceKey(entry);
        let group = byKey.get(key);
        if (group === undefined) {
            const title = cleanInline(entry.workspace ?? '');
            // 路径要原样进可点击命令，只去换行。cleanInline 会删掉 `_` 等字符，
            // 用净化后的路径开新会话就落到别的目录了。
            const path = (entry.workspacePath ?? '').replace(/[\r\n]+/g, ' ').trim();
            group = {
                // 没有工作区名（没有 registry）时保持空串，组标题只显示路径
                title: title === '' && path === '' ? '未分组' : title,
                path,
                missing: entry.workspaceMissing === true,
                rows: [],
            };
            byKey.set(key, group);
            groups.push(group);
        }
        else if (entry.workspaceMissing === true) {
            group.missing = true;
        }
        group.rows.push(entry);
    }
    return groups;
}
/**
 * 持有列表的展示顺序：按工作区分组，组内保持传入顺序（最近人类消息时间倒序）。
 */
function groupHeldOrder(entries) {
    return groupHeldEntries(entries).flatMap((group) => group.rows);
}
/**
 * 渲染持有列表（`/sessions`，可分页）。
 *
 * 这里才是「QQ 正在使用哪些会话」：按工作区分组（组标题与 `/sessions all`
 * 同一套写法），组内用行首 ⚡ 标生成中、⏳ 标等后台任务，行尾 ✅ 标当前项；目标一律用 8 位短 id。
 *
 * @param entries 已持有会话（已按工作区分组，组内按最近人类消息时间倒序）
 * @param currentId 当前指针；不在持有列表里时单独补一行
 * @param page 页码（1 起）
 * @param archivable 部署里有没有 registry（决定页脚是否给归档入口）
 */
function renderHeldList(entries, currentId, page, archivable = true) {
    const total = entries.length;
    const pages = pageCount(total);
    if (page < 1 || page > pages) {
        return pageOutOfRange(page, pages, (next) => `/sessions ${next}`);
    }
    const shown = pageSlice(entries, page).shown;
    const workspaceCount = groupHeldEntries(entries).length;
    const currentEntry = entries.find((entry) => entry.current);
    const currentLineId = currentId !== undefined && !shown.some((entry) => entry.current)
        ? currentId
        : undefined;
    // 只有当前指针不在持有集合里才需要「恢复」；只是翻到别的页不用
    const missingCurrentId = currentLineId !== undefined && currentEntry === undefined
        ? currentLineId
        : undefined;
    const fields = [];
    // 当前项不在这一页时单独补一行：翻到第 2 页也能看到当前是哪个。
    // 指针指向的会话不在名单里（例如刚 /new 过或名册被清）就只给 id，不编状态；
    // 生成中 / 等后台任务的写法与会话行一致，标记紧跟在字段名后面。
    if (currentLineId !== undefined) {
        const mark = currentEntry === undefined
            ? ''
            : sessionMark(sessionActivity(currentEntry.running, currentEntry.liveJobs));
        fields.push(`**当前**: ${mark}${displayId(currentLineId)}`);
    }
    const lines = [
        `### 🗂 工作中会话（${workspaceCount} 个工作区 · ${total} 个会话）`,
        '',
        ...fields,
        ...(fields.length > 0 ? [''] : []),
    ];
    if (total === 0) {
        lines.push('还没有工作中会话');
        lines.push('', heldFooter(missingCurrentId, archivable));
        return lines.join('\n');
    }
    groupHeldEntries(shown).forEach((group, groupIndex) => {
        if (groupIndex > 0)
            lines.push('');
        lines.push(...workspaceHeader(group.title, group.path, group.missing, true), '');
        for (const row of group.rows) {
            lines.push(renderLine(row, renderRow(row, { showCurrent: true }), quickLinks(row, archivable)));
        }
    });
    const nav = pageLinks(page, pages, (next) => `/sessions ${next}`);
    if (nav.length > 0)
        lines.push('', nav.join(' · '));
    lines.push('', heldFooter(missingCurrentId, archivable));
    return lines.join('\n');
}
/**
 * 渲染「选择要归档的会话」（`/sessions archive` 不带目标时的落地页）。
 *
 * 页脚里的「归档」只能填进不带目标的命令，所以这里再给一层可点击候选：
 * 点一条就把 `/sessions archive <id>` 填进输入框。候选覆盖所有工作区（与
 * `/sessions all` 同源），按工作区分组，组标题与 `/sessions`、`/sessions all`
 * 同一写法；最多 10 条，不编号。
 *
 * 超过一页时用页码翻页（`/sessions archive 2`），下一页仍是同一份候选清单。
 */
function renderArchivePicker(entries, page = 1) {
    const total = entries.length;
    const pages = pageCount(total);
    if (page < 1 || page > pages) {
        return pageOutOfRange(page, pages, (next) => `/sessions archive ${next}`);
    }
    const shown = pageSlice(entries, page).shown;
    const workspaceCount = groupHeldEntries(entries).length;
    const lines = [
        `### 🗄 归档候选（${workspaceCount} 个工作区 · ${total} 个会话）`,
        '',
    ];
    groupHeldEntries(shown).forEach((group, groupIndex) => {
        if (groupIndex > 0)
            lines.push('');
        // 候选页只管挑会话，组标题不挂「新会话」入口，避免和本页动作抢点击
        lines.push(...workspaceHeader(group.title, group.path, group.missing), '');
        for (const row of group.rows) {
            const label = renderRow(row, { showHeld: true });
            lines.push(commandLink(`/sessions archive ${displayId(row.id)}`, label));
        }
    });
    const nav = pageLinks(page, pages, (next) => `/sessions archive ${next}`);
    if (nav.length > 0)
        lines.push('', nav.join(' · '));
    lines.push('', commandLink('/sessions', '工作中会话'));
    return lines.join('\n');
}
/**
 * `/sessions all` 的行序列：跳过已归档的会话，跨工作区连续编号。
 *
 * 渲染与补标题共用这一份顺序；组标题只在行跨组时重复。
 */
function groupRows(groups) {
    const rows = [];
    for (const group of groups) {
        for (const entry of group.sessions) {
            if (!entry.archived)
                rows.push({ group, entry });
        }
    }
    return rows;
}
/**
 * `全部会话` 的工作区顺序：与 `/sessions` 同一口径。
 *
 * 先把可展示的行按最近人类消息时间倒序（同一时间按会话 id 升序），再按组内
 * 第一行出现的位置排组——组顺序就是组内最新会话的活跃顺序，不跟随侧栏顺序。
 * 没有可展示行的工作区（整组已归档、空工作区）沉底并保持传入顺序，它们只在
 * 最后一页给一句提示。
 */
function orderGroupsByRecency(groups) {
    const rows = groupRows(groups).sort((left, right) => (right.entry.updatedAt - left.entry.updatedAt)
        || (left.entry.id < right.entry.id ? -1 : 1));
    const ranked = new Set();
    const ordered = [];
    for (const { group } of rows) {
        if (ranked.has(group.id))
            continue;
        ranked.add(group.id);
        ordered.push(group);
    }
    return [...ordered, ...groups.filter((group) => !ranked.has(group.id))];
}
/**
 * 渲染全部会话的分组列表（`/sessions all`，按会话分页）。
 *
 * 每行只给 8 位短 id，不编号；持有会话加 `📌` 标记，生成中的行首标 ⚡、
 * 等后台任务的标 ⏳，但不标当前项（当前只在 `/sessions` 里标）。
 *
 * 一页 10 条会话，跨工作区连续；翻页后仍会重复当前页首条所属工作区的
 * 标题。会话全部归档的工作区放在最后一页，避免每页重复；这些工作区只给
 * 标题（路径仍可点开新会话），不报已归档数量。
 *
 * 组标题来自 registry 的工作区名；没有 registry 时只有目录路径。
 *
 * @param groups 工作区分组，已按展示顺序排好（见 `orderGroupsByRecency`）
 * @param page 页码（1 起）
 * @param archivable 部署里有没有 registry（决定页脚是否给归档入口）
 */
function renderGroups(groups, page = 1, archivable = true) {
    const visible = groups.filter((group) => group.sessions.length > 0);
    if (visible.length === 0) {
        return [
            '### 🗂 全部会话（0 个工作区 · 0 个会话）',
            '',
            '还没有任何会话',
            '',
            commandLink('/sessions', '工作中会话'),
        ].join('\n');
    }
    const rows = groupRows(visible);
    const total = rows.length;
    const pages = pageCount(total);
    if (page < 1 || page > pages) {
        return pageOutOfRange(page, pages, (next) => `/sessions all ${next}`);
    }
    const shown = pageSlice(rows, page).shown;
    const lines = [
        `### 🗂 全部会话（${visible.length} 个工作区 · ${total} 个会话）`,
        '',
    ];
    let lastGroupId;
    for (const { group, entry } of shown) {
        if (group.id !== lastGroupId) {
            if (lastGroupId !== undefined)
                lines.push('');
            lines.push(...workspaceHeader(group.title, group.path, group.missing, true), '');
            lastGroupId = group.id;
        }
        lines.push(renderLine(entry, renderRow(entry, { showHeld: true }), quickLinks(entry, archivable)));
    }
    // 全部归档的工作区只留标题：数量对挑会话没有意义，工作区本身仍是新会话入口
    const allArchived = visible.filter((group) => !group.sessions.some((entry) => !entry.archived));
    if (page === pages && allArchived.length > 0) {
        if (shown.length > 0)
            lines.push('');
        allArchived.forEach((group, index) => {
            if (index > 0)
                lines.push('');
            lines.push(...workspaceHeader(group.title, group.path, group.missing, true), '');
        });
    }
    const archivedTotal = visible.reduce((sum, group) => sum + group.sessions.filter((entry) => entry.archived).length, 0);
    const nav = pageLinks(page, pages, (next) => `/sessions all ${next}`);
    if (nav.length > 0)
        lines.push('', nav.join(' · '));
    const footer = [commandLink('/sessions', '工作中会话')];
    if (archivable && archivedTotal > 0)
        footer.push(commandLink('/sessions archived', '查看已归档'));
    lines.push('', footer.join(' · '));
    return lines.join('\n').trimEnd();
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
 * 与 `/sessions all`、`/sessions archive` 同一套分组：组标题写工作区名与路径，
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
            commandLink('/sessions archive', '归档会话'),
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
    lines.push('', commandLink('/sessions', '工作中会话'));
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
function renderArchiveResults(verb, results, skipped, errors) {
    if (results.length === 1 && skipped.length === 0 && errors.length === 0) {
        const only = results[0];
        return verb === 'archive'
            ? renderArchive(only.entry, only.outcome)
            : renderUnarchive(only.entry, only.outcome);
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
        ? (allFailed ? commandLink('/sessions', '工作中会话') : commandLink('/sessions archived', '查看已归档'))
        : (allFailed ? commandLink('/sessions archived', '查看已归档') : commandLink('/sessions', '工作中会话'));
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
function renderUnarchive(entry, outcome) {
    if (!outcome.ok) {
        return `⚠️ ${archiveFailureText(entry, outcome, 'unarchive')} · ${commandLink('/sessions archived', '查看已归档')}`;
    }
    return [
        `♻️ 已取消归档「${shortTitle(entry)}」 · \`${displayId(entry.id)}\``,
        '',
        commandLink(`/sessions resume ${displayId(entry.id)}`, '继续会话'),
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