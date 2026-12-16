import { errorMessage } from "./shared/utils.js";
import { buildRetryOptions, formatRetryOffer, formatTurnFailure } from "./retry-renderer.js";
export class RetryChannel {
    /** 待确认的重发：sessionId → 状态（同一会话只留最新一张卡） */
    pending = new Map();
    /** 卡片 / 文本 + 非当前会话署名：署名规则只在发送端口里实现一次 */
    sender;
    ask;
    config;
    logger;
    /** 重发原文交给会话层的入口；功能层不构造宿主消息 */
    resendPrompt;
    present;
    constructor(ask, sender, config, logger, resendPrompt, present) {
        this.ask = ask;
        this.sender = sender;
        this.config = config;
        this.logger = logger;
        this.resendPrompt = resendPrompt;
        this.present = present;
    }
    /** 是否启用（关闭时调用方直接发普通失败文案） */
    get enabled() {
        return this.config.retryOffer?.enabled !== false;
    }
    /**
     * 询问是否重发上一条消息。
     *
     * @returns true = 由本通道接手（卡片没送到时改发普通失败文案）；false = 没有可重发原文 /
     *          未启用，调用方自己发普通失败文案。
     */
    offer(sessionId, lastPrompt, failure, retries) {
        if (!this.enabled)
            return false;
        if (lastPrompt === undefined || lastPrompt.trim() === '')
            return false;
        const prompt = lastPrompt;
        // 上一张卡还挂着：直接作废，避免两张卡都能点
        this.cancelPending(sessionId);
        const entry = { sessionId, lastPrompt: prompt };
        this.pending.set(sessionId, entry);
        const handle = this.ask.ask({
            sessionId,
            markdown: this.present(sessionId, formatRetryOffer(failure, retries), false),
            options: buildRetryOptions(),
            multiSelect: false,
            allowCustom: false,
        });
        entry.handle = handle;
        void handle.response.then((response) => {
            // 被新卡作废 / 会话回收 / 卸载：终态已由那条路径处理
            if (this.pending.get(sessionId) !== entry)
                return;
            this.pending.delete(sessionId);
            switch (response.state) {
                case 'answered': {
                    if (response.answer.values[0] === 'discard') {
                        this.send(sessionId, '✅ 已放弃重发');
                        return;
                    }
                    void this.resend(entry.sessionId, entry.lastPrompt);
                    return;
                }
                case 'not-asked': {
                    // 卡片没送到：这轮失败仍要告诉用户，改发普通失败文案。
                    this.send(sessionId, formatTurnFailure(failure, true));
                    return;
                }
                default:
                    return;
            }
        });
        return true;
    }
    /** 会话回收 / 卸载时清掉待确认状态，避免闭包泄漏 */
    cancelPending(sessionId) {
        const entry = this.pending.get(sessionId);
        if (!entry)
            return;
        this.pending.delete(sessionId);
        entry.handle?.abandon();
    }
    /** 卸载：清掉全部待确认状态 */
    uninstall() {
        for (const entry of this.pending.values())
            entry.handle?.abandon();
        this.pending.clear();
    }
    /** 重发原文：唯一的「开新一轮」入口 */
    async resend(sessionId, prompt) {
        if (prompt.trim() === '') {
            this.send(sessionId, '⚠️ 找不到上一条消息');
            return;
        }
        try {
            const outcome = await this.resendPrompt(sessionId, prompt);
            if (!outcome.ok) {
                const message = outcome.message
                    ?? (outcome.reason === 'no-session' ? `会话不存在: ${sessionId}` : '找不到上一条消息');
                this.logger.error(`qqterm: retry followup failed sessionId=${sessionId}: ${message}`);
                this.send(sessionId, `⚠️ 重发失败: ${message}`);
                return;
            }
        }
        catch (err) {
            const message = errorMessage(err);
            this.logger.error(`qqterm: retry followup failed sessionId=${sessionId}: ${message}`);
            this.send(sessionId, `⚠️ 重发失败: ${message}`);
            return;
        }
        this.logger.info(`qqterm: prompt resent via retry button sessionId=${sessionId}`);
        this.send(sessionId, '✅ 已重发上一条消息');
    }
    send(sessionId, body) {
        this.sender.text(this.present(sessionId, body));
    }
}
//# sourceMappingURL=retry-channel.js.map