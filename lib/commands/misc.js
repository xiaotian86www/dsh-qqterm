import { getScopePeer, replyTargetOf } from "../shared/index.js";
import { shortSessionId } from "../shared/utils.js";
import { sessionTitleOf, sourceTitle, steeredPromptReceipt, unqueuedPromptReceipt, } from "../transport/session-source.js";
import { sendMarkdownChunked } from "../shared/send-helper.js";
import { ArgError, parseArgs, parseRest } from "./args.js";
import { openNamedSession, resolveNamedSession } from "./sessions.js";
import { unavailableCommandReply } from "./availability.js";
/**
 * 停止成功的回执（无目标或 all 用）：生成与后台任务各算一项，都没有时回警示。
 *
 * 命令的字符串回复按纯文本发出、不渲染 markdown，所以这里不包反引号。
 */
function stopActivityReceipt(outcome) {
    if (outcome.cancelled) {
        return outcome.jobs > 0
            ? `⛔ 已中止生成，并停止 ${outcome.jobs} 个后台任务`
            : '⛔ 已中止';
    }
    return outcome.jobs > 0
        ? `⛔ 已停止 ${outcome.jobs} 个后台任务`
        : '⚠️ 当前没有进行中的生成或后台任务';
}
/**
 * 指定会话的停止回执：`⛔ 已中止「标题」，并停止 N 个后台任务 · #短id`。
 *
 * 取不到标题时只给 id；标题经 `sourceTitle` 压成一行并截断，避免撑破反馈行数。
 */
function stoppedTargetReceipt(record, outcome) {
    const id = `#${shortSessionId(record.sessionId)}`;
    if (outcome.cancelled) {
        const title = sessionTitleOf(record);
        const head = title === undefined ? '⛔ 已中止' : `⛔ 已中止「${sourceTitle(title)}」`;
        return outcome.jobs > 0
            ? `${head}，并停止 ${outcome.jobs} 个后台任务 · ${id}`
            : `${head} · ${id}`;
    }
    return outcome.jobs > 0
        ? `⛔ 已停止 ${outcome.jobs} 个后台任务 · ${id}`
        : `⚠️ 没有进行中的生成或后台任务 · ${id}`;
}
/** /stop — 中止当前生成并停止后台任务；`/stop <id>` 指定会话；`/stop all` 全体 */
export function stopCommand({ manager, logger }) {
    return {
        name: 'stop',
        scope: 'all',
        description: '中止生成与后台任务',
        usage: [
            '### 📖 /stop 用法',
            '',
            '`/stop` 中止当前生成，并停止它名下的后台任务',
            '`/stop <id>` 中止指定会话，并停止它名下的后台任务',
            '`/stop all` 中止全部已获取会话，并停止全部后台任务',
            '',
            '排队中的消息一并丢弃；只想插队用 /steer',
            '目标用 8 位短 id（行首 `#` 后那串）',
        ].join('\n'),
        handler: async (cmdCtx) => {
            const { scope, peerId } = getScopePeer(cmdCtx);
            const arg = parseRest(cmdCtx.command?.raw ?? '');
            if (arg === '') {
                const record = manager.getSessionRecord(scope, peerId);
                // 没有会话就没有可停的生成或任务；空闲会话仍可能有后台任务，不能只看 running
                if (record === undefined)
                    return '⚠️ 当前没有进行中的生成或后台任务';
                // cancel 会让当前轮以 turn/end (kind=interrupted) 收尾，
                // 出站侧据此收尾本轮并投递已生成内容；任务停止由宿主的 jobs 注册表处理。
                return stopActivityReceipt(manager.stopSessionActivity(record.sessionId));
            }
            if (arg.toLowerCase() === 'all') {
                const outcome = manager.stopAllActivity();
                if (outcome.cancelled.length === 0 && outcome.jobs === 0) {
                    return '⚠️ 当前没有进行中的生成或后台任务';
                }
                if (outcome.cancelled.length > 0 && outcome.jobs > 0) {
                    return `⛔ 已中止 ${outcome.cancelled.length} 个会话，停止 ${outcome.jobs} 个后台任务`;
                }
                return outcome.cancelled.length > 0
                    ? `⛔ 已中止 ${outcome.cancelled.length} 个会话`
                    : `⛔ 已停止 ${outcome.jobs} 个后台任务`;
            }
            // 目标按 /sessions 的同一份清单找，不限于当前指针；只在列表里、QQ 还没获取的
            // 会话先接回来再停（不切指针），不把「没获取」当成「没有」
            const target = await resolveNamedSession(manager, scope, peerId, arg, logger);
            if (!target.ok)
                return `⚠️ ${target.text}`;
            const opened = await openNamedSession(manager, scope, peerId, cmdCtx.message.senderId ?? peerId, replyTargetOf(cmdCtx, peerId), target.entry, '停止', logger);
            if (!opened.ok)
                return opened.text;
            const { record } = opened;
            return stoppedTargetReceipt(record, manager.stopSessionActivity(record.sessionId));
        },
    };
}
/**
 * /steer 与 /unqueue 共用的目标解析。
 *
 * 0 段取当前会话；1-2 段先按 /sessions 的同一份规则找会话（没获取过的先接回来），
 * 第二段原样当消息 id。两段以上在调用方先回绝。
 */
async function resolveQueuedTarget(manager, cmdCtx, scope, peerId, words, verb, logger) {
    if (words.length === 0) {
        const record = manager.getSessionRecord(scope, peerId);
        if (record !== undefined)
            return { ok: true, record };
        // 没有记录就是新会话：不回「没打开」，只回答没有排队消息
        return { ok: false, text: '⚠️ 新会话没有排队消息' };
    }
    // 目标按 /sessions 的同一份清单找；没获取过的先接回来再读队列（不切指针）
    const target = await resolveNamedSession(manager, scope, peerId, words[0], logger);
    if (!target.ok)
        return { ok: false, text: `⚠️ ${target.text}` };
    const opened = await openNamedSession(manager, scope, peerId, cmdCtx.message.senderId ?? peerId, replyTargetOf(cmdCtx, peerId), target.entry, verb, logger);
    if (!opened.ok)
        return { ok: false, text: opened.text };
    const exactId = words[1];
    return {
        ok: true,
        record: opened.record,
        ...(exactId === undefined ? {} : { exactId }),
    };
}
/**
 * /steer — 把一条仍在排队的 prompt 改成插话（下一步消费）
 *
 * 只改落点，不中止当前生成、不写当前指针。消息 id 由排队回执带过来，
 * 手输时省略则取该会话最近一条排队消息。
 */
export function steerCommand({ manager, logger }) {
    return {
        name: 'steer',
        scope: 'all',
        // sessionController 可能晚于插件挂载；每次现查，不在构造期固化缺失
        available: () => manager.canMutateQueue(),
        description: '插话排队消息',
        usage: [
            '### 📖 /steer 用法',
            '',
            '`/steer` 插话当前会话最近一条排队消息',
            '`/steer <id>` 插话指定会话最近一条排队消息',
            '`/steer <id> <消息id>` 插话指定的那条消息',
            '',
            '只把这条消息改成插话，不中止当前生成；目标用 8 位短 id',
        ].join('\n'),
        handler: async (cmdCtx) => {
            // SDK 的命令表是注册期快照：能力翻转到不可用时由 handler 自己按未知指令回绝
            if (!manager.canMutateQueue())
                return unavailableCommandReply(cmdCtx, 'steer');
            const { scope, peerId } = getScopePeer(cmdCtx);
            let parsed;
            try {
                parsed = parseArgs(cmdCtx.command?.raw ?? '', { command: 'steer' });
            }
            catch (error) {
                if (error instanceof ArgError)
                    return error.message;
                throw error;
            }
            const words = parsed.words;
            if (words.length > 2)
                return '⚠️ 参数过多 · 用法: /help steer';
            const target = await resolveQueuedTarget(manager, cmdCtx, scope, peerId, words, '插话', logger);
            if (!target.ok)
                return target.text;
            const { record, exactId } = target;
            let itemId;
            const { agent } = record;
            const short = `#${shortSessionId(record.sessionId)}`;
            const queued = agent.inbox.nextTurn;
            const stepping = agent.inbox.nextStep;
            if (exactId !== undefined) {
                // 已经插过的不重复提交：队列项已被移到 next-step
                if (stepping.some((item) => item.id === exactId))
                    return `✅ 已经插话 · ${short}`;
                if (!queued.some((item) => item.id === exactId)) {
                    return '⚠️ 这条消息已不在队列';
                }
                if (agent.status !== 'running') {
                    return '⚠️ 本轮已结束 · 排队消息会继续发送';
                }
                itemId = exactId;
            }
            else {
                if (queued.length === 0)
                    return `⚠️ 没有排队消息 · ${short}`;
                if (agent.status !== 'running') {
                    return '⚠️ 本轮已结束 · 排队消息会继续发送';
                }
                itemId = queued[queued.length - 1].id;
            }
            const outcome = await manager.steerQueued(record.sessionId, itemId);
            if (outcome.ok) {
                const text = steeredPromptReceipt(record.sessionId, sessionTitleOf(record), manager.isCurrentSession(record.sessionId));
                // 命令的字符串回复按纯文本发出；非当前会话的署名行带反引号，走 markdown
                if (manager.isCurrentSession(record.sessionId))
                    return text;
                await sendMarkdownChunked(text);
                return { kind: 'noop' };
            }
            if (outcome.reason === 'not-found')
                return '⚠️ 这条消息已不在队列';
            if (outcome.reason === 'steer-unavailable') {
                return '⚠️ 本轮已结束 · 排队消息会继续发送';
            }
            return '❌ 插话失败';
        },
    };
}
/**
 * /unqueue — 取消一条仍在排队的 prompt
 *
 * 只删这一条，不中止当前生成、不写当前指针。消息 id 由排队回执带过来；
 * 手输时省略则取消该会话最近一条排队消息。
 */
export function unqueueCommand({ manager, logger }) {
    return {
        name: 'unqueue',
        scope: 'all',
        // sessionController 可能晚于插件挂载；每次现查，不在构造期固化缺失
        available: () => manager.canMutateQueue(),
        description: '取消排队消息',
        usage: [
            '### 📖 /unqueue 用法',
            '',
            '`/unqueue` 取消当前会话最近一条排队消息',
            '`/unqueue <id>` 取消指定会话最近一条排队消息',
            '`/unqueue <id> <消息id>` 取消指定的那条消息',
            '',
            '只删这一条，不中止当前生成；目标用 8 位短 id',
        ].join('\n'),
        handler: async (cmdCtx) => {
            // SDK 的命令表是注册期快照：能力翻转到不可用时由 handler 自己按未知指令回绝
            if (!manager.canMutateQueue())
                return unavailableCommandReply(cmdCtx, 'unqueue');
            const { scope, peerId } = getScopePeer(cmdCtx);
            let parsed;
            try {
                parsed = parseArgs(cmdCtx.command?.raw ?? '', { command: 'unqueue' });
            }
            catch (error) {
                if (error instanceof ArgError)
                    return error.message;
                throw error;
            }
            const words = parsed.words;
            if (words.length > 2)
                return '⚠️ 参数过多 · 用法: /help unqueue';
            const target = await resolveQueuedTarget(manager, cmdCtx, scope, peerId, words, '取消', logger);
            if (!target.ok)
                return target.text;
            const { record, exactId } = target;
            const { agent } = record;
            const short = `#${shortSessionId(record.sessionId)}`;
            const queued = agent.inbox.nextTurn;
            const stepping = agent.inbox.nextStep;
            let itemId;
            if (exactId !== undefined) {
                // 已经插话的队列项已移到 next-step，撤不回来
                if (stepping.some((item) => item.id === exactId)) {
                    return '⚠️ 这条消息已插话 · 不能取消';
                }
                if (!queued.some((item) => item.id === exactId)) {
                    return '⚠️ 这条消息已不在队列';
                }
                itemId = exactId;
            }
            else {
                if (queued.length === 0)
                    return `⚠️ 没有排队消息 · ${short}`;
                itemId = queued[queued.length - 1].id;
            }
            const outcome = await manager.removeQueued(record.sessionId, itemId);
            if (outcome.ok) {
                const text = unqueuedPromptReceipt(record.sessionId, sessionTitleOf(record), manager.isCurrentSession(record.sessionId));
                // 命令的字符串回复按纯文本发出；非当前会话的署名行带反引号，走 markdown
                if (manager.isCurrentSession(record.sessionId))
                    return text;
                await sendMarkdownChunked(text);
                return { kind: 'noop' };
            }
            if (outcome.reason === 'not-found')
                return '⚠️ 这条消息已不在队列';
            return '❌ 取消失败';
        },
    };
}
//# sourceMappingURL=misc.js.map