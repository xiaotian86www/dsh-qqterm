import { createDelivery } from "./delivery.js";
/** 会话 id 只是队列键的一种来源；没有归属的动作传 undefined。 */
export function originOf(sessionId) {
    return sessionId === undefined ? undefined : { key: sessionId };
}
export function createOutbound(options) {
    const { chat, logger, outbox, decorate } = options;
    const delivery = createDelivery({
        chat,
        outbox,
        ...(logger === undefined ? {} : { logger }),
    });
    return {
        send: async (origin, content, sendOptions) => {
            const shown = origin !== undefined && decorate !== undefined ? decorate(origin, content) : content;
            const ttlMs = sendOptions?.ttlMs;
            return delivery.deliver({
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