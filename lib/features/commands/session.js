import { ArgError, optionValue, parseArgs, usageHint } from "./args.js";
import { sessionOpenedHead, WorktreeError, worktreeErrorText, worktreeReceipt, } from "../session/index.js";
import { buildPromptBody } from "../prompt-body.js";
import { takeQuote } from "./quote.js";
import { sessionLinkRow } from "../session-source.js";
import { errorMessage } from "../../errors.js";
const DIR_MISSING = `⚠️ --dir 后要跟工作区${usageHint('new')}`;
const BACKGROUND_MISSING = `⚠️ --background 需要提示词${usageHint('new')}`;
const PROMPT_FORMAT = `⚠️ 提示词只能一段：有空格就用引号包起来，或写到 \`--\` 之后${usageHint('new')}`;
/** 有 registry 用标题；title 只是路径末段、只在 registry 里唯一，否则贴完整路径。 */
function workspaceLabelOf(info, registry) {
    if (info === undefined)
        return undefined;
    return registry && info.title !== '' ? info.title : `\`${info.path}\``;
}
/** 团队模式没开成：会话照常保留，另起一行只说事实，不回滚也不说成成功。 */
function withTeamFailure(head, teamError) {
    return teamError === undefined ? head : `${head}\n⚠️ 团队模式没开: ${teamError}`;
}
/** 会话已开好、提示词没发出去：成功回执照给并另说事实；说成没开启会让用户再开一个。 */
function withPromptFailure(head, promptError) {
    return promptError === undefined ? head : `${head}\n⚠️ 提示词没能发出: ${promptError}`;
}
/** 待定设置没落成：会话照常回执，另起一行与入站消息同一句「设置没生效」。 */
function withSettingFailure(head, settingWarning) {
    return settingWarning === undefined ? head : `${head}\n⚠️ 设置没生效: ${settingWarning}`;
}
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
export function newCommand({ manager }) {
    return {
        name: 'new',
        group: '会话',
        description: '新建会话',
        acceptsQuote: true,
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
            if (worktree && !manager.worktreesAvailable()) {
                return `⚠️ 未知参数: --worktree${usageHint('new')}`;
            }
            if (team && !manager.teamsAvailable()) {
                return `⚠️ 未知参数: --team${usageHint('new')}`;
            }
            // 先取引用再动会话：取不到就什么都不改
            const taken = takeQuote(cmdCtx);
            if (typeof taken === 'string')
                return taken;
            const quote = taken;
            if (background) {
                // 普通 /new 可以不带提示词；后台会话没内容就没东西可跑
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
                const links = sessionLinkRow(started.sessionId, {
                    inspectable: true,
                });
                return `${receipt}\n\n${links}`;
            }
            // 目标解析与建树预检都在动当前会话之前完成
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
                const links = sessionLinkRow(started.sessionId, {
                    inspectable: true,
                    resumable: false,
                });
                return `${receipt}\n\n${links}`;
            }
            return sessionOpenedHead(arg !== '' ? workspaceLabel : undefined);
        },
    };
}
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
export function resetCommand({ manager }) {
    return {
        name: ['clear', 'reset'],
        group: '会话',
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
export function compactCommand({ manager }) {
    return {
        name: 'compact',
        group: '会话',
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