import { ArgError, optionValue, parseArgs, usageHint } from "./args.js";
import { sessionOpenedHead, WorktreeError, worktreeErrorText, worktreeReceipt, } from "../session/index.js";
import { buildPromptBody } from "../prompt-body.js";
import { takeQuote } from "./quote.js";
import { sessionDiffLink, sessionReplyLink, sessionResumeLink, sessionStatusLink, sessionStopLink, } from "../session-source.js";
import { errorMessage } from "../shared/utils.js";
/** `--dir` 后面没跟工作区 */
const DIR_MISSING = `⚠️ --dir 后要跟工作区${usageHint('new')}`;
/** `--background` 没给提示词：后台会话没有要跑的东西 */
const BACKGROUND_MISSING = `⚠️ --background 需要提示词${usageHint('new')}`;
/** 提示词多段却没包引号：只收一段，不把词拼回字符串 */
const PROMPT_FORMAT = `⚠️ 提示词只能一段：有空格就用引号包起来，或写到 \`--\` 之后${usageHint('new')}`;
/**
 * 工作区标签：有 registry 用标题，否则贴完整路径（title 只是路径末段，只在 registry
 * 里唯一）。建树回执只说会话落在哪个工作区；树在哪儿不在这里，`/status` 有工作树行。
 */
function workspaceLabelOf(info, registry) {
    if (info === undefined)
        return undefined;
    return registry && info.title !== '' ? info.title : `\`${info.path}\``;
}
/**
 * 团队模式没开成：会话照常回执，另起一行只说事实——不回滚会话，也不把「开成了」
 * 说成成功。
 */
function withTeamFailure(head, teamError) {
    return teamError === undefined ? head : `${head}\n⚠️ 团队模式没开: ${teamError}`;
}
/**
 * 会话开好了、提示词却没发出去：成功回执照给，另起一行只说事实——说成「没能开启
 * 会话」会把已经存在的会话说没，用户可能再开一个。
 */
function withPromptFailure(head, promptError) {
    return promptError === undefined ? head : `${head}\n⚠️ 提示词没能发出: ${promptError}`;
}
/**
 * 待定设置没落成（模型 / 强度 / 权限）：会话照常回执，另起一行只说事实，
 * 与入站消息那条「设置没生效」同一句。
 */
function withSettingFailure(head, settingWarning) {
    return settingWarning === undefined ? head : `${head}\n⚠️ 设置没生效: ${settingWarning}`;
}
/*
 * 回执底部的可点入口。带标签的文本必须走 markdown 通道（sendText）：
 * handler 返回字符串时 SDK 按纯文本发出，`<qqbot-cmd-input>` 会原样露出来。
 */
/**
 * 前台回执：新会话已经接上，给回复、状态、差异与停止。
 *
 * 两个入口都带这个新会话的短 id：回执说的就是它，之后指针换到别的会话，点开旧回执
 * 仍然作用于这里，不会变成看 / 停当前那个。
 */
function foregroundNewLinks(sessionId) {
    return [
        sessionReplyLink(sessionId),
        sessionStatusLink(sessionId),
        sessionDiffLink(sessionId),
        sessionStopLink(sessionId),
    ].join(' · ');
}
/** 后台回执：会话不切走当前指针，给回复、状态、差异、切换与停止 */
function backgroundNewLinks(sessionId) {
    return [
        sessionReplyLink(sessionId),
        sessionStatusLink(sessionId),
        sessionDiffLink(sessionId),
        sessionResumeLink(sessionId),
        sessionStopLink(sessionId),
    ].join(' · ');
}
/**
 * `/new` 的参数：`--dir`（`-d`）指定工作区，`--worktree`（`-w`）要求下一条
 * 消息先建树，提示词是一段：有空格就用引号包起来，或写在 `--` 之后（整段原样）；
 *
 * 规则与其它命令同一份（args.ts 的 parseArgs）：空格分隔，带空格的路径用引号包起来；
 * 位置参数只收一段，多写一段按参数错误回绝，不拼回字符串。不认识的参数不猜，只回
 * error，不动会话。
 */
const NEW_SPEC = {
    command: 'new',
    terminator: true,
    options: [
        { name: 'dir', alias: 'd', kind: 'value', missing: DIR_MISSING },
        { name: 'worktree', alias: 'w' },
        { name: 'team', alias: 't' },
        { name: 'background', alias: 'b' },
    ],
};
export function parseNewArgs(raw) {
    let parsed;
    try {
        parsed = parseArgs(raw, NEW_SPEC);
    }
    catch (error) {
        if (error instanceof ArgError) {
            return { arg: '', worktree: false, team: false, background: false, prompt: undefined, error: error.message };
        }
        throw error;
    }
    const worktree = optionValue(parsed, 'worktree') ?? false;
    const team = optionValue(parsed, 'team') ?? false;
    const background = optionValue(parsed, 'background') ?? false;
    const arg = optionValue(parsed, 'dir') ?? '';
    const failed = (error) => ({ arg: '', worktree, team, background, prompt: undefined, error });
    // 提示词只收一段：`--` 之后整段原样；没有 `--` 时只能是切出来的那一个词
    if (parsed.rest !== undefined) {
        if (parsed.words.length > 0)
            return failed(PROMPT_FORMAT);
        return {
            arg,
            worktree,
            team,
            background,
            prompt: parsed.rest === '' ? undefined : parsed.rest,
            error: undefined,
        };
    }
    if (parsed.words.length > 1)
        return failed(PROMPT_FORMAT);
    return {
        arg,
        worktree,
        team,
        background,
        prompt: parsed.words[0],
        error: undefined,
    };
}
/**
 * /new — 开始新会话
 *
 * 不带参数：在当前工作区开新会话（旧会话继续在后台跑，与 `/reset` 不同）。
 * 带 `--dir`（`-d`）在指定工作区开新会话。带 `--worktree`（`-w`）：下一个
 * 会话开在工作树里，基线是第一条消息到达时工作区的 HEAD；默认就地。提示词是
 * 一段（有空格就用引号包起来，或写在 `--` 之后）：立刻作为新会话的第一条消息
 * 发出，`--worktree` 的树也在这条上建；不给提示词就只清指针，等下一条消息再建会话。
 *
 * 参数先解析再动会话：路径写错不该把当前会话弄丢。换工作区等于换 agent 能读写
 * 的目录，所以带参数时只允许唯一绑定用户；不带参数的 `/new` 不受限制。
 *
 * 两条路径都不做二次确认：旧会话继续跑，没有可误伤的东西。
 */
export function newCommand({ manager, sendText }) {
    return {
        name: 'new',
        scope: 'all',
        description: '新建会话',
        acceptsQuote: true,
        // 用法页只在有 workspaceRegistry 时列名字写法：没有该服务就只认绝对路径，
        // 与 /sessions 组标题一致，不提示「当前部署不支持按名字」。
        get usage() {
            const named = manager.workspaceRegistryAvailable();
            return [
                '### 📖 /new 用法',
                '',
                '`/new` 在当前工作区新建会话，旧会话不受影响',
                '`/new <提示词>` 新建会话并把提示词发出去；有空格就用引号包起来',
                '`/new -- <提示词>` 提示词写在 `--` 之后，整段原样',
                named ? '`/new --dir <工作区>` 在指定工作区新建（`-d`）' : '`/new --dir <路径>` 在指定目录新建（`-d`）',
                ...(manager.worktreesAvailable() ? ['`/new --worktree` 新会话开在独立工作树（`-w`）'] : []),
                ...(manager.teamsAvailable() ? ['`/new --team` 新会话开团队模式（`-t`）'] : []),
                '`/new --background <提示词>` 后台另开一条，不切走当前会话（`-b`）',
                '',
                '`-t` · `-w` · `-b` 可合写（如 `-tb`），带值的 `-d` 放在组合末尾（`-wbd <工作区>`）',
                '`--` 之后不再解析参数：提示词里的 `-w` 会原样带过去',
                ...(named ? ['`--dir` 认工作区标题、目录名或绝对路径'] : []),
            ].join('\n');
        },
        handler: async (cmdCtx) => {
            const { arg, worktree, team, background, prompt, error } = parseNewArgs((cmdCtx.raw ?? '').trim());
            if (error !== undefined)
                return error;
            // 没有 worktrees 服务时按未知参数处理：不解释部署差异（同 /preset 缺服务）
            if (worktree && !manager.worktreesAvailable()) {
                return `⚠️ 未知参数: --worktree${usageHint('new')}`;
            }
            // 没有 agentTeams 服务时同样按未知参数处理（团队模式由宿主服务落日志）
            if (team && !manager.teamsAvailable()) {
                return `⚠️ 未知参数: --team${usageHint('new')}`;
            }
            // 带引用的命令：先确认引用取得到，再动会话（取不到就什么都不改）
            const taken = takeQuote(cmdCtx);
            if (typeof taken === 'string')
                return taken;
            const quote = taken;
            // 后台：另开一条会话把内容发出去，当前会话与它的工作区都不动
            if (background) {
                // 后台会话没有提示词也没有引用就没有要跑的东西（普通 /new 不给提示词是合法的）
                if (prompt === undefined && quote === undefined)
                    return BACKGROUND_MISSING;
                const body = quote === undefined
                    ? prompt
                    : buildPromptBody({ quote: quote.quote, text: prompt ?? '' });
                let started;
                try {
                    started = await manager.startBackgroundSession({
                        arg,
                        worktree,
                        team,
                        prompt: body,
                    });
                }
                catch (err) {
                    if (err instanceof WorktreeError)
                        return worktreeErrorText(err);
                    const message = errorMessage(err);
                    return `❌ 没能开启会话: ${message}`;
                }
                if (started.ok === false) {
                    if (started.reason === 'workspace')
                        return describeChangeFailure(started.workspace);
                    return '⚠️ 拿不到当前工作区 · 用 `/new --dir` 指定一个目录';
                }
                const workspaceLabel = started.workspace?.ok
                    ? workspaceLabelOf(started.workspace, manager.workspaceRegistryAvailable())
                    : undefined;
                const head = started.worktreeReceipt === undefined
                    ? sessionOpenedHead(arg !== '' ? workspaceLabel : undefined, true)
                    : worktreeReceipt(started.worktreeReceipt, {
                        ...(workspaceLabel === undefined ? {} : { workspace: workspaceLabel }),
                        background: true,
                    });
                const receipt = withPromptFailure(withSettingFailure(withTeamFailure(head, started.teamError), started.settingWarning), started.promptError);
                const links = backgroundNewLinks(started.sessionId);
                sendText(`${receipt}\n\n${links}`);
                return;
            }
            // 受理前台新会话：解析目标、建树预检、清指针/落点、旗标都在 manager 一次完成；
            // 预检失败与解析失败都发生在动当前会话之前。
            let begun;
            try {
                begun = await manager.beginNewSession({ arg, worktree, team });
            }
            catch (err) {
                if (err instanceof WorktreeError)
                    return worktreeErrorText(err);
                throw err;
            }
            if (!begun.ok)
                return describeChangeFailure(begun.workspace);
            const workspaceLabel = begun.workspace?.ok
                ? workspaceLabelOf(begun.workspace, manager.workspaceRegistryAvailable())
                : undefined;
            // 带提示词或引用：立刻开会话，把内容作为第一条消息发出（--worktree 的树也在这条上建）
            if (prompt !== undefined || quote !== undefined) {
                const body = buildPromptBody({
                    ...(quote === undefined ? {} : { quote: quote.quote }),
                    text: prompt ?? '',
                });
                let started;
                try {
                    started = await manager.promptNewSession(body);
                }
                catch (err) {
                    if (err instanceof WorktreeError)
                        return worktreeErrorText(err);
                    const message = errorMessage(err);
                    return `❌ 没能开启会话: ${message}`;
                }
                const head = started.worktreeReceipt === undefined
                    ? sessionOpenedHead(arg !== '' ? workspaceLabel : undefined)
                    : worktreeReceipt(started.worktreeReceipt, {
                        ...(workspaceLabel === undefined ? {} : { workspace: workspaceLabel }),
                    });
                const receipt = withPromptFailure(withSettingFailure(withTeamFailure(head, started.teamError), started.settingWarning), started.promptError);
                const links = foregroundNewLinks(started.sessionId);
                sendText(`${receipt}\n\n${links}`);
                return;
            }
            // 这里只报会话与落点：建没建树、从哪拉出由建树回执交代；没指定工作区时不说工作区
            return sessionOpenedHead(arg !== '' ? workspaceLabel : undefined);
        },
    };
}
/** 换工作区失败文案（`/new --dir <工作区>` 用，措辞与成功回执首行的工作区对应） */
function describeChangeFailure(outcome) {
    if (outcome.ok)
        return '';
    switch (outcome.reason) {
        case 'missing':
            return `⚠️ 路径不存在或不是目录: \`${outcome.path}\``;
        case 'ambiguous':
            return [
                `⚠️ 有 ${outcome.matches.length} 个工作区匹配: ${outcome.matches.join(' · ')}`,
                '用绝对路径: `/new --dir D:\\项目\\目录`',
            ].join('\n');
        case 'not-found':
            return `⚠️ 没有叫 \`${outcome.arg}\` 的工作区。\`/sessions\` 看全部会话`;
        case 'unavailable':
            return '⚠️ 只支持绝对路径: `/new --dir D:\\项目\\目录`';
        default:
            return '⚠️ 换工作区失败 · 换个路径再试';
    }
}
/**
 * /clear（别名 /reset）— 停掉当前会话，再在原工作区开新会话
 *
 * 主名用 `clear`：指令面板与 `/help` 都取第一个名字，`clear` 比 `reset`
 * 更像是「清掉当前对话」；`reset` 作为别名继续可用，行为完全一致。
 *
 * 与 `/new` 的区别：`/new` 只清掉当前指针，旧会话继续在后台跑；
 * `/clear` 会 cancel 并释放当前会话，旧会话不再回 QQ。`/clear all` 停掉所有
 * 已获取会话。其它已获取会话不受影响（不带 all 时）。不支持工作区参数，
 * 换工作区用 `/new --dir <工作区|路径>`。
 */
export function resetCommand({ manager }) {
    return {
        name: ['clear', 'reset'],
        scope: 'all',
        description: '停止并新建会话',
        menu: { label: '重置会话', order: 2, command: 'reset' },
        usage: [
            '### 📖 /clear 用法',
            '',
            '`/clear` 停止当前会话并新建',
            '`/clear all` 停止全部会话并新建',
        ].join('\n'),
        handler: async (cmdCtx) => {
            const arg = (cmdCtx.raw ?? '').trim();
            const name = cmdCtx.name ?? 'clear';
            if (arg !== '') {
                if (arg.toLowerCase() !== 'all') {
                    return `⚠️ /${name} 不支持指定工作区\n换工作区用 /new --dir <工作区|路径>。`;
                }
                return manager.confirmAction('reset-all', async () => {
                    const stopped = await manager.resetAllSessions();
                    return stopped === 0
                        ? '✅ 已开启新会话'
                        : `✅ 已停止 ${stopped} 个会话，并开启新会话`;
                });
            }
            return manager.confirmAction('reset', async () => {
                const stopped = await manager.resetCurrentSession();
                return stopped ? '✅ 已停止当前会话，并开启新会话' : '✅ 已开启新会话';
            });
        },
    };
}
/** /compact — 原地压缩会话历史 */
export function compactCommand({ manager }) {
    return {
        name: 'compact',
        scope: 'all',
        description: '压缩会话历史',
        menu: { label: '压缩会话', order: 3 },
        handler: async () => {
            // 没有活跃会话时从磁盘拉起：历史在磁盘上仍可压缩
            const record = await manager.getOrCreate();
            const run = await manager.runHostCommand(record.sessionId, 'compact');
            // 文本是宿主原文：不估占比、不做映射（真实占用要等下一轮请求才更新）
            if (run.kind === 'unsupported')
                return '⚠️ 当前 preset 没有压缩能力';
            if (run.kind === 'threw')
                return `❌ 压缩失败: ${run.message}`;
            if (run.kind === 'success')
                return run.text ? `✅ 压缩完成: ${run.text}` : '✅ 压缩完成';
            return run.text ? `❌ 压缩失败: ${run.text}` : '❌ 压缩失败';
        },
    };
}
//# sourceMappingURL=session.js.map