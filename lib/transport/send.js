import { createChannel } from "./channel.js";
import { createDelivery } from "./delivery.js";
/** 会话 id 只是队列键的一种来源；没有归属的动作传 undefined。 */
export function originOf(sessionId) {
    return sessionId === undefined ? undefined : { key: sessionId };
}
export function createOutbound(options) {
    const { bot, peer, logger, outbox, decorate } = options;
    const channel = createChannel(bot, options.limit === undefined ? {} : { limit: options.limit });
    const delivery = createDelivery({
        channel,
        outbox,
        ...(logger === undefined ? {} : { logger }),
    });
    const target = { scope: 'c2c', targetId: peer };
    return {
        send: async (origin, content, sendOptions) => {
            const shown = origin !== undefined && decorate !== undefined ? decorate(origin, content) : content;
            const ttlMs = sendOptions?.ttlMs;
            return delivery.deliver({
                target,
                content: shown,
                ...(origin === undefined ? {} : { origin }),
                ...(ttlMs === undefined || ttlMs < 0 ? {} : { ttlMs }),
            });
        },
        flush: async () => {
            await outbox.flush();
        },
        drop: () => {
            outbox.clear();
        },
    };
}
//# sourceMappingURL=send.js.map