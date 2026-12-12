import { renderPrompt, renderText } from "./content.js";
import { classifyDeliveryError, noticeFor } from "./channel.js";
import { UNSCOPED_KEY } from "./outbox.js";
import { longestInlineTag } from "./chunker.js";
import { errorMessage } from "../shared/utils.js";
function longestLink(text) {
    let longest = 0;
    for (const match of text.matchAll(/https?:\/\/\S+/g))
        longest = Math.max(longest, match[0].length);
    return longest;
}
function labelOf(request) {
    const name = request.kind === 'task' ? request.label : request.kind;
    if (request.sessionId === undefined)
        return name;
    return `${name} ${request.sessionId.slice(0, 8)}`;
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
    const onQueuedDiscard = (target) => async (reason) => {
        if (reason === 'expired' || reason === 'overflow')
            return;
        await tell(target, reason);
    };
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
    const outcomeFate = (outcome) => {
        if (outcome === 'sent')
            return { state: 'delivered' };
        if (outcome === 'queued')
            return { state: 'queued' };
        return { state: 'undelivered', reason: outcome };
    };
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
        if (outcome === 'oversize' || outcome === 'blocked') {
            diagnose(outcome, frames, failedAt(), label);
            await tell(target, outcome);
        }
        return outcomeFate(outcome);
    };
    const sendCard = async (request) => {
        const { target } = request;
        const label = labelOf(request);
        const frame = renderPrompt(request.text, channel.capacity, request.keyboard)[0];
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
    const sendTask = async (request) => {
        const label = labelOf(request);
        const outcome = await outbox.deliver(request.sessionId ?? UNSCOPED_KEY, label, () => retryOnce(request.task, label), {
            ...(request.onDiscard === undefined ? {} : { onDiscard: request.onDiscard }),
        });
        return outcomeFate(outcome);
    };
    return {
        deliver: async (request) => {
            if (request.kind === 'card')
                return sendCard(request);
            if (request.kind === 'task')
                return sendTask(request);
            return sendText(request);
        },
    };
}
//# sourceMappingURL=delivery.js.map