import { randomUUID } from 'node:crypto';
import { isOwner, errorMessage } from "../shared/utils.js";
import { decodeButtonData } from "./button-utils.js";
import { buildApprovalKeyboard, buildApprovalText } from "./approval-renderer.js";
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
export class ApprovalChannel {
    pending = new Map();
    manager;
    sender;
    logger;
    config;
    constructor(manager, sender, config, logger) {
        this.manager = manager;
        this.sender = sender;
        this.config = config;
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
    /** 按钮点击决策：按 button_data 的 `s` 找会话，校验点击者后 settle pending 审批 */
    handleInteraction(event) {
        const peerId = event.user_openid;
        if (!peerId)
            return false;
        const data = event.data?.resolved?.button_data;
        if (!data)
            return false;
        const button = decodeButtonData(data);
        if (!button || button.t !== 'approval')
            return false;
        const sessionId = button.s;
        if (!sessionId)
            return false;
        const entry = this.pending.get(sessionId);
        if (!entry)
            return false;
        // 按钮属于哪个会话，就只能由那个会话的 QQ 用户点
        if (entry.record.peerId !== undefined && entry.record.peerId !== peerId)
            return false;
        // nonce 必须匹配 pending：旧卡片/其它会话的卡片点击不 settle
        if (button.n !== entry.nonce) {
            this.logger.warn(`qqterm: approval button nonce mismatch: sessionId=${entry.record.sessionId}`);
            return false;
        }
        // 审批只认唯一绑定用户；点击者身份缺失同样拒绝（fail-closed）
        const clicker = event.user_openid;
        if (!isOwner(this.config.access.owner, clicker)) {
            this.logger.warn(`qqterm: approval button rejected (clicker not owner): user=${clicker ?? '(missing)'} sessionId=${entry.record.sessionId}`);
            return false;
        }
        this.pending.delete(entry.record.sessionId);
        this.removeAbort(entry);
        entry.resolve(button.d === 'allow' ? 'allowed-once' : 'rejected');
        return true;
    }
    /** 走 QQ 通道：先登记待批，再投递卡片；投递失败留在队列里，等重连重发 */
    park(record, request, delegate) {
        const sessionId = record.sessionId;
        // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败
        if (request.signal?.aborted)
            return Promise.resolve('cancelled');
        const nonce = randomUUID().slice(0, 8);
        return new Promise((resolve) => {
            const entry = {
                record,
                request,
                resolve,
                nonce,
                delivered: false,
                handoff: delegate,
            };
            if (request.signal) {
                const onAbort = () => {
                    if (this.pending.get(sessionId) !== entry)
                        return;
                    this.pending.delete(sessionId);
                    resolve('cancelled');
                };
                entry.onAbort = onAbort;
                request.signal.addEventListener('abort', onAbort, { once: true });
            }
            this.pending.set(sessionId, entry);
            void this.deliver(entry);
        });
    }
    /**
     * 投递审批卡；失败只记日志，审批仍留在 pending 里等重连重发。
     *
     * 卡不进消息队列：审批卡背后是活着的请求，入队补发时请求可能已经作废。
     */
    async deliver(entry) {
        const sessionId = entry.record.sessionId;
        entry.delivered = false;
        try {
            // 不给纯文本兜底：没有按钮的审批卡无法作答，发出去只会误导
            const fate = await this.sender.sendCard(buildApprovalText(entry.request, commandOf(entry.request)), buildApprovalKeyboard(entry.nonce, sessionId), sessionId);
            if (fate.state === 'undelivered')
                throw new Error(`undelivered (${fate.reason})`);
            entry.delivered = true;
            this.logger.info(`qqterm: approval sent to QQ, waiting for decision sessionId=${sessionId}`);
        }
        catch (err) {
            this.logger.warn(`qqterm: approval send failed, keeping it pending sessionId=${sessionId}: ${errorMessage(err)}`);
        }
    }
    /** 补发没送出去的审批卡（网关就绪 / 收到新入站消息时）；已送达的不重发 */
    async replayUndelivered() {
        const pending = [...this.pending.values()].filter((entry) => !entry.delivered);
        for (const entry of pending)
            await this.deliver(entry);
    }
    /**
     * 回放当前这条审批（\/pull）：只再发一次卡片，挂起状态与 nonce 都不变。
     *
     * 沿用原来那张卡的 nonce，旧消息上的按钮与新卡上的按钮都还能点；不给纯文本
     * 兜底，理由与首次发出时相同（没按钮的审批卡无法作答）。
     */
    async replayPending(sessionId) {
        const entry = this.pending.get(sessionId);
        if (!entry)
            return 'absent';
        try {
            const fate = await this.sender.sendCard(buildApprovalText(entry.request, commandOf(entry.request)), buildApprovalKeyboard(entry.nonce, sessionId), sessionId);
            if (fate.state === 'undelivered')
                throw new Error(`undelivered (${fate.reason})`);
            entry.delivered = true;
        }
        catch (err) {
            entry.delivered = false;
            throw err;
        }
        return 'sent';
    }
    removeAbort(entry) {
        if (entry.onAbort && entry.request.signal) {
            entry.request.signal.removeEventListener('abort', entry.onAbort);
        }
    }
}
//# sourceMappingURL=approval-channel.js.map