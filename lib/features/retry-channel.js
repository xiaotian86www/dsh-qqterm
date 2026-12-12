import { createQQUserMessage } from "../session/user-message.js";
import { errorMessage } from "../shared/utils.js";
import { originOf } from "../transport/send.js";
import { buildRetryKeyboard, formatRetryOffer } from "./retry-renderer.js";
export class RetryChannel {
    /** 待确认的重发：sessionId → 状态（同一会话只留最新一张卡） */
    pending = new Map();
    /** 卡片 / 文本 + 非当前会话署名：署名规则只在发送端口里实现一次 */
    sender;
    ask;
    config;
    logger;
    constructor(ask, sender, config, logger) {
        this.ask = ask;
        this.sender = sender;
        this.config = config;
        this.logger = logger;
    }
    /** 是否启用（关闭时调用方直接发普通失败文案） */
    get enabled() {
        return this.config.retryOffer?.enabled !== false;
    }
    /**
     * 询问是否重发上一条消息。
     *
     * @returns true = 卡片已交给发送链（含排队）；false = 没有可重发原文 / 未启用 /
     *          平台判死，调用方应改发普通失败文案。
     */
    async offer(record, failure, retries) {
        if (!this.enabled)
            return false;
        const prompt = record.lastPrompt;
        if (prompt === undefined || prompt.trim() === '')
            return false;
        const sessionId = record.sessionId;
        // 上一张卡还挂着：直接作废，避免两张卡都能点
        this.cancelPending(sessionId);
        const entry = { record };
        let settle;
        const dispatched = new Promise((resolve) => {
            settle = resolve;
        });
        void this.ask.ask({
            kind: 'retry',
            origin: originOf(sessionId),
            content: {
                kind: 'card',
                markdown: formatRetryOffer(failure, retries),
                keyboard: buildRetryKeyboard(),
            },
            timeoutMs: 0,
            onDispatch: (result) => {
                if (result.accepted) {
                    this.pending.set(sessionId, entry);
                    settle(true);
                    return;
                }
                this.logger.warn(`qqterm: retry notice send failed sessionId=${sessionId}: undelivered (${result.reason})`);
                settle(false);
            },
        }).then((response) => {
            // 被新卡作废 / 会话回收 / 卸载：终态已由那条路径处理
            if (this.pending.get(sessionId) !== entry)
                return;
            this.pending.delete(sessionId);
            if (response.state !== 'answered' || response.answer.kind !== 'retry')
                return;
            if (response.answer.decision === 'discard') {
                void this.send(sessionId, '✅ 已放弃重发');
                return;
            }
            this.resend(entry.record, sessionId);
        });
        return dispatched;
    }
    /** 会话回收 / 卸载时清掉待确认状态，避免闭包泄漏 */
    cancelPending(sessionId) {
        if (!this.pending.has(sessionId))
            return;
        this.pending.delete(sessionId);
        this.ask.cancel(originOf(sessionId));
    }
    /** 卸载：清掉全部待确认状态 */
    uninstall() {
        this.pending.clear();
        this.ask.cancelKind('retry');
    }
    /** 重发原文：唯一的「开新一轮」入口 */
    resend(record, sessionId) {
        const prompt = record.lastPrompt;
        if (prompt === undefined || prompt.trim() === '') {
            void this.send(sessionId, '⚠️ 找不到上一条消息');
            return;
        }
        try {
            record.agent.followup(createQQUserMessage(prompt));
        }
        catch (err) {
            const message = errorMessage(err);
            this.logger.error(`qqterm: retry followup failed sessionId=${sessionId}: ${message}`);
            void this.send(sessionId, `⚠️ 重发失败: ${message}`);
            return;
        }
        this.logger.info(`qqterm: prompt resent via retry button sessionId=${sessionId}`);
        void this.send(sessionId, '✅ 已重发上一条消息');
    }
    send(sessionId, body) {
        return this.sender
            .send(originOf(sessionId), { kind: 'text', markdown: body })
            .then(() => { })
            .catch((err) => {
            this.logger.error(`qqterm: retry reply send failed: ${errorMessage(err)}`);
        });
    }
}
//# sourceMappingURL=retry-channel.js.map