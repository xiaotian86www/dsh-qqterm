import { errorMessage } from "./shared/utils.js";
import { buildApprovalOptions, buildApprovalText } from "./approval-renderer.js";
function outcomeOf(response) {
    if (response.state !== 'answered')
        return 'cancelled';
    return response.answer.values[0] === 'allow' ? 'allowed-once' : 'rejected';
}
export class ApprovalChannel {
    pending = new Map();
    ask;
    logger;
    present;
    constructor(ask, logger, present) {
        this.ask = ask;
        this.logger = logger;
        this.present = present;
    }
    /** 已获取会话的审批请求入口。 */
    handleRequest(request, next) {
        const sessionId = request.sessionId;
        if (sessionId === undefined)
            return next();
        return this.park(sessionId, request, next);
    }
    /** 会话回收时清理其 pending 审批，避免 Promise 悬挂 */
    cancelPending(sessionId) {
        const entry = this.pending.get(sessionId);
        if (!entry)
            return;
        this.pending.delete(sessionId);
        this.removeAbort(entry);
        entry.handle?.abandon();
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
        entry.handle?.abandon();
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
    hasPending(sessionId) {
        return this.pending.has(sessionId);
    }
    replayPending(sessionId) {
        this.pending.get(sessionId)?.handle?.replay();
    }
    /** 走 QQ 通道：先登记待批，再投递卡片；投递失败留在队列里，等重连重发 */
    park(sessionId, request, delegate) {
        // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败
        if (request.signal?.aborted)
            return Promise.resolve('cancelled');
        // 同会话旧挂起项作废，避免覆盖后旧 Promise 永远不结算
        this.cancelPending(sessionId);
        return new Promise((resolve) => {
            const entry = { request, resolve, handoff: delegate };
            if (request.signal) {
                const onAbort = () => {
                    if (this.pending.get(sessionId) !== entry)
                        return;
                    this.pending.delete(sessionId);
                    entry.handle?.abandon();
                    resolve('cancelled');
                };
                entry.onAbort = onAbort;
                request.signal.addEventListener('abort', onAbort, { once: true });
            }
            this.pending.set(sessionId, entry);
            const handle = this.ask.ask({
                sessionId,
                markdown: this.present(sessionId, buildApprovalText(request, request.command), false),
                options: buildApprovalOptions(),
                multiSelect: false,
                allowCustom: false,
            });
            entry.handle = handle;
            void handle.response.then((response) => {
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