/** 功能层消费的中性会话事件；宿主事件词表只在适配层出现。 */

export interface TurnEndReason {
  kind?: string;
  error?: { message?: string; code?: string };
}

export interface MessageContentBlock {
  type: string;
  text?: string;
  attachment?: {
    attachmentId?: unknown;
    mediaType?: unknown;
  };
  offloaded?: boolean;
  /** 宿主层已经读好的图片；功能层只认它，不再回读附件服务。 */
  image?: { mediaType: string; bytes: Uint8Array };
}

export interface SessionUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
}

interface EventMeta {
  seq?: number;
  /** Unix epoch 毫秒（进度展示用；可能缺省） */
  time?: number;
}

export interface UserMessageEvent extends EventMeta {
  kind: 'user-message';
  text: string;
  append: boolean;
}

export interface AssistantMessageEvent extends EventMeta {
  kind: 'assistant-message';
  content: MessageContentBlock[];
  usage?: SessionUsage;
}

export interface ToolCallEvent extends EventMeta {
  kind: 'tool-call';
  callId: string;
  name: string;
  arguments: string;
}

export interface ToolResultEvent extends EventMeta {
  kind: 'tool-result';
  callId: string;
  error?: { name: string; code: string };
  raw: Record<string, unknown>;
}

export interface TurnStartEvent extends EventMeta {
  kind: 'turn-start';
}

export interface TurnEndEvent extends EventMeta {
  kind: 'turn-end';
  reason: TurnEndReason;
}

export interface StepStartEvent extends EventMeta {
  kind: 'step-start';
  step?: number;
}

export interface RequestContextEvent extends EventMeta {
  kind: 'request-context';
  contextWindow?: number;
  provider?: string;
  model?: string;
}

/** 重试只用于计数：重试次数以宿主实际行为为准，不能按配置里的配额猜。 */
export interface RetryEvent extends EventMeta {
  kind: 'retry';
  retry: number;
  maxRetries?: number;
  provider: string;
  delayMs?: number;
  failure?: { code: string; message: string };
}

export interface RetryStartedEvent extends EventMeta {
  kind: 'retry-started';
}

export interface InboxSplicedEvent extends EventMeta {
  kind: 'inbox-spliced';
}

export interface SessionTitleEvent extends EventMeta {
  kind: 'session-title';
  title: string;
}

/** 功能层不关心的事件，只保留顺序与时间。 */
export interface OtherEvent extends EventMeta {
  kind: 'other';
}

export type SessionEvent =
  | UserMessageEvent
  | AssistantMessageEvent
  | ToolCallEvent
  | ToolResultEvent
  | TurnStartEvent
  | TurnEndEvent
  | StepStartEvent
  | RequestContextEvent
  | RetryEvent
  | RetryStartedEvent
  | InboxSplicedEvent
  | SessionTitleEvent
  | OtherEvent;

export type OutboundEvent =
  | AssistantMessageEvent
  | ToolCallEvent
  | ToolResultEvent
  | TurnEndEvent
  | RetryEvent;

export function extractTurnError(reason: TurnEndReason): { code: string; message: string } | undefined {
  if (reason.kind !== 'error') return undefined;
  return {
    code: reason.error?.code ?? 'UNKNOWN',
    message: reason.error?.message ?? 'unknown error',
  };
}
