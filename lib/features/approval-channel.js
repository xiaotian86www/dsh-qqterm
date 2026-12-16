import { errorMessage } from "./shared/utils.js";
import { buildApprovalOptions, buildApprovalText } from "./approval-renderer.js";
function outcomeOf(response) {
    if (response.state !== 'answered')
        return 'cancelled';
    return response.answer.values[0] === 'allow' ? 'allowed-once' : 'rejected';
}
export class ApprovalChannel {
    pending = new Map();
    manager;
    ask;
    logger;
    present;
    constructor(manager, ask, logger, present) {
        this.manager = manager;
        this.ask = ask;
        this.logger = logger;
        this.present = present;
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
    install(host) {
        const self = this;
        host.onApprovalRequest((request) => {
            const record = self.manager.findBySessionId(request.sessionId);
            if (record === undefined)
                return undefined;
            return self.park(record, request);
        });
        this.logger.info('qqterm: QQ approval channel installed');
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
    park(record, request) {
        const sessionId = record.sessionId;
        // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败
        if (request.signal?.aborted)
            return Promise.resolve('cancelled');
        return new Promise((resolve) => {
            const entry = { request, resolve, handoff: request.next };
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