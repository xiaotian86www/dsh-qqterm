/** 宿主会话事件 → 功能层中性事件。未知事件只保留顺序与时间。 */
import type {
  MessageContentBlock,
  SessionEvent,
  SessionUsage,
  TurnEndReason,
} from '../features/events.ts';

type Raw = Record<string, unknown>;

/** 宿主会话日志/事件流的原始形状，只在本层出现。 */
export interface RawSessionEvent {
  type: string;
  data: Record<string, unknown>;
  [key: string]: unknown;
}

function objectOf(value: unknown): Raw | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Raw
    : undefined;
}

function meta(raw: Raw): { seq?: number; time?: number } {
  return {
    ...(typeof raw.seq === 'number' ? { seq: raw.seq } : {}),
    ...(typeof raw.time === 'number' ? { time: raw.time } : {}),
  };
}

function messageOf(raw: Raw, data: Raw): Raw | undefined {
  return objectOf(data.message) ?? objectOf(raw.message);
}

function messageText(message: Raw | undefined): string {
  const content = message?.content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const rawBlock of content) {
    const block = objectOf(rawBlock);
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

function usageOf(raw: unknown): SessionUsage | undefined {
  const usage = objectOf(raw);
  if (usage === undefined) return undefined;
  const result: SessionUsage = {};
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens'] as const) {
    const value = usage[key];
    if (typeof value === 'number') result[key] = value;
  }
  return result;
}

function failureOf(raw: unknown): { code: string; message: string } | undefined {
  const failure = objectOf(raw);
  if (failure === undefined) return undefined;
  if (typeof failure.code !== 'string' && typeof failure.message !== 'string') return undefined;
  return {
    code: typeof failure.code === 'string' ? failure.code : 'UNKNOWN',
    message: typeof failure.message === 'string' ? failure.message : '',
  };
}

export function toSessionEvent(raw: Raw): SessionEvent {
  const data = objectOf(raw.data) ?? {};
  const base = meta(raw);
  const type = typeof raw.type === 'string' ? raw.type : '';

  switch (type) {
    case 'user/message': {
      const message = messageOf(raw, data);
      return {
        ...base,
        kind: 'user-message',
        text: messageText(message),
        append: raw.surfaceOp === 'append' || data.surfaceOp === 'append',
      };
    }

    case 'assistant/message': {
      const message = messageOf(raw, data);
      const content = message?.content;
      if (!Array.isArray(content)) return { ...base, kind: 'other' };
      const usage = usageOf(data.usage);
      return {
        ...base,
        kind: 'assistant-message',
        content: content as MessageContentBlock[],
        ...(usage === undefined ? {} : { usage }),
      };
    }

    case 'tool/call': {
      const callId = data.callId;
      const name = data.name;
      if (typeof callId !== 'string' || callId === '' || typeof name !== 'string' || name === '') {
        return { ...base, kind: 'other' };
      }
      return {
        ...base,
        kind: 'tool-call',
        callId,
        name,
        arguments: typeof data.arguments === 'string' ? data.arguments : '',
      };
    }

    case 'tool/result': {
      const message = objectOf(data.message);
      const source = objectOf(message?.source);
      const callId = source?.callId ?? data.callId;
      if (typeof callId !== 'string' || callId === '') return { ...base, kind: 'other' };
      const error = objectOf(data.error);
      const validError = error !== undefined
        && typeof error.name === 'string'
        && typeof error.code === 'string';
      return {
        ...base,
        kind: 'tool-result',
        callId,
        ...(validError ? { error: { name: error.name as string, code: error.code as string } } : {}),
        raw: data,
      };
    }

    case 'turn/start':
      return { ...base, kind: 'turn-start' };

    case 'turn/end': {
      const reason = objectOf(data.reason) as TurnEndReason | undefined;
      return { ...base, kind: 'turn-end', reason: reason ?? {} };
    }

    case 'step/start':
      return {
        ...base,
        kind: 'step-start',
        ...(typeof data.step === 'number' ? { step: data.step } : {}),
      };

    case 'request/context':
      return {
        ...base,
        kind: 'request-context',
        ...(typeof data.contextWindow === 'number' ? { contextWindow: data.contextWindow } : {}),
        ...(typeof data.provider === 'string' ? { provider: data.provider } : {}),
        ...(typeof data.model === 'string' ? { model: data.model } : {}),
      };

    case 'llm/retry': {
      const retry = data.retry;
      if (typeof retry !== 'number' || retry <= 0) return { ...base, kind: 'other' };
      const failure = failureOf(data.failure);
      return {
        ...base,
        kind: 'retry',
        retry,
        ...(typeof data.maxRetries === 'number' ? { maxRetries: data.maxRetries } : {}),
        provider: typeof data.provider === 'string' ? data.provider : '',
        ...(typeof data.delayMs === 'number' ? { delayMs: data.delayMs } : {}),
        ...(failure === undefined ? {} : { failure }),
      };
    }

    case 'llm/retry-started':
      return { ...base, kind: 'retry-started' };

    case 'agent/inbox/spliced':
      return { ...base, kind: 'inbox-spliced' };

    case 'session/title':
      return {
        ...base,
        kind: 'session-title',
        title: typeof data.title === 'string' ? data.title : '',
      };

    default:
      return { ...base, kind: 'other' };
  }
}
