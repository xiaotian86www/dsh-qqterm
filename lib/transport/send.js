import { createChannel } from "./channel.js";
import { createDelivery } from "./delivery.js";
import { decorateSessionMessage } from "./session-source.js";
/** 不设有效期：放在 sendText 的 ttlMs 位置 */
export const NO_TTL = -1;
/** 组装发送端口：持有通道、会话视图与失败队列 */
export function createOutbound(options) {
    const { bot, peer, logger, sessions, outbox } = options;
    const channel = createChannel(bot, options.limit === undefined ? {} : { limit: options.limit });
    const delivery = createDelivery({
        channel,
        outbox,
        ...(logger === undefined ? {} : { logger }),
    });
    // 平台目标由端口自己拿：上层永远不构造、不传递它
    const target = { scope: 'c2c', targetId: peer };
    /** 呈现：非当前会话加来源行；回合正文再加尾部动作行 */
    const present = (body, session, withFooter) => {
        if (session === undefined || sessions === undefined || sessions.isCurrent(session))
            return body;
        return decorateSessionMessage(body, session, sessions.titleOf(session), sessions.canArchive(), sessions.canReference?.() ?? false, withFooter);
    };
    return {
        sendText: async (text, ttlMs = NO_TTL, session) => delivery.deliver({
            target,
            text: present(text, session, true),
            kind: 'text',
            ...(session === undefined ? {} : { sessionId: session }),
            ...(ttlMs >= 0 ? { ttlMs } : {}),
        }),
        sendCard: async (text, keyboard, ttlMs = NO_TTL, session, fallback) => delivery.deliver({
            target,
            text: present(text, session, false),
            kind: 'card',
            keyboard,
            ...(session === undefined ? {} : { sessionId: session }),
            ...(fallback === undefined ? {} : { fallback: present(fallback, session, false) }),
            ...(ttlMs >= 0 ? { ttlMs } : {}),
        }),
        sendMedia: (sessionId, task, onDiscard) => delivery.deliver({
            target,
            kind: 'media',
            sessionId,
            task,
            ...(onDiscard === undefined ? {} : { onDiscard }),
        }),
        flush: async () => {
            await outbox.flush();
        },
        drop: () => {
            outbox.clear();
        },
    };
}
//# sourceMappingURL=send.js.map