import { classifyDeliveryError, createChannel } from "./channel.js";
import { createDelivery } from "./delivery.js";
import { errorMessage } from "../shared/utils.js";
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
    /** 媒体任务的一次尝试：与正文一样只重试网络类失败；其余失败原样交给发送层 */
    const attemptMedia = async (task) => {
        try {
            await task();
        }
        catch (err) {
            if (classifyDeliveryError(err) !== 'transient')
                throw err;
            logger?.warn(`qqterm: media 发送失败，重试一次: ${errorMessage(err)}`);
            await task();
        }
    };
    /** 媒体投递：结局用与 sendText 相同的说法；没有队列就直发、重试一次 */
    const deliverMedia = async (sessionId, task, onDrop) => {
        const run = () => attemptMedia(task);
        if (outbox === undefined) {
            try {
                await run();
                return { state: 'delivered' };
            }
            catch (err) {
                const reason = classifyDeliveryError(err);
                logger?.error(`qqterm: media 未送达 (${reason}): ${errorMessage(err)}`);
                return { state: 'undelivered', reason };
            }
        }
        const outcome = await outbox.deliver(sessionId, 'media', run, onDrop);
        if (outcome === 'sent')
            return { state: 'delivered' };
        if (outcome === 'queued')
            return { state: 'queued' };
        if (outcome === 'broken')
            return { state: 'undelivered', reason: 'unavailable' };
        return { state: 'undelivered', reason: outcome };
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
        sendMedia: (sessionId, task, onDrop) => deliverMedia(sessionId, task, onDrop),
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