import { shortSessionId } from "../shared/utils.js";
import { commandLink } from "../shared/inline.js";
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
/** 短 id 必须包进行内代码：QQ 会把引用行里以 `#` 开头的内容渲染成大字标题（2026-11 实测）。 */
export function sessionSourceHeader(sessionId, title) {
    return `> \`#${shortSessionId(sessionId)}\` · ${sourceTitle(title)}`;
}
export function sessionReplyLink(sessionId, label = '回复') {
    return commandLink(`/to #${shortSessionId(sessionId)} -- `, label);
}
export function sessionReferenceLink(sessionId, label = '引用') {
    return commandLink(`@session:#${shortSessionId(sessionId)} `, label);
}
export function sessionResumeLink(sessionId, label = '切换') {
    return commandLink(`/sessions resume #${shortSessionId(sessionId)}`, label);
}
export function sessionStatusLink(sessionId, label = '状态') {
    return commandLink(`/status #${shortSessionId(sessionId)}`, label);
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
    return `${first}\n\n${sessionSteerLink(sessionId, messageId)} · ${sessionUnqueueLink(sessionId, messageId)}`;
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
export function sessionLinkRow(sessionId, archivable = false, inspectable = false, referenceable = false) {
    const links = [sessionReplyLink(sessionId)];
    if (referenceable)
        links.push(sessionReferenceLink(sessionId));
    if (inspectable)
        links.push(sessionStatusLink(sessionId));
    links.push(sessionDiffLink(sessionId));
    links.push(sessionResumeLink(sessionId), sessionStopLink(sessionId));
    if (archivable)
        links.push(sessionArchiveLink(sessionId));
    return links.join(' · ');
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
    return `${head}\n\n${sessionLinkRow(sessionId, archivable, true, referenceable)}`;
}
/**
 * 非当前会话的署名：只改文本与卡片正文，媒体与平台动作原样。
 *
 * 由功能层在装配处提供，投递层只调用；投递层因此不需要知道会话标题、当前指针与归档能力。
 */
export function createSessionPresenter(view) {
    const show = (origin, text, withFooter) => decorateSessionMessage(text, origin.key, view.titleOf(origin.key), view.canArchive(), view.canReference?.() ?? false, withFooter);
    return (origin, content) => {
        if (view.isCurrent(origin.key))
            return content;
        if (content.kind === 'text')
            return { ...content, markdown: show(origin, content.markdown, true) };
        if (content.kind === 'card') {
            return {
                ...content,
                markdown: show(origin, content.markdown, false),
                ...(content.fallback === undefined ? {} : { fallback: show(origin, content.fallback, false) }),
            };
        }
        return content;
    };
}
//# sourceMappingURL=session-source.js.map