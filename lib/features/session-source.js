/** 非当前会话的署名与行内入口；只拼链接，不判断会话状态。 */
import { shortSessionId } from "./session/session-id.js";
import { actionRow, commandLink } from "./format/inline.js";
import { sessionReferenceToken } from "./session/session-reference.js";
const TITLE_MAX = 20;
export const UNNAMED_SESSION_TITLE = '未命名会话';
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
/** 短 id 必须包进行内代码：QQ 会把引用行里以 `#` 开头的内容渲染成大字标题。 */
export function sessionSourceHeader(sessionId, title) {
    return `> \`#${shortSessionId(sessionId)}\` · ${sourceTitle(title)}`;
}
export function sessionReplyLink(sessionId, label = '回复') {
    return commandLink(`/to #${shortSessionId(sessionId)} -- `, label);
}
export function sessionReferenceLink(sessionId, label = '引用') {
    return commandLink(sessionReferenceToken(sessionId), label);
}
export function sessionResumeLink(sessionId, label = '切换') {
    return commandLink(`/sessions resume #${shortSessionId(sessionId)}`, label);
}
export function sessionStatusLink(sessionId, label = '状态') {
    return commandLink(`/status #${shortSessionId(sessionId)}`, label);
}
export function sessionTasksLink(sessionId, label = '任务') {
    return commandLink(`/tasks #${shortSessionId(sessionId)}`, label);
}
export function sessionPullLink(sessionId, label = '回放') {
    return commandLink(`/pull #${shortSessionId(sessionId)}`, label);
}
export function sessionDiffLink(sessionId, label = '差异') {
    return commandLink(`/diff #${shortSessionId(sessionId)}`, label);
}
export function sessionArchiveLink(sessionId, label = '归档') {
    return commandLink(`/sessions archive #${shortSessionId(sessionId)}`, label);
}
/** 停止入口恒定给出：QQ 消息发出后改不了，不能按发送那一刻的生成状态决定。 */
export function sessionStopLink(sessionId, label = '停止') {
    return commandLink(`/stop #${shortSessionId(sessionId)}`, label);
}
export function sessionSteerLink(sessionId, messageId, label = '插话') {
    return commandLink(`/steer #${shortSessionId(sessionId)} ${messageId}`, label);
}
export function sessionUnqueueLink(sessionId, messageId, label = '取消') {
    return commandLink(`/unqueue #${shortSessionId(sessionId)} ${messageId}`, label);
}
export function queuedPromptReceipt(sessionId, title, messageId, current, canMutate) {
    const first = current
        ? '✅ 正在排队'
        : `✅ 正在排队 · ${sessionTargetLabel(sessionId, title)}`;
    if (!canMutate)
        return first;
    return `${first}\n\n${actionRow(sessionSteerLink(sessionId, messageId), sessionUnqueueLink(sessionId, messageId))}`;
}
export function steeredPromptReceipt(sessionId, title, current) {
    return current
        ? '✅ 已插话'
        : `✅ 已插话 · ${sessionTargetLabel(sessionId, title)}`;
}
export function unqueuedPromptReceipt(sessionId, title, current) {
    return current
        ? '✅ 已取消排队'
        : `✅ 已取消排队 · ${sessionTargetLabel(sessionId, title)}`;
}
export function sessionLinkRow(sessionId, options = {}) {
    if (sessionId === undefined) {
        return options.inspectable ? commandLink('/status', options.statusLabel ?? '状态') : '';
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
    const id = `\`#${shortSessionId(sessionId)}\``;
    return name === '' ? id : `「${name}」 · ${id}`;
}
const titleCache = new WeakMap();
export function sessionTitleOf(record) {
    let events = [];
    try {
        events = record.agent.session.snapshotEvents();
    }
    catch {
        return undefined;
    }
    const cached = titleCache.get(record);
    if (cached !== undefined && cached.count === events.length)
        return cached.title;
    // 快照只追加；长度回退（重放/替换）时从头重扫
    const incremental = cached !== undefined && cached.count < events.length;
    let start = incremental ? cached.index + 1 : 0;
    let index = incremental ? cached.index : -1;
    let title = incremental ? cached.title : undefined;
    for (let i = start; i < events.length; i++) {
        const event = events[i];
        if (event?.type !== 'session/title')
            continue;
        const value = event.data?.title;
        if (typeof value === 'string' && value.trim() !== '') {
            title = value;
            index = i;
        }
    }
    titleCache.set(record, { count: events.length, index, title });
    return title;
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
    return (sessionId, markdown, withFooter = true) => {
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
        return decorateSessionMessage(markdown, sessionId, view.titleOf(sessionId), view.canArchive(), view.canReference?.() ?? false, withFooter);
    };
}
//# sourceMappingURL=session-source.js.map