/** dsh session/event → 强类型事件；未知类型或关键字段缺失时返回 undefined。 */

export interface RawSessionEvent {
  type: string;
  data: Record<string, unknown>;
}

/** 功能层收到事件前的宿主侧转换：只补内容，不改事件语义。 */
export type SessionEventPreparer = (event: RawSessionEvent) => Promise<RawSessionEvent>;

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

export interface MessageEvent {
  type: 'assistant/message';
  content: MessageContentBlock[];
}

export interface ToolCallEvent {
  type: 'tool/call';
  callId: string;
  name: string;
  arguments: string;
}

export interface ToolResultEvent {
  type: 'tool/result';
  callId: string;
  error?: { name: string; code: string };
  raw: Record<string, unknown>;
}

export interface TurnEndEvent {
  type: 'turn/end';
  reason: TurnEndReason;
}

/** llm/retry 只用于计数：重试次数以宿主实际行为为准，不能按配置里的配额猜。 */
export interface RetryEvent {
  type: 'llm/retry';
  retry: number;
  maxRetries?: number;
  provider: string;
  delayMs?: number;
  failure?: { code: string; message: string };
}

export interface PresentedFileRef {
  path: string;
  description?: string;
}

export interface DeliverablesPresentedEvent {
  type: 'deliverables/presented';
  turn: number;
  callId: string;
  files: PresentedFileRef[];
}

export type OutboundEvent =
  | MessageEvent
  | ToolCallEvent
  | ToolResultEvent
  | TurnEndEvent
  | RetryEvent
  | DeliverablesPresentedEvent;

function parseRetryFailure(raw: unknown): { code: string; message: string } | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { code, message } = raw as { code?: unknown; message?: unknown };
  if (typeof code !== 'string' && typeof message !== 'string') return undefined;
  return {
    code: typeof code === 'string' ? code : 'UNKNOWN',
    message: typeof message === 'string' ? message : '',
  };
}

export function parseEvent(raw: RawSessionEvent): OutboundEvent | undefined {
  switch (raw.type) {
    case 'assistant/message': {
      const message = (raw.data as { message?: { content?: MessageContentBlock[] } }).message;
      if (message === undefined || !Array.isArray(message.content)) return undefined;
      return { type: 'assistant/message', content: message.content };
    }

    case 'tool/call': {
      const data = raw.data as { callId?: string; name?: string; arguments?: string };
      if (!data.callId || !data.name) return undefined;
      return { type: 'tool/call', callId: data.callId, name: data.name, arguments: data.arguments ?? '' };
    }

    case 'tool/result': {
      const data = raw.data as { message?: { source?: { callId?: string } }; error?: { name: string; code: string } };
      const callId = data.message?.source?.callId;
      if (!callId) return undefined;
      return { type: 'tool/result', callId, error: data.error, raw: raw.data };
    }

    case 'turn/end': {
      const reason = (raw.data as { reason?: TurnEndReason }).reason ?? {};
      return { type: 'turn/end', reason };
    }

    case 'llm/retry': {
      const data = raw.data as {
        retry?: unknown;
        maxRetries?: unknown;
        provider?: unknown;
        delayMs?: unknown;
        failure?: unknown;
      };
      if (typeof data.retry !== 'number' || data.retry <= 0) return undefined;
      const failure = parseRetryFailure(data.failure);
      return {
        type: 'llm/retry',
        retry: data.retry,
        ...(typeof data.maxRetries === 'number' ? { maxRetries: data.maxRetries } : {}),
        provider: typeof data.provider === 'string' ? data.provider : '',
        ...(typeof data.delayMs === 'number' ? { delayMs: data.delayMs } : {}),
        ...(failure !== undefined ? { failure } : {}),
      };
    }

    case 'deliverables/presented': {
      const data = raw.data as { turn?: unknown; callId?: unknown; files?: unknown };
      if (typeof data.turn !== 'number' || typeof data.callId !== 'string' || !data.callId) return undefined;
      if (!Array.isArray(data.files) || data.files.length === 0) return undefined;
      const files: PresentedFileRef[] = [];
      for (const file of data.files) {
        if (file === null || typeof file !== 'object' || Array.isArray(file)) return undefined;
        const { path, description } = file as { path?: unknown; description?: unknown };
        if (typeof path !== 'string' || !path) return undefined;
        if (description !== undefined && typeof description !== 'string') return undefined;
        files.push(description === undefined ? { path } : { path, description });
      }
      return { type: 'deliverables/presented', turn: data.turn, callId: data.callId, files };
    }

    default:
      return undefined;
  }
}

export function extractTurnError(reason: TurnEndReason): { code: string; message: string } | undefined {
  if (reason.kind !== 'error') return undefined;
  return {
    code: reason.error?.code ?? 'UNKNOWN',
    message: reason.error?.message ?? 'unknown error',
  };
}
