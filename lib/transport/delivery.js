import { renderPrompt, renderText } from "./content.js";
import { classifyDeliveryError, noticeFor } from "./channel.js";
import { UNSCOPED_KEY } from "./outbox.js";
import { longestInlineTag } from "./chunker.js";
import { errorMessage } from "../shared/utils.js";
/** 最长的 http(s) 链接：平台的链接长度限制独立于整条消息长度 */
function longestLink(text) {
    let longest = 0;
    for (const match of text.matchAll(/https?:\/\/\S+/g))
        longest = Math.max(longest, match[0].length);
    return longest;
}
/** 日志里的定位：话的类型 + 会话短 id */
function labelOf(request) {
    if (request.sessionId === undefined)
        return request.kind;
    return `${request.kind} ${request.sessionId.slice(0, 8)}`;
}
export function createDelivery(options) {
    const { channel, logger, outbox } = options;
    /** 一次尝试：网络类失败重试一次，其余原样抛出。重试只在这一层做，队列不再重试一遍 */
    const retryOnce = async (run, label) => {
        try {
            await run();
        }
        catch (err) {
            if (classifyDeliveryError(err) !== 'transient')
                throw err;
            logger?.warn(`qqterm: ${label} failed, retrying once: ${errorMessage(err)}`);
            await run();
        }
    };
    /** 发一条：正文与媒体共用同一次重试 */
    const sendFrame = (target, frame, label) => retryOnce(() => channel.send(target, frame), label);
    /** 内容类失败：把「为什么还超长」的证据留进日志。卡片同样要有，它不可切分 */
    const diagnose = (fault, frames, index, label) => {
        if (fault !== 'oversize')
            return;
        const frame = frames[index];
        if (frame === undefined)
            return;
        // 剩下的片也要看：超长常常是后面某片里的一条长链接或长标签造成的
        const rest = frames.slice(index).map((piece) => piece.markdown).join('\n');
        logger?.warn(`qqterm: ${label} still too long after splitting `
            + `(piece ${frame.markdown.length} chars, capacity ${channel.capacity}, `
            + `remaining ${frames.length - index - 1} piece(s), `
            + `longest inline tag ${longestInlineTag(rest)}, `
            + `longest link ${longestLink(rest)})`);
    };
    /** 内容类失败：按通道给定的措辞告知一次；重试与入队都不经过这条 */
    const tell = async (target, fault) => {
        const notice = noticeFor(fault);
        if (notice === undefined)
            return;
        try {
            await channel.send(target, { markdown: notice });
        }
        catch (err) {
            logger?.warn(`qqterm: failure notice not delivered: ${errorMessage(err)}`);
        }
    };
    /**
     * 队列侧丢弃：内容类失败要告诉用户；过期与溢出只记日志（队列已记），不发提示。
     * 这条回调只在消息真的排队之后才可能触发。
     */
    const onQueuedDiscard = (target) => async (reason) => {
        if (reason === 'expired' || reason === 'overflow')
            return;
        await tell(target, reason);
    };
    /** 逐片发完一段正文；失败时抛出，由队列决定补发还是丢弃 */
    const framesRun = (target, frames, label) => {
        let sent = 0;
        const run = async () => {
            while (sent < frames.length) {
                await sendFrame(target, frames[sent], label);
                sent += 1;
            }
        };
        // 失败只会停在 sent 这一片：发出去的片不再重发，重试从断点继续
        return { run, failedAt: () => sent };
    };
    /** 队列结局就是端口结局：只有 sent / queued 是好结局，其余原样当「没送到」的原因 */
    const outcomeFate = (outcome) => {
        if (outcome === 'sent')
            return { state: 'delivered' };
        if (outcome === 'queued')
            return { state: 'queued' };
        return { state: 'undelivered', reason: outcome };
    };
    /** 一段正文：一个队列项就是一条消息，重试从断点继续，不重发已送达的片 */
    const sendText = async (request) => {
        const { target } = request;
        const label = labelOf(request);
        const frames = renderText(request.text, channel.capacity);
        if (frames.length === 0)
            return { state: 'delivered' };
        const { run, failedAt } = framesRun(target, frames, label);
        const outcome = await outbox.deliver(request.sessionId ?? UNSCOPED_KEY, label, run, {
            ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
            onDiscard: onQueuedDiscard(target),
        });
        if (outcome === 'sent' || outcome === 'queued')
            return outcomeFate(outcome);
        // 内容类失败（或入队前已过期）：这条消息到此为止，剩下的片不再发
        if (outcome === 'oversize' || outcome === 'blocked') {
            diagnose(outcome, frames, failedAt(), label);
            await tell(target, outcome);
        }
        return outcomeFate(outcome);
    };
    /**
     * 一张卡：与正文同一条队列，键盘不可达时在同一个队列项里改发兜底正文。
     * 卡不切分（renderPrompt 只取第一片），所以一次尝试就是一条消息。
     */
    const sendCard = async (request) => {
        const { target } = request;
        const label = labelOf(request);
        const frame = renderPrompt(request.text, channel.capacity, request.keyboard)[0];
        // 空正文没有可发的东西：算送达，不进队列
        if (frame === undefined)
            return { state: 'delivered' };
        let degraded = false;
        const run = async () => {
            try {
                await sendFrame(target, frame, label);
            }
            catch (err) {
                const fault = classifyDeliveryError(err);
                if (fault === 'transient')
                    throw err;
                diagnose(fault, [frame], 0, label);
                if (request.fallback === undefined)
                    throw err;
                // 键盘通道不可用时正文仍要有下一步（例如「发 /retry」），不能静默丢消息
                logger?.warn(`qqterm: ${label} keyboard failed, falling back to text: ${errorMessage(err)}`);
                for (const fallback of renderText(request.fallback, channel.capacity)) {
                    await sendFrame(target, fallback, label);
                }
                degraded = true;
            }
        };
        const outcome = await outbox.deliver(request.sessionId ?? UNSCOPED_KEY, label, run, {
            ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
            onDiscard: onQueuedDiscard(target),
        });
        if (outcome === 'sent')
            return degraded ? { state: 'delivered', degraded: 'keyboard' } : { state: 'delivered' };
        return outcomeFate(outcome);
    };
    /**
     * 媒体：task 只负责把它发出去，重试、入队与结局与正文同一套。
     * 媒体没有可切分的内容，也不替发起方说措辞——内容类失败由发起方按 onDiscard 说清。
     */
    const sendMedia = async (request) => {
        const label = labelOf(request);
        const outcome = await outbox.deliver(request.sessionId, label, () => retryOnce(request.task, label), {
            ...(request.onDiscard === undefined ? {} : { onDiscard: request.onDiscard }),
        });
        return outcomeFate(outcome);
    };
    return {
        deliver: async (request) => {
            if (request.kind === 'card')
                return sendCard(request);
            if (request.kind === 'media')
                return sendMedia(request);
            return sendText(request);
        },
    };
}
//# sourceMappingURL=delivery.js.map