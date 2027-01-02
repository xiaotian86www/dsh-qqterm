/** 非当前会话的署名与行内入口；只拼链接，不判断会话状态。 */
import { actionRow, commandLink } from "./format/inline.js";
import { sessionReferenceToken } from "./session/session-reference.js";
const TITLE_MAX = 20;
export const UNNAMED_SESSION_TITLE = '未命名会话';
export async function sessionTitleOf(record) {
    try {
        let title;
        for (const event of await record.agent.readEvents()) {
            if (event?.kind === 'session-title' && event.title.trim() !== '') {
                title = event.title;
            }
        }
        return title;
    }
    catch {
        return undefined;
    }
}
function cleanTitle(raw) {
    return raw
        .replace(/[\r\n]+/g, ' ')
        .replace(/[`*_~<>"']/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}
function clipTitle(raw) {
    const cleaned = cleanTitle(raw ?? '');
    const chars = [...cleaned];
    return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX).join('')}…` : cleaned;
}
export function sourceTitle(raw) {
    return clipTitle(raw) || UNNAMED_SESSION_TITLE;
}
/** 短 id 必须包进行内代码，与列表和回执里的句柄样式一致。 */
export function sessionSourceHeader(sessionId, title) {
    return `> \`${sessionId}\` · ${sourceTitle(title)}`;
}
export function sessionReplyLink(sessionId, label = '回复') {
    return commandLink(`/to ${sessionId} -- `, label);
}
export function sessionReferenceLink(sessionId, label = '引用') {
    return commandLink(sessionReferenceToken(sessionId), label);
}
export function sessionResumeLink(sessionId, label = '切换') {
    return commandLink(`/sessions resume ${sessionId}`, label);
}
export function sessionStatusLink(sessionId, label = '状态') {
    return commandLink(`/status ${sessionId}`, label);
}
export function sessionTasksLink(sessionId, label = '任务') {
    return commandLink(`/tasks ${sessionId}`, label);
}
export function sessionPullLink(sessionId, label = '回放') {
    return commandLink(`/pull ${sessionId}`, label);
}
export function sessionDiffLink(sessionId, label = '差异') {
    return commandLink(`/diff ${sessionId}`, label);
}
export function sessionArchiveLink(sessionId, label = '归档') {
    return commandLink(`/sessions archive ${sessionId}`, label);
}
/** 停止入口恒定给出：QQ 消息发出后改不了，不能按发送那一刻的生成状态决定。 */
export function sessionStopLink(sessionId, label = '停止') {
    return commandLink(`/stop ${sessionId}`, label);
}
export function sessionSteerLink(sessionId, messageId, label = '插话') {
    return commandLink(`/steer ${sessionId} ${messageId}`, label);
}
export function sessionUnqueueLink(sessionId, messageId, label = '取消') {
    return commandLink(`/unqueue ${sessionId} ${messageId}`, label);
}
export function queuedPromptReceipt(sessionId, title, messageId, canMutate) {
    const first = `✅ 正在排队 · ${sessionTargetLabel(sessionId, title)}`;
    if (!canMutate)
        return first;
    return `${first}\n\n${actionRow(sessionSteerLink(sessionId, messageId), sessionUnqueueLink(sessionId, messageId))}`;
}
export function steeredPromptReceipt(sessionId, title, referenceable = false) {
    return `✅ 已插话 · ${sessionTargetLabel(sessionId, title)}\n\n${receiptSessionLinks(sessionId, referenceable)}`;
}
export function unqueuedPromptReceipt(sessionId, title, referenceable = false) {
    return `✅ 已取消排队 · ${sessionTargetLabel(sessionId, title)}\n\n${receiptSessionLinks(sessionId, referenceable)}`;
}
/** 终态回执共用的会话快捷入口行 */
export function receiptSessionLinks(sessionId, referenceable) {
    return sessionLinkRow(sessionId, {
        inspectable: true,
        referenceable,
        pull: true,
        archivable: true,
        compact: true,
    });
}
export function sessionLinkRow(sessionId, options = {}) {
    if (sessionId === undefined) {
        return options.inspectable ? commandLink('/status', options.statusLabel ?? '状态') : '';
    }
    if (options.compact) {
        const links = [sessionReplyLink(sessionId)];
        if (options.referenceable)
            links.push(sessionReferenceLink(sessionId));
        if (options.inspectable)
            links.push(sessionStatusLink(sessionId, options.statusLabel ?? '状态'));
        if (options.resumable ?? true)
            links.push(sessionResumeLink(sessionId));
        if (options.stoppable ?? true)
            links.push(sessionStopLink(sessionId));
        if (options.archivable)
            links.push(sessionArchiveLink(sessionId));
        links.push(commandLink(`/actions ${sessionId}`, '更多'));
        return actionRow(...links);
    }
    const links = [sessionReplyLink(sessionId)];
    if (options.referenceable)
        links.push(sessionReferenceLink(sessionId));
    if (options.pull)
        links.push(sessionPullLink(sessionId));
    if (options.inspectable)
        links.push(sessionStatusLink(sessionId, options.statusLabel ?? '状态'));
    links.push(sessionTasksLink(sessionId));
    links.push(sessionDiffLink(sessionId));
    if (options.resumable ?? true)
        links.push(sessionResumeLink(sessionId));
    if (options.stoppable ?? true)
        links.push(sessionStopLink(sessionId));
    if (options.archivable)
        links.push(sessionArchiveLink(sessionId));
    return actionRow(...links);
}
export function sessionTargetLabel(sessionId, title) {
    const name = clipTitle(title);
    const id = `\`${sessionId}\``;
    return name === '' ? id : `「${name}」 · ${id}`;
}
export function decorateSessionMessage(text, sessionId, title, archivable = false, referenceable = false, withFooter = true) {
    const body = text.trim();
    if (body === '')
        return '';
    const head = `${sessionSourceHeader(sessionId, title)}\n\n${body}`;
    if (!withFooter)
        return head;
    return `${head}\n\n${sessionLinkRow(sessionId, {
        archivable,
        inspectable: true,
        referenceable,
        pull: true,
    })}`;
}
export function createSessionPresenter(view) {
    return async (sessionId, markdown, withFooter = true) => {
        if (view.isCurrent(sessionId)) {
            if (!withFooter)
                return markdown;
            const body = markdown.trim();
            if (body === '')
                return markdown;
            return `${body}\n\n${sessionLinkRow(sessionId, {
                archivable: view.canArchive(),
                inspectable: true,
                referenceable: view.canReference?.() ?? false,
                pull: true,
            })}`;
        }
        return decorateSessionMessage(markdown, sessionId, await view.titleOf(sessionId), view.canArchive(), view.canReference?.() ?? false, withFooter);
    };
}
//# sourceMappingURL=session-source.js.map