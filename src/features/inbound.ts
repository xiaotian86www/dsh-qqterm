/**
 * 入站功能 — 把一条 QQ 私聊消息变成当前会话的提示词
 *
 * 插件只接收 C2C 私聊。内容分四层交给 agent：
 * 1. 正文（文本 + 语音转录）
 * 2. 引用块
 * 3. 媒体元数据（本地路径、语音 ASR、引用附件）
 * 4. 会话归属由会话层决定，这里只认带 sessionId 的 SessionMessage；其它已获取会话
 *    由 /sessions、/to 与问答通道驱动，不从这条普通消息路径直接写。
 *
 * 本文件只认 ports.ts 的 ChatPort / InboundMessage，不碰 SDK 类型：
 * 平台字段的换算在 gateway/inbound-adapter.ts，发送在 transport/。
 */
import { queuedPromptReceipt, sessionTitleOf, steeredPromptReceipt, type SessionTitleEventLike } from './session-source.ts';
import type { Logger } from '../types.ts';
import type { ChatPort, InboundMessage, SendText, SessionMessage } from './ports.ts';
import { buildQuotePart, isQuoteResolvable, quoteAttachmentLines, renderMediaLine } from './prompt-body.ts';

/** 附件类型；平台给什么就归成这一类，下载与否不改变类型 */
export type AttachmentKind = 'image' | 'video' | 'file' | 'voice';

export interface Attachment {
  readonly kind: AttachmentKind;
  /** QQ 下发的原始文件名；只作来源标注，判类型用 kind */
  readonly filename: string;
  /** 平台直链；下载关闭或失败时也可能缺省 */
  readonly url?: string;
  /** 已落到本地的路径；下载关闭或失败时缺省 */
  readonly localPath?: string;
  readonly size?: number;
  /** 语音时长（秒） */
  readonly seconds?: number;
  /** 语音转写；平台没给就是空 */
  readonly transcript?: string;
}

export interface Quote {
  /** 被引用的正文；取不到时为空串 */
  readonly text: string;
  /** 平台侧正文被截断过（渲染时补省略号） */
  readonly truncated: boolean;
  readonly attachments: readonly Attachment[];
}

/** 入站功能要用的会话记录：只要 id 与能读出标题的 agent */
export interface ChatSessionRecordLike {
  sessionId: string;
  agent: { session: { snapshotEvents(): readonly SessionTitleEventLike[] } };
}

/** 入站功能要用的会话能力；由会话层实现，装配处原样传入 */
export interface ChatManagerLike {
  findBySessionId(sessionId: string): ChatSessionRecordLike | undefined;
  submitPrompt(
    record: ChatSessionRecordLike,
    text: string,
  ): Promise<{ messageId: string; placement: 'started' | 'queued' | 'steered' }>;
  isCurrentSession(sessionId: string): boolean;
  canMutateQueue(): boolean;
}

export interface InboundDeps {
  manager: ChatManagerLike;
  logger: Logger;
  /** 发提示文本（已接 Send 的无归属路径：分片 + 排队 + 重试） */
  sendText: SendText;
}

/** 功能层视角的入站端口实现：会话已经由会话层建好 */
export function createChatPort(deps: InboundDeps): ChatPort {
  const { manager, logger, sendText } = deps;

  return {
    async message(message) {
      await handleInbound(message, manager, logger, sendText);
    },
  };
}

/** 这条帧是否有内容可交给 agent（会话层据此决定要不要建会话） */
export function hasInboundContent(message: InboundMessage): boolean {
  return assembleAgentBody(message.text, message.attachments, message.quote) !== null;
}

/**
 * 处理 QQ 入站消息（已经过 SDK 中间件链）
 */
async function handleInbound(
  message: SessionMessage,
  manager: ChatManagerLike,
  logger: Logger,
  sendText: SendText,
): Promise<void> {
  const agentBody = assembleAgentBody(message.text, message.attachments, message.quote);
  if (!agentBody) return;

  const record = manager.findBySessionId(message.sessionId);
  if (record === undefined) {
    logger.error(`入站消息没有对应会话: sessionId=${message.sessionId}`);
    return;
  }

  logger.info(`Processing: sessionId=${record.sessionId} body="${agentBody.slice(0, 200)}"`);

  // ── 构建 UserMessage → 交给宿主 ──
  // submitPrompt 统一决定排队还是插话（读宿主 ui-conversation.busyEnter），并记下
  // 消息 id 与落点。这里绝不能 await whenIdle()：concurrencyGuard 以 QQ 用户为键，
  // 处理函数挂到本轮结束会把同一个人的所有消息串成一条队列——正在生成的会话会挡住
  // 另一个空闲会话（多会话下表现为「消息发给空闲会话，却在排队」）。
  const submitted = await manager.submitPrompt(record, agentBody);
  logger.info(`→ prompt sent: sessionId=${record.sessionId} placement=${submitted.placement}`);

  // 排队 / 插话的回执是提示，不挡返回：发不出去只记日志，消息已经交给宿主
  if (submitted.placement !== 'started') {
    const current = manager.isCurrentSession(record.sessionId);
    const title = sessionTitleOf(record);
    const receipt = submitted.placement === 'queued'
      ? queuedPromptReceipt(record.sessionId, title, submitted.messageId, current, manager.canMutateQueue())
      : steeredPromptReceipt(record.sessionId, title, current);
    sendText(receipt);
  }
}

// ══════════════════════════════════════════════════════════════
// Body Assembly（c2c + quote + attachments）
// ══════════════════════════════════════════════════════════════

/** 组装 agentBody — AI 实际看到的完整上下文 */
function assembleAgentBody(
  text: string,
  attachments: readonly Attachment[],
  quote?: Quote,
): string | null {
  const userContent = buildUserContent(text, attachments);

  // 只有引用、没有正文与附件也是有效消息：引用块本身就是内容
  if (isEmptyMessage(userContent, attachments) && !isQuoteResolvable(quote)) return null;

  const quotePart = buildQuotePart(quote, { hasCurrentText: userContent !== '' });
  const userMessage = `${quotePart}${userContent}`;

  const dynamicCtx = buildDynamicCtx(attachments, quote);
  return dynamicCtx ? `${dynamicCtx}${userMessage}` : userMessage;
}

/** 判断消息是否为空：无文本/语音/附件。 */
function isEmptyMessage(
  userContent: string,
  attachments: readonly Attachment[] | undefined,
): boolean {
  if (userContent) return false;
  return !attachments || attachments.length === 0;
}

/** Layer 1: 用户文本内容 + 语音转录 + 附件类型标签（媒体路径由 buildDynamicCtx 提供） */
function buildUserContent(text: string, attachments: readonly Attachment[]): string {
  const parts: string[] = [];

  const body = (text ?? '').trim();
  if (body) parts.push(body);

  for (const att of attachments) {
    if (att.kind !== 'voice' || !att.transcript) continue;
    const durationTag = att.seconds ? ` (${att.seconds}s)` : '';
    parts.push(`[Voice message${durationTag}] ${att.transcript}`);
  }

  // 附件类型标签（媒体路径由 buildDynamicCtx 提供，这里只提示「带了什么」）
  const tags = buildAttachmentTags(attachments);
  if (tags) parts.push(tags);

  return parts.join('\n');
}

/** Layer 3: 媒体元数据上下文（本地路径 + 语音 ASR + 引用附件） */
function buildDynamicCtx(attachments: readonly Attachment[], quote?: Quote): string {
  const lines: string[] = [];
  const voices = attachments.filter(att => att.kind === 'voice');

  for (const att of attachments) {
    if (att.kind === 'voice') continue;
    lines.push(`- ${renderMediaLine(att.kind, att.filename, att.localPath, att.url, att.size)}`);
  }

  // 语音：有转录文本才带文本，否则只带链接（纯文本模型无法消费音频）
  if (voices.length > 0) {
    const transcripts = voices.map(att => att.transcript).filter((t): t is string => Boolean(t));
    if (transcripts.length > 0) {
      lines.push(`- ASR: ${transcripts.join(' | ')}`);
    } else {
      const urls = voices.map(att => att.url).filter((u): u is string => Boolean(u));
      if (urls.length > 0) lines.push(`- Voice: ${urls.join(', ')}`);
    }
  }

  // 引用消息的附件（独立于当前消息媒体，不受上一步为空影响）
  lines.push(...quoteAttachmentLines(quote));

  return lines.length > 0 ? lines.join('\n') + '\n\n' : '';
}

/**
 * 附件类型标签（Layer 1 用户消息主体里的轻量提示）。
 * 只标注「带了什么类型的附件」，去重；媒体本地路径在 buildDynamicCtx 提供。
 */
function buildAttachmentTags(attachments: readonly Attachment[]): string {
  const labels: Record<string, string> = {
    image: '[图片]',
    video: '[视频]',
    file: '[文件]',
  };

  const seen = new Set<string>();
  const tags: string[] = [];

  for (const att of attachments) {
    if (att.kind === 'voice' || seen.has(att.kind)) continue;
    seen.add(att.kind);
    const label = labels[att.kind];
    if (label) tags.push(label);
  }

  return tags.join(' ');
}