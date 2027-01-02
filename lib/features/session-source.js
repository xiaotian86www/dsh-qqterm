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
    return `✅ 已插话 · ${sessionTargetLabel(sessionId, title)}\n\n${sessionReceiptLinks(sessionId, referenceable)}`;
}
export function unqueuedPromptReceipt(sessionId, title, referenceable = false) {
    return `✅ 已取消排队 · ${sessionTargetLabel(sessionId, title)}\n\n${sessionReceiptLinks(sessionId, referenceable)}`;
}
/** 回执底部的常用入口；没有会话时只给状态。 */
export function sessionReceiptLinks(sessionId, referenceable = false) {
    if (sessionId === undefined)
        return commandLink('/status', '状态');
    return actionRow(...compactSessionLinks(sessionId, { referenceable, switchable: true }));
}
export function sessionListLinks(sessionId, options = {}) {
    return actionRow(...compactSessionLinks(sessionId, {
        referenceable: options.referenceable ?? false,
        switchable: false,
        statusLabel: `${options.statusMark ?? ''}状态`,
    }));
}
export function sessionNewLinks(sessionId, options) {
    return actionRow(...compactSessionLinks(sessionId, {
        referenceable: options.referenceable ?? false,
        switchable: !options.current,
    }));
}
/** 助手消息尾部的完整入口。 */
export function sessionMessageLinks(sessionId, options = {}) {
    const links = [sessionReplyLink(sessionId)];
    if (options.referenceable)
        links.push(sessionReferenceLink(sessionId));
    links.push(sessionPullLink(sessionId), sessionStatusLink(sessionId));
    links.push(sessionTasksLink(sessionId), sessionDiffLink(sessionId));
    links.push(sessionResumeLink(sessionId));
    links.push(sessionStopLink(sessionId));
    if (options.archivable)
        links.push(sessionArchiveLink(sessionId));
    return actionRow(...links);
}
function compactSessionLinks(sessionId, options) {
    const links = [sessionReplyLink(sessionId)];
    if (options.referenceable)
        links.push(sessionReferenceLink(sessionId));
    links.push(sessionStatusLink(sessionId, options.statusLabel));
    if (options.switchable)
        links.push(sessionResumeLink(sessionId));
    links.push(sessionStopLink(sessionId), sessionArchiveLink(sessionId), commandLink(`/actions ${sessionId}`, '更多'));
    return links;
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
    return `${head}\n\n${sessionMessageLinks(sessionId, {
        archivable,
        referenceable,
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
            return `${body}\n\n${sessionMessageLinks(sessionId, {
                archivable: view.canArchive(),
                referenceable: view.canReference?.() ?? false,
            })}`;
        }
        return decorateSessionMessage(markdown, sessionId, await view.titleOf(sessionId), view.canArchive(), view.canReference?.() ?? false, withFooter);
    };
}
//# sourceMappingURL=session-source.js.map