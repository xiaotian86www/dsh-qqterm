import { shortSessionId } from "../session/session-id.js";
import { receiptSessionLinks, sourceTitle, steeredPromptReceipt, unqueuedPromptReceipt, } from "../session-source.js";
import { ArgError, parseArgs, parseRest, usageHint } from "./args.js";
import { openTargetSession } from "./sessions.js";
import { unavailableCommandReply } from "./availability.js";
function stopActivityReceipt(sessionId, outcome, referenceable) {
    if (outcome.cancelled) {
        const head = outcome.jobs > 0
            ? `⛔ 已中止生成，并停止 ${outcome.jobs} 个后台任务`
            : '⛔ 已中止';
        return `${head}\n\n${receiptSessionLinks(sessionId, referenceable)}`;
    }
    if (outcome.jobs === 0)
        return '⚠️ 当前没有进行中的生成或后台任务';
    return `⛔ 已停止 ${outcome.jobs} 个后台任务\n\n${receiptSessionLinks(sessionId, referenceable)}`;
}
async function stoppedTargetReceipt(manager, record, outcome, referenceable) {
    const id = `#${shortSessionId(record.sessionId)}`;
    if (outcome.cancelled) {
        const title = await manager.sessionTitle(record.sessionId);
        const head = title === undefined ? '⛔ 已中止' : `⛔ 已中止「${sourceTitle(title)}」`;
        const line = outcome.jobs > 0
            ? `${head}，并停止 ${outcome.jobs} 个后台任务 · ${id}`
            : `${head} · ${id}`;
        return `${line}\n\n${receiptSessionLinks(record.sessionId, referenceable)}`;
    }
    if (outcome.jobs === 0)
        return `⚠️ 没有进行中的生成或后台任务 · ${id}`;
    return `⛔ 已停止 ${outcome.jobs} 个后台任务 · ${id}\n\n${receiptSessionLinks(record.sessionId, referenceable)}`;
}
export function stopCommand({ manager }) {
    return {
        name: 'stop',
        group: '生成控制',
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
            const arg = parseRest(cmdCtx.raw ?? '');
            if (arg === '') {
                const record = manager.getSessionRecord();
                // 没有会话就没有可停的生成或任务；空闲会话仍可能有后台任务，不能只看 running
                if (record === undefined)
                    return '⚠️ 当前没有进行中的生成或后台任务';
                // cancel 由宿主以 turn/end 收尾当前轮，出站侧据此结束本轮；任务停止由宿主的 jobs 注册表处理。
                return stopActivityReceipt(record.sessionId, manager.stopSessionActivity(record.sessionId), manager.sessionReferencesAvailable());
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
            // 目标是 /sessions 里任一会话，不限于当前指针；不把「没获取」当成「没有」
            const opened = await openTargetSession(manager, arg, '停止');
            if (!opened.ok)
                return opened.text;
            const { record } = opened;
            return await stoppedTargetReceipt(manager, record, manager.stopSessionActivity(record.sessionId), manager.sessionReferencesAvailable());
        },
    };
}
async function resolveQueuedTarget(manager, words, verb) {
    if (words.length === 0) {
        const record = manager.getSessionRecord();
        if (record !== undefined)
            return { ok: true, record };
        // 没有记录就是新会话：不回「没打开」，只回答没有排队消息
        return { ok: false, text: '⚠️ 新会话没有排队消息' };
    }
    // 同 /stop：目标不限于已获取会话，没获取的读队列前先接回来
    const opened = await openTargetSession(manager, words[0], verb);
    if (!opened.ok)
        return { ok: false, text: opened.text };
    const exactId = words[1];
    return {
        ok: true,
        record: opened.record,
        ...(exactId === undefined ? {} : { exactId }),
    };
}
export function steerCommand({ manager }) {
    return {
        name: 'steer',
        group: '生成控制',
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
            if (!manager.canMutateQueue())
                return unavailableCommandReply(cmdCtx, 'steer');
            let parsed;
            try {
                parsed = parseArgs(cmdCtx.raw ?? '', { command: 'steer' });
            }
            catch (error) {
                if (error instanceof ArgError)
                    return error.message;
                throw error;
            }
            const words = parsed.words;
            if (words.length > 2)
                return `⚠️ 参数过多${usageHint('steer')}`;
            const target = await resolveQueuedTarget(manager, words, '插话');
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
                return steeredPromptReceipt(record.sessionId, await manager.sessionTitle(record.sessionId), manager.sessionReferencesAvailable());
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
export function unqueueCommand({ manager }) {
    return {
        name: 'unqueue',
        group: '生成控制',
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
            if (!manager.canMutateQueue())
                return unavailableCommandReply(cmdCtx, 'unqueue');
            let parsed;
            try {
                parsed = parseArgs(cmdCtx.raw ?? '', { command: 'unqueue' });
            }
            catch (error) {
                if (error instanceof ArgError)
                    return error.message;
                throw error;
            }
            const words = parsed.words;
            if (words.length > 2)
                return `⚠️ 参数过多${usageHint('unqueue')}`;
            const target = await resolveQueuedTarget(manager, words, '取消');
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
                return unqueuedPromptReceipt(record.sessionId, await manager.sessionTitle(record.sessionId), manager.sessionReferencesAvailable());
            }
            if (outcome.reason === 'not-found')
                return '⚠️ 这条消息已不在队列';
            return '❌ 取消失败';
        },
    };
}
//# sourceMappingURL=misc.js.map