import { createChannel } from "./channel.js";
import { createDelivery } from "./delivery.js";
import { decorateSessionMessage } from "./session-source.js";
export const NO_TTL = -1;
export function createOutbound(options) {
    const { bot, peer, logger, sessions, outbox } = options;
    const channel = createChannel(bot, options.limit === undefined ? {} : { limit: options.limit });
    const delivery = createDelivery({
        channel,
        outbox,
        ...(logger === undefined ? {} : { logger }),
    });
    const target = { scope: 'c2c', targetId: peer };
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
        sendTask: (sessionId, label, task, onDiscard) => delivery.deliver({
            target,
            kind: 'task',
            label,
            task,
            ...(sessionId === undefined ? {} : { sessionId }),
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