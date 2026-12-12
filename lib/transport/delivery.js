import { renderPrompt, renderText } from "./content.js";
import { classifyDeliveryError, noticeFor } from "./channel.js";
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
    /** 发一条：网络类失败重试一次，其余原样抛出。重试只在这一层做，队列不再重试一遍 */
    const sendFrame = async (target, frame, label) => {
        const run = () => channel.send(target, frame);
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
    /** 内容类失败：把「为什么还超长」的证据留进日志。卡片同样要有，它不可切分 */
    const diagnose = (fault, frame, label) => {
        if (fault !== 'oversize')
            return;
        logger?.warn(`qqterm: ${label} still too long after splitting `
            + `(piece ${frame.markdown.length} chars, capacity ${channel.capacity}, `
            + `longest inline tag ${longestInlineTag(frame.markdown)}, `
            + `longest link ${longestLink(frame.markdown)})`);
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
    /** 直发：逐片发，失败留证据、说一次事实后如实返回 */
    const direct = async (target, frames, label) => {
        for (const frame of frames) {
            try {
                await sendFrame(target, frame, label);
            }
            catch (err) {
                const fault = classifyDeliveryError(err);
                diagnose(fault, frame, label);
                await tell(target, fault);
                return { state: 'undelivered', reason: fault };
            }
        }
        return { state: 'delivered' };
    };
    /**
     * 排队：一个队列项就是一条消息。重试与补发都执行同一个 run，从断点继续，
     * 已送达的片不会再发一遍；内容类失败终止这条消息并说一次事实。
     */
    const sendQueued = async (target, frames, sessionId, label) => {
        let sent = 0;
        let rejected;
        const run = async () => {
            while (sent < frames.length) {
                const frame = frames[sent];
                try {
                    await sendFrame(target, frame, label);
                }
                catch (err) {
                    rejected = frame;
                    throw err;
                }
                sent += 1;
            }
        };
        // 补发时被判死的那条由队列丢弃，用户仍要收到一次事实说明
        const onDrop = (fault) => tell(target, fault);
        const outcome = await outbox.deliver(sessionId, label, run, onDrop);
        if (outcome === 'sent')
            return { state: 'delivered' };
        if (outcome === 'queued')
            return { state: 'queued' };
        if (outcome === 'broken')
            return { state: 'undelivered', reason: 'unavailable' };
        // 内容类失败：这条消息到此为止，剩下的片不再发
        diagnose(outcome, rejected ?? frames[sent], label);
        await tell(target, outcome);
        return { state: 'undelivered', reason: outcome };
    };
    /** 一张卡：不排队、不等重连；失败留证据，给了兜底就改发正文 */
    const sendCard = async (request) => {
        const { target } = request;
        const label = labelOf(request);
        const frame = renderPrompt(request.text, channel.capacity, request.keyboard)[0];
        try {
            await sendFrame(target, frame, label);
            return { state: 'delivered' };
        }
        catch (err) {
            const fault = classifyDeliveryError(err);
            diagnose(fault, frame, label);
            if (request.fallback === undefined)
                return { state: 'undelivered', reason: fault };
            // 键盘通道不可用时正文仍要有下一步（例如「发 /retry」），不能静默丢消息
            logger?.warn(`qqterm: ${label} keyboard failed, falling back to text: ${errorMessage(err)}`);
            const fallback = await direct(target, renderText(request.fallback, channel.capacity), label);
            return fallback.state === 'delivered' ? { state: 'delivered', degraded: 'keyboard' } : fallback;
        }
    };
    const deliver = async (request) => {
        // 卡片有意插队：它是「现在要一个动作」，不是一段可以等的话
        if (request.kind === 'card')
            return sendCard(request);
        const { target, text } = request;
        const label = labelOf(request);
        const frames = renderText(text, channel.capacity);
        if (frames.length === 0)
            return { state: 'delivered' };
        // 只有能等的话才入队：没有会话的正文回的是当下这句话
        if (outbox !== undefined && request.sessionId !== undefined) {
            return sendQueued(target, frames, request.sessionId, label);
        }
        return direct(target, frames, label);
    };
    return { deliver };
}
//# sourceMappingURL=delivery.js.map