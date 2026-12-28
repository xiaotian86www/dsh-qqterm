/** 非当前会话的署名与行内入口；只拼链接，不判断会话状态。 */
import { shortSessionId } from './session/session-id.ts';
import { actionRow, commandLink } from './format/inline.ts';
import { sessionReferenceToken } from './session/session-reference.ts';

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

/** 短 id 必须包进行内代码：QQ 会把引用行里以 `#` 开头的内容渲染成大字标题。 */
export function sessionSourceHeader(sessionId: string, title?: string): string {
  return `> \`#${shortSessionId(sessionId)}\` · ${sourceTitle(title)}`;
}

export function sessionReplyLink(sessionId: string, label = '回复'): string {
  return commandLink(`/to #${shortSessionId(sessionId)} -- `, label);
}

export function sessionReferenceLink(sessionId: string, label = '引用'): string {
  return commandLink(sessionReferenceToken(sessionId), label);
}

export function sessionResumeLink(sessionId: string, label = '切换'): string {
  return commandLink(`/sessions resume #${shortSessionId(sessionId)}`, label);
}

export function sessionStatusLink(sessionId: string, label = '状态'): string {
  return commandLink(`/status #${shortSessionId(sessionId)}`, label);
}

export function sessionTasksLink(sessionId: string, label = '任务'): string {
  return commandLink(`/tasks #${shortSessionId(sessionId)}`, label);
}

export function sessionPullLink(sessionId: string, label = '回放'): string {
  return commandLink(`/pull #${shortSessionId(sessionId)}`, label);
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
  return `${first}\n\n${actionRow(sessionSteerLink(sessionId, messageId), sessionUnqueueLink(sessionId, messageId))}`;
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
  sessionId: string | undefined,
  options: {
    /** 给出归档入口；调用方按当前性与归档能力决定是否传 */
    archivable?: boolean;
    inspectable?: boolean;
    referenceable?: boolean;
    pull?: boolean;
    /** 给出切换入口；默认给，调用方按场景省略 */
    resumable?: boolean;
    /** 给出停止入口；默认给，调用方按场景省略 */
    stoppable?: boolean;
    /** 状态入口展示文本；列表用运行标记前缀 */
    statusLabel?: string;
  } = {},
): string {
  if (sessionId === undefined) {
    return options.inspectable ? commandLink('/status', options.statusLabel ?? '状态') : '';
  }
  const links = [sessionReplyLink(sessionId)];
  if (options.referenceable) links.push(sessionReferenceLink(sessionId));
  if (options.pull) links.push(sessionPullLink(sessionId));
  if (options.inspectable) links.push(sessionStatusLink(sessionId, options.statusLabel ?? '状态'));
  links.push(sessionTasksLink(sessionId));
  links.push(sessionDiffLink(sessionId));
  if (options.resumable ?? true) links.push(sessionResumeLink(sessionId));
  if (options.stoppable ?? true) links.push(sessionStopLink(sessionId));
  if (options.archivable) links.push(sessionArchiveLink(sessionId));
  return actionRow(...links);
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

export interface SessionTitleEventLike {
  type: string;
  data?: unknown;
}

export interface SessionTitleRecordLike {
  agent: { session: { snapshotEvents(): readonly SessionTitleEventLike[] } };
}

const titleCache = new WeakMap<SessionTitleRecordLike, TitleCache>();

export function sessionTitleOf(record: SessionTitleRecordLike): string | undefined {
  let events: readonly SessionTitleEventLike[] = [];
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
  return `${head}\n\n${sessionLinkRow(sessionId, {
    archivable,
    inspectable: true,
    referenceable,
    pull: true,
  })}`;
}

export interface SessionView {
  isCurrent(sessionId: string): boolean;
  titleOf(sessionId: string): string | undefined;
  canArchive(): boolean;
  canReference?(): boolean;
}

/**
 * 会话署名：默认带尾部动作，卡片传 withFooter=false；当前会话不加来源头，尾部动作与其他会话一致。
 * 由装配处提供给投递层；投递层不判断当前、标题或归档能力。
 */
export type SessionPresenter = (sessionId: string, markdown: string, withFooter?: boolean) => string;

export function createSessionPresenter(view: SessionView): SessionPresenter {
  return (sessionId, markdown, withFooter = true) => {
    if (view.isCurrent(sessionId)) {
      if (!withFooter) return markdown;
      const body = markdown.trim();
      if (body === '') return markdown;
      return `${body}\n\n${sessionLinkRow(sessionId, {
        archivable: view.canArchive(),
        inspectable: true,
        referenceable: view.canReference?.() ?? false,
        pull: true,
      })}`;
    }
    return decorateSessionMessage(
      markdown,
      sessionId,
      view.titleOf(sessionId),
      view.canArchive(),
      view.canReference?.() ?? false,
      withFooter,
    );
  };
}
