import { createChannel } from "./channel.js";
import { createDelivery } from "./delivery.js";
import { decorateSessionMessage } from "./session-source.js";
/** 组装发送端口：持有通道、会话视图与失败队列 */
export function createOutbound(options) {
    const { bot, peer, logger, sessions, outbox } = options;
    const channel = createChannel(bot, options.limit === undefined ? {} : { limit: options.limit });
    const delivery = createDelivery({
        channel,
        ...(logger === undefined ? {} : { logger }),
        ...(outbox === undefined ? {} : { outbox }),
    });
    // 平台目标由端口自己拿：上层永远不构造、不传递它
    const target = { scope: 'c2c', targetId: peer };
    /** 呈现：非当前会话加来源行；回合正文再加尾部动作行 */
    const present = (body, session, withFooter) => {
        if (session === undefined || sessions === undefined || sessions.isCurrent(session))
            return body;
        return decorateSessionMessage(body, session, sessions.titleOf(session), sessions.canArchive(), sessions.canReference?.() ?? false, withFooter);
    };
    /** 非文本投递：排进会话时间线，结局与 sendText / sendCard 同一种说法 */
    const ordered = async (sessionId, label, task) => {
        if (outbox === undefined) {
            await task();
            return { state: 'delivered' };
        }
        const outcome = await outbox.order(sessionId, label, task);
        return outcome === 'queued' ? { state: 'queued' } : { state: 'delivered' };
    };
    return {
        sendText: async (text, session) => delivery.deliver({
            target,
            text: present(text, session, true),
            kind: 'text',
            ...(session === undefined ? {} : { sessionId: session }),
        }),
        sendCard: async (text, keyboard, session, fallback) => delivery.deliver({
            target,
            text: present(text, session, false),
            kind: 'card',
            keyboard,
            ...(session === undefined ? {} : { sessionId: session }),
            ...(fallback === undefined ? {} : { fallback: present(fallback, session, false) }),
        }),
        sendMedia: (sessionId, task) => ordered(sessionId, 'media', task),
        flush: async () => {
            await outbox?.flush();
        },
        drop: () => {
            outbox?.clear();
        },
    };
}
/**
 * 轻量发送端口：命令回复、兜底提示、公告这类只有一句话的路径用。
 * 与 Outbound 同一条路径（同一份 content + channel + delivery），不署名、不入队。
 */
export function createTextSender(bot, options) {
    const outbound = createOutbound({ bot, ...options });
    return async (body) => {
        await outbound.sendText(body);
    };
}
//# sourceMappingURL=send.js.map