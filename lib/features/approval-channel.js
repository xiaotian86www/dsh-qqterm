import { errorMessage } from "../shared/utils.js";
import { buildApprovalKeyboard, buildApprovalText } from "./approval-renderer.js";
import { originOf } from "../transport/send.js";
const COMMAND_CLIP = 500;
/**
 * 从 session log 按 callId 找回被 gate 的命令（审批请求本身不重复携带 arguments）。
 * 对齐 TUI/web 的 `commandOf` 语义。
 */
function commandOf(req) {
    if (req.callId === undefined)
        return undefined;
    // 审批请求可能来自没有 live session 的上下文（例如跨进程/投影后的 Agent），
    // 此时只是拿不到命令原文，不能因此让整个审批失败。
    const events = req.agent.session?.snapshotEvents?.();
    if (!Array.isArray(events))
        return undefined;
    for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i];
        if (!event || event.type !== 'tool/call')
            continue;
        const data = event.data;
        if (String(data?.callId) !== String(req.callId))
            continue;
        const raw = data?.arguments;
        if (typeof raw !== 'string')
            return undefined;
        try {
            const parsed = JSON.parse(raw);
            if (parsed !== null && typeof parsed === 'object' && 'command' in parsed) {
                const command = parsed.command;
                if (typeof command === 'string')
                    return command;
            }
        }
        catch {
            // 非 JSON，回退到原始字符串
        }
        return raw.length <= COMMAND_CLIP ? raw : `${raw.slice(0, COMMAND_CLIP)}…`;
    }
    return undefined;
}
function outcomeOf(response) {
    if (response.state !== 'answered')
        return 'cancelled';
    return response.answer.kind === 'approval' && response.answer.decision === 'allow'
        ? 'allowed-once'
        : 'rejected';
}
export class ApprovalChannel {
    pending = new Map();
    manager;
    ask;
    logger;
    constructor(manager, ask, logger) {
        this.manager = manager;
        this.ask = ask;
        this.logger = logger;
    }
    /**
     * 注册 approval/request waterfall answerer。
     *
     * 不再探测 approval 服务是否已挂载：它是 optional peer，挂载时机可能晚于
     * 本插件的 apply，一次性探测失败会让通道永久失效。监听事件本身不依赖服务
     * 存在——服务就绪后请求自然经过同一条瀑布，未挂载时不会有请求到达。
     *
     * `global` 是必需的：approval/request 按 agent 作用域派发，根作用域注册的
     * 监听器不带 global 会被作用域过滤掉。
     */
    install(ctx) {
        const self = this;
        ctx.on('approval/request', (req, next) => {
            const request = req;
            const nextFn = next;
            const record = self.manager.findBySessionId(request.agent.id);
            if (record)
                return self.park(record, request, nextFn);
            return nextFn();
        }, { global: true, prepend: true });
        this.logger.info('qqterm: QQ approval channel installed');
    }
    /** 会话回收时清理其 pending 审批，避免 Promise 悬挂 */
    cancelPending(sessionId) {
        const entry = this.pending.get(sessionId);
        if (!entry)
            return;
        this.pending.delete(sessionId);
        this.removeAbort(entry);
        this.ask.cancel(originOf(sessionId));
        entry.resolve('cancelled');
    }
    /**
     * 渠道释放时把待批审批交回宿主：删掉本地状态，再走 nextFn。
     *
     * 不 await 调用方（Web 端可能很久才决策）；no answerer 时按「未决策」结束。
     */
    async handoffPending(sessionId) {
        const entry = this.pending.get(sessionId);
        if (entry === undefined)
            return;
        this.pending.delete(sessionId);
        this.removeAbort(entry);
        this.ask.cancel(originOf(sessionId));
        if (entry.handoff === undefined) {
            entry.resolve('cancelled');
            return;
        }
        try {
            entry.resolve(await entry.handoff());
        }
        catch (err) {
            this.logger.error(`qqterm: no answerer accepted the approval after release: ${errorMessage(err)}`);
            entry.resolve('cancelled');
        }
    }
    /**
     * 回放当前这条审批（\/pull）：只再发一次卡片，挂起项与请求 id 都不变。
     *
     * 旧消息上的按钮与新卡上的按钮都还能点；不给纯文本兜底，理由与首次发出时
     * 相同（没按钮的审批卡无法作答）。
     */
    async replayPending(sessionId) {
        if (!this.pending.has(sessionId))
            return 'absent';
        return this.ask.replay(originOf(sessionId), 'approval');
    }
    /** 走 QQ 通道：先登记待批，再投递卡片；投递失败留在队列里，等重连重发 */
    park(record, request, delegate) {
        const sessionId = record.sessionId;
        // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败
        if (request.signal?.aborted)
            return Promise.resolve('cancelled');
        return new Promise((resolve) => {
            const entry = { request, resolve, handoff: delegate };
            if (request.signal) {
                const onAbort = () => {
                    if (this.pending.get(sessionId) !== entry)
                        return;
                    this.pending.delete(sessionId);
                    this.ask.cancel(originOf(sessionId));
                    resolve('cancelled');
                };
                entry.onAbort = onAbort;
                request.signal.addEventListener('abort', onAbort, { once: true });
            }
            this.pending.set(sessionId, entry);
            const origin = originOf(sessionId);
            void this.ask.ask({
                kind: 'approval',
                origin,
                content: {
                    kind: 'card',
                    markdown: buildApprovalText(request, commandOf(request)),
                    keyboard: buildApprovalKeyboard(),
                },
                timeoutMs: 0,
                onDispatch: (result) => {
                    if (result.accepted) {
                        this.logger.info(`qqterm: approval sent to QQ, waiting for decision sessionId=${sessionId}`);
                    }
                    else {
                        this.logger.warn(`qqterm: approval send failed sessionId=${sessionId}: undelivered (${result.reason})`);
                    }
                },
            }).then((response) => {
                if (this.pending.get(sessionId) !== entry)
                    return;
                this.pending.delete(sessionId);
                this.removeAbort(entry);
                const outcome = outcomeOf(response);
                this.logger.info(`qqterm: approval decided via QQ sessionId=${sessionId} outcome=${outcome}`);
                entry.resolve(outcome);
            });
        });
    }
    removeAbort(entry) {
        if (entry.onAbort && entry.request.signal) {
            entry.request.signal.removeEventListener('abort', entry.onAbort);
        }
    }
}
//# sourceMappingURL=approval-channel.js.map