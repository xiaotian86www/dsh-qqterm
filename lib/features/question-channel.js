import { formatQuestion, questionOptions } from "./question-renderer.js";
// ── 错误语义（对齐 dsh-user-questions 的 UserQuestionError code 约定） ──
/** 问答中断错误码：上层（如 plan-mode）按 code 区分「用户未作答」与普通发送/网络错误 */
const ASK_ABORTED = 'ASK_ABORTED';
class QuestionChannelError extends Error {
    code;
    constructor(message, code) {
        super(message);
        this.code = code;
        this.name = 'QuestionChannelError';
    }
}
export class QuestionChannel {
    /** 待答问题：sessionId → 状态机（不再按 chatKey，切走 current 不会撞 key） */
    pending = new Map();
    /** `/to #id` 空文本进入的「下一条消息作为回答」模式：peerId → sessionId */
    answerTargets = new Map();
    manager;
    ask;
    sender;
    config;
    logger;
    present;
    constructor(manager, ask, sender, config, logger, present) {
        this.manager = manager;
        this.ask = ask;
        this.sender = sender;
        this.config = config;
        this.logger = logger;
        this.present = present;
    }
    /**
     * 注册 `user-questions/request` waterfall answerer。
     *
     * 不探测服务是否存在：seam 未挂载时不会有请求到达，监听本身无副作用。
     * `global` 必需——该事件按 agent 作用域派发，根作用域监听器不带 global 会被
     * 过滤掉；`prepend` 让 QQ 先于 Web 端 answerer 取得请求。
     */
    install(ctx) {
        const self = this;
        ctx.on('user-questions/request', (req, next) => {
            const request = req;
            const nextFn = next;
            const sessionId = request.agent?.id;
            const record = sessionId ? self.manager.findBySessionId(sessionId) : undefined;
            if (!record)
                return nextFn();
            // 投递失败不退回宿主：问题留在待答队列里，通道恢复或下一条入站消息时重发
            return self.askViaQQ(record, request, nextFn);
        }, { global: true, prepend: true });
        this.logger.info('qqterm: QQ question channel installed (user-questions/request)');
    }
    uninstall() {
        for (const [, entry] of this.pending) {
            this.removeAbort(entry);
            this.ask.cancel(entry.record.sessionId);
            entry.reject(new QuestionChannelError('QQ question channel was unloaded before the user answered', ASK_ABORTED));
        }
        this.pending.clear();
        this.answerTargets.clear();
    }
    /** 会话回收时清理其待答问题，避免 pending 悬挂导致 Promise 与闭包泄漏 */
    cancelPending(sessionId) {
        const entry = this.pending.get(sessionId);
        this.clearAnswerTargets(sessionId);
        if (!entry)
            return;
        this.pending.delete(sessionId);
        this.removeAbort(entry);
        this.ask.cancel(sessionId);
        entry.reject(new QuestionChannelError('ask_user_question was cancelled before the user answered', ASK_ABORTED));
    }
    /**
     * 渠道释放时把待答问题交回宿主（Web 端仍能弹窗）。
     *
     * 不 await：Web 端可能很久之后才回答，卸载 / 释放流程不能卡在这里。
     * 已答过的题不保留，宿主会从头重问整组——与投递失败退回宿主时的行为一致。
     */
    handoffPending(sessionId) {
        this.clearAnswerTargets(sessionId);
        const entry = this.pending.get(sessionId);
        if (entry === undefined)
            return;
        this.pending.delete(sessionId);
        this.removeAbort(entry);
        this.ask.cancel(sessionId);
        if (entry.handoff === undefined) {
            entry.reject(new QuestionChannelError('QQ question channel was released before the user answered', ASK_ABORTED));
            return;
        }
        void entry.handoff().then(entry.resolve, (err) => {
            entry.reject(err instanceof Error ? err : new Error(String(err)));
        });
    }
    /** 该会话是否有待答问题（`/to` 判断走答案通道还是普通 prompt） */
    hasPending(sessionId) {
        return this.pending.has(sessionId);
    }
    /** `/to #id` 空文本：下一条该 peer 的普通文本作为这个会话的答案 */
    beginAnswerMode(peerId, sessionId) {
        this.answerTargets.set(peerId, sessionId);
        this.logger.info(`qqterm: answer mode armed peer=${peerId} sessionId=${sessionId}`);
    }
    /** 显式答复指定会话（`/to #id -- <答案>`），不依赖 current */
    answer(sessionId, text) {
        const entry = this.pending.get(sessionId);
        if (!entry || !text)
            return false;
        return this.ask.answerText(sessionId, text);
    }
    /**
     * 入站文本作答：显式 answer target > current 的 pending。
     *
     * 都没有就不消费：一条没有路由信息的文本不能猜着送给别的会话，它继续走
     * 普通消息路径；不属于当前会话的待答问题由按钮或 `/to` 回答。
     */
    tryAnswer(scope, peerId, text) {
        const explicit = this.answerTargets.get(peerId);
        if (explicit) {
            const entry = this.pending.get(explicit);
            if (!entry) {
                // 整组已经结束（答完/超时/取消）：退出模式，这条消息走常规流程
                this.answerTargets.delete(peerId);
            }
            else if (!text) {
                return false;
            }
            else {
                return this.ask.answerText(explicit, text);
            }
        }
        const record = this.manager.getSessionRecord(scope, peerId);
        const currentId = record?.sessionId;
        if (currentId) {
            const entry = this.pending.get(currentId);
            if (entry && text)
                return this.ask.answerText(currentId, text);
        }
        return false;
    }
    /** 清理指向某会话的 answer target（整组结束/取消时） */
    clearAnswerTargets(sessionId) {
        for (const [peerId, target] of this.answerTargets) {
            if (target === sessionId)
                this.answerTargets.delete(peerId);
        }
    }
    /** 走 QQ 通道：先登记待答，再投递首题 */
    askViaQQ(record, request, nextFn) {
        const sessionId = record.sessionId;
        // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败，避免悬挂
        if (request.signal?.aborted) {
            return Promise.reject(new QuestionChannelError('ask_user_question was aborted before delivery', ASK_ABORTED));
        }
        // 同会话已有待答问题（理论上不会发生：回合阻塞在第一个问题上）→ 拒绝旧的
        const prev = this.pending.get(sessionId);
        if (prev) {
            this.pending.delete(sessionId);
            this.removeAbort(prev);
            this.ask.cancel(sessionId);
            prev.reject(new QuestionChannelError('superseded by a new question', ASK_ABORTED));
        }
        const first = request.questions[0];
        if (!first)
            return Promise.reject(new Error('ask_user_question with empty questions'));
        return new Promise((resolve, reject) => {
            const entry = {
                record,
                request,
                resolve,
                reject,
                index: 0,
                collected: [],
                handoff: nextFn,
            };
            if (request.signal) {
                const onAbort = () => {
                    if (this.pending.get(sessionId) !== entry)
                        return;
                    this.pending.delete(sessionId);
                    this.ask.cancel(sessionId);
                    reject(new QuestionChannelError('ask_user_question was aborted before the user answered', ASK_ABORTED));
                };
                entry.onAbort = onAbort;
                request.signal.addEventListener('abort', onAbort, { once: true });
            }
            this.pending.set(sessionId, entry);
            void this.deliver(entry);
        });
    }
    /**
     * 投递当前这题，并等 Ask 的终态。
     *
     * 卡片进队列（网络中断）时 Ask 保持挂起，恢复后重发；被平台判死（拦截 /
     * 超长）时题目送不到，如实结束整组，不让宿主永久等待。
     */
    async deliver(entry) {
        const sessionId = entry.record.sessionId;
        const question = entry.request.questions[entry.index];
        if (question === undefined)
            return;
        const options = questionOptions(question);
        const withButtons = options.length > 0 && question.multiSelect !== true;
        // 有效期与提问超时同源：超时之后这张卡已经答不了，送到也没有意义
        const ttlMs = this.config.askTimeoutMs > 0 ? this.config.askTimeoutMs : undefined;
        const response = await this.ask.ask(sessionId, this.present(sessionId, formatQuestion(question, withButtons, sessionId), false), options, question.multiSelect === true, ttlMs);
        // 期间被取消 / 换题：终态已经由那条路径处理
        if (this.pending.get(sessionId) !== entry)
            return;
        switch (response.state) {
            case 'answered': {
                this.advance(entry, sessionId, {
                    id: question.id,
                    selected: [...response.answer.values],
                    ...(response.answer.custom === undefined ? {} : { custom: response.answer.custom }),
                });
                return;
            }
            case 'timeout': {
                this.pending.delete(sessionId);
                this.clearAnswerTargets(sessionId);
                this.removeAbort(entry);
                this.sender.text(this.present(sessionId, '⚠️ 提问已超时，未收到回答。'));
                entry.reject(new QuestionChannelError('ask_user_question timed out before the user answered', ASK_ABORTED));
                return;
            }
            case 'not-asked': {
                this.pending.delete(sessionId);
                this.clearAnswerTargets(sessionId);
                this.removeAbort(entry);
                entry.reject(new QuestionChannelError('ask_user_question could not be delivered', ASK_ABORTED));
                return;
            }
            case 'cancelled': {
                // 只有 dispose 会走到这里；按未作答结束
                this.pending.delete(sessionId);
                this.clearAnswerTargets(sessionId);
                this.removeAbort(entry);
                entry.reject(new QuestionChannelError('ask_user_question was cancelled before the user answered', ASK_ABORTED));
                return;
            }
        }
    }
    /** 推进状态机：收集答案 → 有下一题则发送，否则 resolve 全部答案 */
    advance(entry, sessionId, answer) {
        entry.collected.push(answer);
        entry.index += 1;
        if (entry.index < entry.request.questions.length) {
            // 下一题发不出去也留在 pending：整组等用户回答，不因为一次投递失败就中断
            void this.deliver(entry);
            return;
        }
        this.pending.delete(sessionId);
        this.clearAnswerTargets(sessionId);
        this.removeAbort(entry);
        this.logger.info(`qqterm: question answered via QQ sessionId=${sessionId}`);
        entry.resolve({ answers: entry.collected });
    }
    /**
     * 回放当前这题（\/pull）：只重发投递，不动状态机。
     *
     * 题目与请求 id 都不变，所以旧卡与新卡上的按钮都还能点；渲染走与首题完全
     * 相同的路径，回放出去的就是同一道题。
     */
    async replayPending(sessionId) {
        if (!this.pending.has(sessionId))
            return 'absent';
        return this.ask.replay(sessionId);
    }
    removeAbort(entry) {
        if (entry.onAbort && entry.request.signal) {
            entry.request.signal.removeEventListener('abort', entry.onAbort);
        }
    }
}
//# sourceMappingURL=question-channel.js.map