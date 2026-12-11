import { createPlatform } from "./platform.js";
import { createDelivery, TEXT_CHUNK_LIMIT } from "./delivery.js";
import { decorateSessionMessage } from "./session-source.js";
/**
 * 分片发送（命令回复 / 公告共用）：与 Sender.text 同一条路径，
 * 只是命令层拿不到 Sender（SDK 只注入 bot 与 replyTarget），这里直接从 bot 组一个。
 */
export async function sendChunkedText(bot, target, body, limit = TEXT_CHUNK_LIMIT) {
    if (body === '')
        return;
    await createDelivery(createPlatform(bot), { limit }).markdown(target, body);
}
/** 组装发送端口：持有平台层、切分上限、会话视图与失败队列 */
export function createSender(options) {
    const { bot, logger, sessions, outbox } = options;
    const limit = options.limit ?? TEXT_CHUNK_LIMIT;
    const decorate = (sessionId, body) => (sessions.isCurrent(sessionId)
        ? body
        : decorateSessionMessage(body, sessionId, sessions.titleOf(sessionId), sessions.canArchive(), sessions.canReference?.() ?? false));
    const delivery = createDelivery(createPlatform(bot), {
        limit,
        logger,
        outbox,
        decorate,
    });
    return {
        text: (target, body) => delivery.markdown(target, body),
        session: (sessionId, target, body, tag) => delivery.markdown(target, body, { sessionId, tag }),
        card: (target, body, keyboard, fallbackBody) => delivery.keyboard(target, body, keyboard, fallbackBody),
        decorate,
        flush: () => outbox.flush(),
        clear: () => outbox.clear(),
        hasPending: (sessionId) => outbox.hasPending(sessionId),
    };
}
//# sourceMappingURL=send.js.map