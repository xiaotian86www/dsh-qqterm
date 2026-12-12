import { renderPrompt, renderText } from "./content.js";
import { classifyDeliveryError, noticeFor } from "./channel.js";
import { UNSCOPED_KEY } from "./outbox.js";
import { longestInlineTag } from "./chunker.js";
import { errorMessage } from "../shared/utils.js";
/** 丢弃原因的用户说法：只说没送达，不给下一步建议 */
const DROP_TEXT = {
    blocked: '被 QQ 拦截',
    oversize: '超过平台上限',
    transient: '网络中断',
    unavailable: '通道不可用',
    expired: '等待期间已过期',
    overflow: '积压过多被丢弃',
};
export function dropText(reason) {
    return DROP_TEXT[reason];
}
export function mediaNotice(name, reason) {
    return `❌ ${name} 未送达（${dropText(reason)}）。`;
}
function longestLink(text) {
    let longest = 0;
    for (const match of text.matchAll(/https?:\/\/\S+/g))
        longest = Math.max(longest, match[0].length);
    return longest;
}
function labelOf(request) {
    const { content, origin } = request;
    const name = content.kind === 'media' || content.kind === 'action'
        ? `${content.kind} ${content.name}`
        : content.kind;
    if (origin === undefined)
        return name;
    return `${name} ${origin.key.slice(0, 8)}`;
}
export function createDelivery(options) {
    const { channel, logger, outbox } = options;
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
    const sendFrame = (target, frame, label) => retryOnce(() => channel.send(target, frame), label);
    const diagnose = (fault, frames, index, label) => {
        if (fault !== 'oversize')
            return;
        const frame = frames[index];
        if (frame === undefined)
            return;
        const rest = frames.slice(index).map((piece) => piece.markdown).join('\n');
        logger?.warn(`qqterm: ${label} still too long after splitting `
            + `(piece ${frame.markdown.length} chars, capacity ${channel.capacity}, `
            + `remaining ${frames.length - index - 1} piece(s), `
            + `longest inline tag ${longestInlineTag(rest)}, `
            + `longest link ${longestLink(rest)})`);
    };
    const tell = async (target, notice) => {
        try {
            await channel.send(target, { markdown: notice });
        }
        catch (err) {
            logger?.warn(`qqterm: failure notice not delivered: ${errorMessage(err)}`);
        }
    };
    const tellFault = async (target, fault) => {
        const notice = noticeFor(fault);
        if (notice !== undefined)
            await tell(target, notice);
    };
    const onQueuedDiscard = (target) => async (reason) => {
        if (reason === 'expired' || reason === 'overflow')
            return;
        await tellFault(target, reason);
    };
    const accepted = (outcome) => outcome === 'sent' || outcome === 'queued'
        ? { accepted: true, sent: outcome === 'sent' }
        : { accepted: false, reason: outcome };
    const framesRun = (target, frames, label) => {
        let sent = 0;
        const run = async () => {
            while (sent < frames.length) {
                await sendFrame(target, frames[sent], label);
                sent += 1;
            }
        };
        return { run, failedAt: () => sent };
    };
    const deliverText = async (request) => {
        const { target, content } = request;
        const label = labelOf(request);
        const frames = renderText(content.markdown, channel.capacity);
        if (frames.length === 0)
            return { accepted: true, sent: true };
        const { run, failedAt } = framesRun(target, frames, label);
        const outcome = await outbox.deliver(request.origin?.key ?? UNSCOPED_KEY, label, run, {
            ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
            onDiscard: onQueuedDiscard(target),
        });
        if (outcome === 'sent' || outcome === 'queued')
            return accepted(outcome);
        if (outcome === 'oversize' || outcome === 'blocked') {
            diagnose(outcome, frames, failedAt(), label);
            await tellFault(target, outcome);
        }
        return accepted(outcome);
    };
    const deliverCard = async (request) => {
        const { target, content } = request;
        const label = labelOf(request);
        const frame = renderPrompt(content.markdown, channel.capacity, content.keyboard)[0];
        if (frame === undefined)
            return { accepted: true, sent: true };
        const run = async () => {
            try {
                await sendFrame(target, frame, label);
            }
            catch (err) {
                const fault = classifyDeliveryError(err);
                if (fault === 'transient')
                    throw err;
                diagnose(fault, [frame], 0, label);
                if (content.fallback === undefined)
                    throw err;
                logger?.warn(`qqterm: ${label} keyboard failed, falling back to text: ${errorMessage(err)}`);
                for (const fallback of renderText(content.fallback, channel.capacity)) {
                    await sendFrame(target, fallback, label);
                }
            }
        };
        const outcome = await outbox.deliver(request.origin?.key ?? UNSCOPED_KEY, label, run, {
            ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
            onDiscard: onQueuedDiscard(target),
        });
        return accepted(outcome);
    };
    const deliverMedia = async (request) => {
        const { target, content } = request;
        const label = labelOf(request);
        const notify = (reason) => tell(target, mediaNotice(content.name, reason));
        const outcome = await outbox.deliver(request.origin?.key ?? UNSCOPED_KEY, label, () => retryOnce(content.run, label), {
            ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
            onDiscard: notify,
        });
        if (outcome === 'sent' || outcome === 'queued')
            return accepted(outcome);
        if (outcome !== 'unavailable')
            await notify(outcome);
        return accepted(outcome);
    };
    const deliverAction = async (request) => {
        const label = labelOf(request);
        const outcome = await outbox.deliver(request.origin?.key ?? UNSCOPED_KEY, label, () => retryOnce(request.content.run, label), { ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }) });
        return accepted(outcome);
    };
    return {
        deliver: async (request) => {
            switch (request.content.kind) {
                case 'card': return deliverCard(request);
                case 'media': return deliverMedia(request);
                case 'action': return deliverAction(request);
                default: return deliverText(request);
            }
        },
    };
}
//# sourceMappingURL=delivery.js.map