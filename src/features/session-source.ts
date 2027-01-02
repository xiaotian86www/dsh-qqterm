/** 非当前会话的署名与行内入口；只拼链接，不判断会话状态。 */
import { actionRow, commandLink } from './format/inline.ts';
import { sessionReferenceToken } from './session/session-reference.ts';
import type { SessionEvent } from './events.ts';

const TITLE_MAX = 20;

export const UNNAMED_SESSION_TITLE = '未命名会话';

export interface SessionTitleRecordLike {
  agent: { readEvents(): Promise<readonly SessionEvent[]> };
}

export async function sessionTitleOf(record: SessionTitleRecordLike): Promise<string | undefined> {
  try {
    let title: string | undefined;
    for (const event of await record.agent.readEvents()) {
      if (event?.kind === 'session-title' && event.title.trim() !== '') {
        title = event.title;
      }
    }
    return title;
  } catch {
    return undefined;
  }
}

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

/** 短 id 必须包进行内代码，与列表和回执里的句柄样式一致。 */
export function sessionSourceHeader(sessionId: string, title?: string): string {
  return `> \`${sessionId}\` · ${sourceTitle(title)}`;
}

export function sessionReplyLink(sessionId: string, label = '回复'): string {
  return commandLink(`/to ${sessionId} -- `, label);
}

export function sessionReferenceLink(sessionId: string, label = '引用'): string {
  return commandLink(sessionReferenceToken(sessionId), label);
}

export function sessionResumeLink(sessionId: string, label = '切换'): string {
  return commandLink(`/sessions resume ${sessionId}`, label);
}

export function sessionStatusLink(sessionId: string, label = '状态'): string {
  return commandLink(`/status ${sessionId}`, label);
}

export function sessionTasksLink(sessionId: string, label = '任务'): string {
  return commandLink(`/tasks ${sessionId}`, label);
}

export function sessionPullLink(sessionId: string, label = '回放'): string {
  return commandLink(`/pull ${sessionId}`, label);
}

export function sessionDiffLink(sessionId: string, label = '差异'): string {
  return commandLink(`/diff ${sessionId}`, label);
}

export function sessionArchiveLink(sessionId: string, label = '归档'): string {
  return commandLink(`/sessions archive ${sessionId}`, label);
}

/** 停止入口恒定给出：QQ 消息发出后改不了，不能按发送那一刻的生成状态决定。 */
export function sessionStopLink(sessionId: string, label = '停止'): string {
  return commandLink(`/stop ${sessionId}`, label);
}

export function sessionSteerLink(sessionId: string, messageId: string, label = '插话'): string {
  return commandLink(`/steer ${sessionId} ${messageId}`, label);
}

export function sessionUnqueueLink(sessionId: string, messageId: string, label = '取消'): string {
  return commandLink(`/unqueue ${sessionId} ${messageId}`, label);
}

export function queuedPromptReceipt(
  sessionId: string,
  title: string | undefined,
  messageId: string,
  canMutate: boolean,
): string {
  const first = `✅ 正在排队 · ${sessionTargetLabel(sessionId, title)}`;
  if (!canMutate) return first;
  return `${first}\n\n${actionRow(sessionSteerLink(sessionId, messageId), sessionUnqueueLink(sessionId, messageId))}`;
}

export function steeredPromptReceipt(
  sessionId: string,
  title: string | undefined,
  referenceable = false,
): string {
  return `✅ 已插话 · ${sessionTargetLabel(sessionId, title)}\n\n${receiptSessionLinks(sessionId, referenceable)}`;
}

export function unqueuedPromptReceipt(
  sessionId: string,
  title: string | undefined,
  referenceable = false,
): string {
  return `✅ 已取消排队 · ${sessionTargetLabel(sessionId, title)}\n\n${receiptSessionLinks(sessionId, referenceable)}`;
}

/** 终态回执共用的会话快捷入口行 */
export function receiptSessionLinks(sessionId: string, referenceable: boolean): string {
  return sessionLinkRow(sessionId, {
    inspectable: true,
    referenceable,
    pull: true,
    archivable: true,
    compact: true,
  });
}

export function sessionLinkRow(
  sessionId: string | undefined,
  options: {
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
    /** 回执与列表只保留常用项并追加「更多」，完整操作在 /actions 查看 */
    compact?: boolean;
  } = {},
): string {
  if (sessionId === undefined) {
    return options.inspectable ? commandLink('/status', options.statusLabel ?? '状态') : '';
  }
  if (options.compact) {
    const links = [sessionReplyLink(sessionId)];
    if (options.referenceable) links.push(sessionReferenceLink(sessionId));
    if (options.inspectable) links.push(sessionStatusLink(sessionId, options.statusLabel ?? '状态'));
    if (options.resumable ?? true) links.push(sessionResumeLink(sessionId));
    if (options.stoppable ?? true) links.push(sessionStopLink(sessionId));
    if (options.archivable) links.push(sessionArchiveLink(sessionId));
    links.push(commandLink(`/actions ${sessionId}`, '更多'));
    return actionRow(...links);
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
  const id = `\`${sessionId}\``;
  return name === '' ? id : `「${name}」 · ${id}`;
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
  titleOf(sessionId: string): Promise<string | undefined>;
  canArchive(): boolean;
  canReference?(): boolean;
}

/**
 * 会话署名：默认带尾部动作，卡片传 withFooter=false；当前会话不加来源头，尾部动作与其他会话一致。
 * 由装配处提供给投递层；投递层不判断当前、标题或归档能力。
 */
export type SessionPresenter = (sessionId: string, markdown: string, withFooter?: boolean) => Promise<string>;

export function createSessionPresenter(view: SessionView): SessionPresenter {
  return async (sessionId, markdown, withFooter = true) => {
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
      await view.titleOf(sessionId),
      view.canArchive(),
      view.canReference?.() ?? false,
      withFooter,
    );
  };
}
