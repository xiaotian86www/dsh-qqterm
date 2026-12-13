// 交互门面：卡片提问的注册、配对、超时与终态都在这里；功能层只拿 AskResponse，不持句柄。
// 请求 id 由这里生成并塞进按钮 data，点击事件按 id 找回请求——不再由每个通道各解析一遍。
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { Logger } from '../types.ts';
import { errorMessage } from '../shared/utils.ts';
import type { Ask, AskAnswer, AskContent, AskKind, AskRequest, AskResponse } from '../ports/ask.ts';
import type { Send, SendResult } from '../ports/send.ts';

export type { Ask, AskAnswer, AskContent, AskKind, AskRequest, AskResponse } from '../ports/ask.ts';

export interface CreateAskOptions {
  readonly send: Send;
  readonly logger: Logger;
  /** 点击者必须是绑定用户；identity 最终归平台适配器，这里再复核一次 */
  readonly isOwner: (clicker: string | undefined) => boolean;
}

interface PendingAsk {
  readonly id: string;
  readonly kind: AskKind;
  readonly sessionId?: string;
  readonly request: AskRequest;
  readonly content: AskContent;
  readonly slot: string;
  resolve(response: AskResponse): void;
  timer?: ReturnType<typeof setTimeout>;
}

function slotOf(request: AskRequest): string {
  return `${request.sessionId ?? '-'}:${request.kind}`;
}

function answerOf(pending: PendingAsk, data: { t?: unknown; d?: unknown; i?: unknown }): AskAnswer | undefined {
  if (data.t !== pending.kind) return undefined;
  if (pending.kind === 'question') {
    const index = typeof data.i === 'number' ? data.i : Number.NaN;
    const choice = pending.request.choices?.[index];
    return choice === undefined ? undefined : { kind: 'question', selected: [choice] };
  }
  const decision = data.d;
  if (pending.kind === 'approval') {
    return decision === 'allow' || decision === 'deny' ? { kind: 'approval', decision } : undefined;
  }
  if (pending.kind === 'confirm') {
    return decision === 'yes' || decision === 'no' ? { kind: 'confirm', decision } : undefined;
  }
  return decision === 'resend' || decision === 'discard' ? { kind: 'retry', decision } : undefined;
}

function parseButton(raw: string): { a?: unknown; t?: unknown; d?: unknown; i?: unknown } | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object') return undefined;
    return parsed as { a?: unknown; t?: unknown; d?: unknown; i?: unknown };
  } catch {
    return undefined;
  }
}

/** 把请求 id 写进每个回调按钮的 data：点击时只靠它配对 */
function withRequestId(keyboard: InlineKeyboard | undefined, id: string): InlineKeyboard | undefined {
  if (keyboard === undefined) return undefined;
  const rows = keyboard.content?.rows ?? [];
  const next = rows.map((row) => ({
    ...row,
    buttons: row.buttons.map((button) => {
      const data = (button.action as { data?: unknown } | undefined)?.data;
      if (typeof data !== 'string') return button;
      const parsed = parseButton(data);
      if (parsed === undefined) return button;
      const action = { ...(button.action as object), data: JSON.stringify({ ...parsed, a: id }) } as typeof button.action;
      return { ...button, action };
    }),
  }));
  return { ...keyboard, content: { ...keyboard.content, rows: next } };
}

export function createAsk(options: CreateAskOptions): Ask {
  const { send, logger, isOwner } = options;
  const byId = new Map<string, PendingAsk>();
  const bySlot = new Map<string, PendingAsk>();
  let seq = 0;

  const settle = (pending: PendingAsk, response: AskResponse): void => {
    if (byId.get(pending.id) !== pending) return;
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    byId.delete(pending.id);
    bySlot.delete(pending.slot);
    pending.resolve(response);
  };

  const cancelWhere = (predicate: (pending: PendingAsk) => boolean): void => {
    for (const pending of [...byId.values()]) {
      if (predicate(pending)) settle(pending, { state: 'cancelled' });
    }
  };

  const dispatch = async (pending: PendingAsk): Promise<void> => {
    let result: SendResult;
    try {
      result = await send.text(
        pending.sessionId,
        pending.content.markdown,
        pending.content.keyboard,
        pending.request.ttlMs,
      );
    } catch (err) {
      logger.warn(`qqterm: ask send failed kind=${pending.kind}: ${errorMessage(err)}`);
      pending.request.onDispatch?.({ accepted: false, reason: 'transient' });
      settle(pending, { state: 'dropped', reason: 'transient' });
      return;
    }
    pending.request.onDispatch?.(result);
    if (!result.accepted) settle(pending, { state: 'dropped', reason: result.reason });
  };

  return {
    ask: (request) => {
      const slot = slotOf(request);
      const previous = bySlot.get(slot);
      if (previous !== undefined) settle(previous, { state: 'cancelled' });

      seq += 1;
      const id = `a${Date.now().toString(36)}${seq.toString(36)}`;
      const content: AskContent = {
        markdown: request.content.markdown,
        ...(request.content.keyboard === undefined
          ? {}
          : { keyboard: withRequestId(request.content.keyboard, id)! }),
      };
      let resolve!: (response: AskResponse) => void;
      const answer = new Promise<AskResponse>((r) => {
        resolve = r;
      });
      const pending: PendingAsk = {
        id,
        kind: request.kind,
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        request,
        content,
        slot,
        resolve,
      };
      byId.set(id, pending);
      bySlot.set(slot, pending);
      if (request.timeoutMs !== undefined && request.timeoutMs > 0) {
        pending.timer = setTimeout(() => settle(pending, { state: 'timeout' }), request.timeoutMs);
        pending.timer.unref?.();
      }
      void dispatch(pending);
      return answer;
    },

    handleButton: (raw, clicker) => {
      if (!isOwner(clicker)) return false;
      const data = parseButton(raw);
      if (data === undefined || typeof data.a !== 'string') return false;
      const pending = byId.get(data.a);
      if (pending === undefined) return false;
      const answer = answerOf(pending, data);
      if (answer === undefined) {
        logger.warn(`qqterm: ask button ignored kind=${pending.kind}`);
        return false;
      }
      settle(pending, { state: 'answered', answer });
      return true;
    },

    answerText: (sessionId, text) => {
      const pending = [...byId.values()].find((item) => item.kind === 'question'
        && item.sessionId === sessionId);
      if (pending === undefined || pending.request.readText === undefined) return false;
      const answer = pending.request.readText(text);
      if (answer === undefined) return false;
      settle(pending, { state: 'answered', answer });
      return true;
    },

    replay: async (sessionId, kind) => {
      const pending = bySlot.get(`${sessionId}:${kind}`);
      if (pending === undefined) return 'absent';
      const result = await send.text(
        pending.sessionId,
        pending.content.markdown,
        pending.content.keyboard,
        pending.request.ttlMs,
      );
      if (!result.accepted) throw new Error(`undelivered (${result.reason})`);
      return 'sent';
    },

    cancel: (sessionId) => {
      cancelWhere((pending) => pending.sessionId === sessionId);
    },

    cancelKind: (kind) => {
      cancelWhere((pending) => pending.kind === kind);
    },

    dispose: () => {
      cancelWhere(() => true);
    },
  };
}
