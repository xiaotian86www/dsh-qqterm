/** 非当前会话的署名与行内入口；只拼链接，不判断会话状态。 */
import type { SessionEventLike, SessionRecord } from '../session/index.ts';
import type { Content, Origin, SessionView } from './send.ts';
import { shortSessionId } from '../shared/utils.ts';
import { commandLink } from '../shared/inline.ts';

const TITLE_MAX = 20;

export const UNNAMED_SESSION_TITLE = '未命名会话';

function cleanTitle(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/[`*_~<>"']/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function clipTitle(raw?: string): string {
  const cleaned = cleanTitle(raw ?? '');
  const chars = [...cleaned];
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX).join('')}…` : cleaned;
}

export function sourceTitle(raw?: string): string {
  return clipTitle(raw) || UNNAMED_SESSION_TITLE;
}

/** 短 id 必须包进行内代码：QQ 会把引用行里以 `#` 开头的内容渲染成大字标题（2026-11 实测）。 */
export function sessionSourceHeader(sessionId: string, title?: string): string {
  return `> \`#${shortSessionId(sessionId)}\` · ${sourceTitle(title)}`;
}

export function sessionReplyLink(sessionId: string, label = '回复'): string {
  return commandLink(`/to #${shortSessionId(sessionId)} -- `, label);
}

export function sessionReferenceLink(sessionId: string, label = '引用'): string {
  return commandLink(`@session:#${shortSessionId(sessionId)} `, label);
}

export function sessionResumeLink(sessionId: string, label = '切换'): string {
  return commandLink(`/sessions resume #${shortSessionId(sessionId)}`, label);
}

export function sessionStatusLink(sessionId: string, label = '状态'): string {
  return commandLink(`/status #${shortSessionId(sessionId)}`, label);
}

export function sessionDiffLink(sessionId: string, label = '差异'): string {
  return commandLink(`/diff #${shortSessionId(sessionId)}`, label);
}

export function sessionArchiveLink(sessionId: string, label = '归档'): string {
  return commandLink(`/sessions archive #${shortSessionId(sessionId)}`, label);
}

/** 停止入口恒定给出：QQ 消息发出后改不了，不能按发送那一刻的生成状态决定。 */
export function sessionStopLink(sessionId: string, label = '停止'): string {
  return commandLink(`/stop #${shortSessionId(sessionId)}`, label);
}

export function sessionSteerLink(sessionId: string, messageId: string, label = '插话'): string {
  return commandLink(`/steer #${shortSessionId(sessionId)} ${messageId}`, label);
}

export function sessionUnqueueLink(sessionId: string, messageId: string, label = '取消'): string {
  return commandLink(`/unqueue #${shortSessionId(sessionId)} ${messageId}`, label);
}

export function queuedPromptReceipt(
  sessionId: string,
  title: string | undefined,
  messageId: string,
  current: boolean,
  canMutate: boolean,
): string {
  const first = current
    ? '✅ 正在排队'
    : `✅ 正在排队 · ${sessionTargetLabel(sessionId, title)}`;
  if (!canMutate) return first;
  return `${first}\n\n${sessionSteerLink(sessionId, messageId)} · ${sessionUnqueueLink(sessionId, messageId)}`;
}

export function steeredPromptReceipt(
  sessionId: string,
  title: string | undefined,
  current: boolean,
): string {
  return current
    ? '✅ 已插话'
    : `✅ 已插话 · ${sessionTargetLabel(sessionId, title)}`;
}

export function unqueuedPromptReceipt(
  sessionId: string,
  title: string | undefined,
  current: boolean,
): string {
  return current
    ? '✅ 已取消排队'
    : `✅ 已取消排队 · ${sessionTargetLabel(sessionId, title)}`;
}

export function sessionLinkRow(
  sessionId: string,
  archivable = false,
  inspectable = false,
  referenceable = false,
): string {
  const links = [sessionReplyLink(sessionId)];
  if (referenceable) links.push(sessionReferenceLink(sessionId));
  if (inspectable) links.push(sessionStatusLink(sessionId));
  links.push(sessionDiffLink(sessionId));
  links.push(sessionResumeLink(sessionId), sessionStopLink(sessionId));
  if (archivable) links.push(sessionArchiveLink(sessionId));
  return links.join(' · ');
}

export function sessionTargetLabel(sessionId: string, title?: string): string {
  const name = clipTitle(title);
  const id = `\`#${shortSessionId(sessionId)}\``;
  return name === '' ? id : `「${name}」 · ${id}`;
}

interface TitleCache {
  count: number;
  index: number;
  title?: string;
}

const titleCache = new WeakMap<SessionRecord, TitleCache>();

export function sessionTitleOf(record: SessionRecord): string | undefined {
  let events: readonly SessionEventLike[] = [];
  try {
    events = record.agent.session.snapshotEvents();
  } catch {
    return undefined;
  }

  const cached = titleCache.get(record);
  if (cached !== undefined && cached.count === events.length) return cached.title;

  // 快照只追加；长度回退（重放/替换）时从头重扫
  const incremental = cached !== undefined && cached.count < events.length;
  let start = incremental ? cached.index + 1 : 0;
  let index = incremental ? cached.index : -1;
  let title = incremental ? cached.title : undefined;

  for (let i = start; i < events.length; i++) {
    const event = events[i];
    if (event?.type !== 'session/title') continue;
    const value = (event.data as { title?: unknown } | undefined)?.title;
    if (typeof value === 'string' && value.trim() !== '') {
      title = value;
      index = i;
    }
  }

  titleCache.set(record, { count: events.length, index, title });
  return title;
}

export function decorateSessionMessage(
  text: string,
  sessionId: string,
  title?: string,
  archivable = false,
  referenceable = false,
  withFooter = true,
): string {
  const body = text.trim();
  if (body === '') return '';
  const head = `${sessionSourceHeader(sessionId, title)}\n\n${body}`;
  if (!withFooter) return head;
  return `${head}\n\n${sessionLinkRow(sessionId, archivable, true, referenceable)}`;
}

/**
 * 非当前会话的署名：只改文本与卡片正文，媒体与平台动作原样。
 *
 * 由功能层在装配处提供，投递层只调用；投递层因此不需要知道会话标题、当前指针与归档能力。
 */
export function createSessionPresenter(view: SessionView): (origin: Origin, content: Content) => Content {
  const show = (origin: Origin, text: string, withFooter: boolean): string =>
    decorateSessionMessage(
      text,
      origin.key,
      view.titleOf(origin.key),
      view.canArchive(),
      view.canReference?.() ?? false,
      withFooter,
    );

  return (origin, content) => {
    if (view.isCurrent(origin.key)) return content;
    if (content.kind === 'text') return { ...content, markdown: show(origin, content.markdown, true) };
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

