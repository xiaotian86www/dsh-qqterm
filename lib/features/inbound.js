import { queuedPromptReceipt, steeredPromptReceipt } from "./session-source.js";
import { buildQuotePart, isQuoteResolvable, quoteAttachmentLines, renderMediaLine } from "./prompt-body.js";
/** 组装一条入站消息交给 agent 的完整上下文；没有任何内容时返回 null（会话层据此决定建不建会话）。 */
export function inboundBody(message) {
    return assembleAgentBody(message.text, message.attachments, message.quote);
}
/**
 * 处理已经确定会话归属的入站消息正文（已经过 SDK 中间件链）
 */
export async function handleInbound(agentBody, record, manager, logger, sendText) {
    logger.info(`Processing: sessionId=${record.sessionId} body="${agentBody.slice(0, 200)}"`);
    // submitPrompt 统一决定排队还是插话（读宿主 ui-conversation.busyEnter），并记下
    // 消息 id 与落点。这里绝不能 await whenIdle()：入站合并队列以 QQ 用户为键，
    // 处理函数挂到本轮结束会把同一个人的所有消息串成一条队列——正在生成的会话会挡住
    // 另一个空闲会话（多会话下表现为「消息发给空闲会话，却在排队」）。
    const submitted = await manager.submitPrompt(record, agentBody);
    logger.info(`→ prompt sent: sessionId=${record.sessionId} placement=${submitted.placement}`);
    // 排队 / 插话的回执是提示，不挡返回：发不出去只记日志，消息已经交给宿主
    if (submitted.placement !== 'started') {
        const current = manager.isCurrentSession(record.sessionId);
        const title = await manager.sessionTitle(record.sessionId);
        const receipt = submitted.placement === 'queued'
            ? queuedPromptReceipt(record.sessionId, title, submitted.messageId, current, manager.canMutateQueue())
            : steeredPromptReceipt(record.sessionId, title, current);
        sendText(receipt);
    }
}
function assembleAgentBody(text, attachments, quote) {
    const userContent = buildUserContent(text, attachments);
    // 只有引用、没有正文与附件也是有效消息：引用块本身就是内容
    if (isEmptyMessage(userContent, attachments) && !isQuoteResolvable(quote))
        return null;
    const quotePart = buildQuotePart(quote, { hasCurrentText: userContent !== '' });
    const userMessage = `${quotePart}${userContent}`;
    const dynamicCtx = buildDynamicCtx(attachments, quote);
    return dynamicCtx ? `${dynamicCtx}${userMessage}` : userMessage;
}
function isEmptyMessage(userContent, attachments) {
    if (userContent)
        return false;
    return !attachments || attachments.length === 0;
}
function buildUserContent(text, attachments) {
    const parts = [];
    const body = (text ?? '').trim();
    if (body)
        parts.push(body);
    for (const att of attachments) {
        if (att.kind !== 'voice' || !att.transcript)
            continue;
        const durationTag = att.seconds ? ` (${att.seconds}s)` : '';
        parts.push(`[Voice message${durationTag}] ${att.transcript}`);
    }
    // 这里只列附件类型标签，媒体路径在 buildDynamicCtx 补
    const tags = buildAttachmentTags(attachments);
    if (tags)
        parts.push(tags);
    return parts.join('\n');
}
/** 媒体元数据上下文（本地路径 + 语音转写 + 引用附件） */
function buildDynamicCtx(attachments, quote) {
    const lines = [];
    const voices = attachments.filter(att => att.kind === 'voice');
    for (const att of attachments) {
        if (att.kind === 'voice')
            continue;
        lines.push(`- ${renderMediaLine(att.kind, att.filename, att.localPath, att.url, att.size)}`);
    }
    // 语音：有转录文本才带文本，否则只带链接（纯文本模型无法消费音频）
    if (voices.length > 0) {
        const transcripts = voices.map(att => att.transcript).filter((t) => Boolean(t));
        if (transcripts.length > 0) {
            lines.push(`- ASR: ${transcripts.join(' | ')}`);
        }
        else {
            const urls = voices.map(att => att.url).filter((u) => Boolean(u));
            if (urls.length > 0)
                lines.push(`- Voice: ${urls.join(', ')}`);
        }
    }
    // 引用消息的附件（独立于当前消息媒体，不受上一步为空影响）
    lines.push(...quoteAttachmentLines(quote));
    return lines.length > 0 ? lines.join('\n') + '\n\n' : '';
}
function buildAttachmentTags(attachments) {
    const labels = {
        image: '[图片]',
        video: '[视频]',
        file: '[文件]',
    };
    const seen = new Set();
    const tags = [];
    for (const att of attachments) {
        if (att.kind === 'voice' || seen.has(att.kind))
            continue;
        seen.add(att.kind);
        const label = labels[att.kind];
        if (label)
            tags.push(label);
    }
    return tags.join(' ');
}
//# sourceMappingURL=inbound.js.map