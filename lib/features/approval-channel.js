import { errorMessage } from "../errors.js";
import { buildApprovalOptions, buildApprovalText } from "./approval-renderer.js";
import { attachAbort, detachAbort, PendingRegistry } from "./pending-registry.js";
function outcomeOf(response) {
    if (response.state !== 'answered')
        return 'cancelled';
    return response.answer.values[0] === 'allow' ? 'allowed-once' : 'rejected';
}
export class ApprovalChannel {
    pending = new PendingRegistry();
    ask;
    logger;
    present;
    constructor(ask, logger, present) {
        this.ask = ask;
        this.logger = logger;
        this.present = present;
    }
    handleRequest(request, next) {
        const sessionId = request.sessionId;
        if (sessionId === undefined)
            return next();
        return this.park(sessionId, request, next);
    }
    /** 避免旧 Promise 悬挂 */
    cancelPending(sessionId) {
        const entry = this.pending.remove(sessionId);
        if (!entry)
            return;
        entry.resolve('cancelled');
    }
    /**
     * 渠道释放时把待批审批交回宿主：先摘除本地挂起项再走 nextFn，调用方不应等待
     * （Web 端可能很久才决策）；无 answerer 或交还失败按 cancelled 结束。
     */
    async handoffPending(sessionId) {
        const entry = this.pending.remove(sessionId);
        if (entry === undefined)
            return;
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
    hasPending(sessionId) {
        return this.pending.has(sessionId);
    }
    /** 关闭会话功能时把所有待批审批交回宿主。 */
    handoffAllPending() {
        for (const sessionId of [...this.pending.keys()])
            void this.handoffPending(sessionId);
    }
    /**
     * 回放当前审批（\/pull）：只重发同一请求的卡片，挂起项与请求 id 不变；
     * 旧、新卡上的按钮都仍可点；审批必须有按钮才能作答，不给纯文本兜底。
     */
    replayPending(sessionId) {
        return this.pending.replay(sessionId);
    }
    park(sessionId, request, delegate) {
        // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败
        if (request.signal?.aborted)
            return Promise.resolve('cancelled');
        // 同会话旧挂起项作废，避免覆盖后旧 Promise 永远不结算
        this.cancelPending(sessionId);
        return new Promise((resolve) => {
            const entry = { request, resolve, handoff: delegate };
            attachAbort(entry, request.signal, () => {
                if (this.pending.get(sessionId) !== entry)
                    return;
                this.pending.remove(sessionId);
                resolve('cancelled');
            });
            this.pending.set(sessionId, entry);
            void this.deliver(sessionId, request, entry);
        });
    }
    async deliver(sessionId, request, entry) {
        let ready;
        entry.ready = new Promise((resolve) => { ready = resolve; });
        try {
            const markdown = await this.present(sessionId, buildApprovalText(request, request.command), false);
            if (this.pending.get(sessionId) !== entry)
                return;
            const handle = this.ask.ask({
                sessionId,
                markdown,
                options: buildApprovalOptions(),
                multiSelect: false,
                allowCustom: false,
            });
            entry.handle = handle;
            ready();
            const response = await handle.response;
            if (this.pending.get(sessionId) !== entry)
                return;
            this.pending.delete(sessionId);
            detachAbort(entry);
            const outcome = outcomeOf(response);
            this.logger.info(`qqterm: approval decided via QQ sessionId=${sessionId} outcome=${outcome}`);
            entry.resolve(outcome);
        }
        catch (err) {
            if (this.pending.get(sessionId) !== entry)
                return;
            this.pending.delete(sessionId);
            detachAbort(entry);
            this.logger.error(`qqterm: approval could not be delivered sessionId=${sessionId}: ${errorMessage(err)}`);
            entry.resolve('unavailable');
        }
        finally {
            ready();
        }
    }
}
//# sourceMappingURL=approval-channel.js.map