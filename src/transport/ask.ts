// 交互门面：卡片提问的注册、配对、超时与终态都在这里；功能层只拿 AskResponse，不持句柄。
// 请求 id 由这里生成并塞进按钮 data，点击事件按 id 找回请求——不再由每个通道各解析一遍。
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { Logger } from '../types.ts';
import { errorMessage } from '../shared/utils.ts';
import type { DropReason, SendResult } from './delivery.ts';
import type { Origin, Send } from './send.ts';

export type AskKind = 'approval' | 'question' | 'confirm' | 'retry';

/** 答案按 kind 闭合：审批、确认、重试是决策，提问是选中的选项 */
export type AskAnswer =
  | { readonly kind: 'approval'; readonly decision: 'allow' | 'deny' }
  | { readonly kind: 'question'; readonly selected: readonly string[]; readonly custom?: string }
  | { readonly kind: 'confirm'; readonly decision: 'yes' | 'no' }
  | { readonly kind: 'retry'; readonly decision: 'resend' | 'discard' };

export type AskResponse =
  | { readonly state: 'answered'; readonly answer: AskAnswer }
  | { readonly state: 'dropped'; readonly reason: DropReason }
  | { readonly state: 'timeout' }
  | { readonly state: 'cancelled' };

/** 提问可以没有按钮（等用户直接回复），所以内容与 Send 一样分正文与卡片 */
export type AskContent =
  | { readonly kind: 'text'; readonly markdown: string }
  | { readonly kind: 'card'; readonly markdown: string; readonly keyboard: InlineKeyboard };

export interface AskRequest {
  readonly kind: AskKind;
  readonly origin?: Origin;
  readonly content: AskContent;
  /** 卡片的有效期；超时之后到达的卡片没有意义，调用方通常传与 timeoutMs 相同的值 */
  readonly ttlMs?: number;
  /** 不填表示不会自动超时（审批、确认、重发询问都要一直能点） */
  readonly timeoutMs?: number;
  /** 提问的选项标签，与键盘按钮顺序一致；按钮 label 会被截断，答案要完整文本 */
  readonly choices?: readonly string[];
  /** 直接回复的文本翻译成答案；缺省表示只能点按钮 */
  readonly readText?: (text: string) => AskAnswer | undefined;
  /** 发出去了没有：卡片被拒时早于结果给出，调用方据此决定还要不要继续等 */
  readonly onDispatch?: (result: SendResult) => void;
}

export interface Ask {
  ask(request: AskRequest): Promise<AskResponse>;
  /** 点击：按 button_data 里的 a 找回请求；返回是否消费这次点击 */
  handleButton(raw: string, clicker: string | undefined): boolean;
  /** 文本作答：按会话找回正在等回答的提问；返回是否消费这条文本 */
  answerText(origin: Origin, text: string): boolean;
  /** 重发该会话挂起的那张卡（/pull）；没有挂起项时 absent */
  replay(origin: Origin, kind: AskKind): Promise<'sent' | 'absent'>;
  /** 会话回收：该会话全部挂起项都按取消结束 */
  cancel(origin: Origin): void;
  /** 卸载：只结束某类请求（重发卡、确认卡没有会话归属） */
  cancelKind(kind: AskKind): void;
  dispose(): void;
}

export interface CreateAskOptions {
  readonly send: Send;
  readonly logger: Logger;
  /** 点击者必须是绑定用户；identity 最终归平台适配器，这里再复核一次 */
  readonly isOwner: (clicker: string | undefined) => boolean;
}

interface PendingAsk {
  readonly id: string;
  readonly kind: AskKind;
  readonly origin?: Origin;
  readonly request: AskRequest;
  readonly content: AskContent;
  readonly slot: string;
  resolve(response: AskResponse): void;
  timer?: ReturnType<typeof setTimeout>;
}

function slotOf(request: AskRequest): string {
  return `${request.origin?.key ?? '-'}:${request.kind}`;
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
function withRequestId(content: AskContent, id: string): AskContent {
  if (content.kind !== 'card') return content;
  const rows = content.keyboard.content?.rows ?? [];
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
  return { ...content, keyboard: { ...content.keyboard, content: { ...content.keyboard.content, rows: next } } };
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
      result = await send.send(pending.origin, pending.content, {
        ...(pending.request.ttlMs === undefined ? {} : { ttlMs: pending.request.ttlMs }),
      });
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
      const content = withRequestId(request.content, id);
      let resolve!: (response: AskResponse) => void;
      const answer = new Promise<AskResponse>((r) => {
        resolve = r;
      });
      const pending: PendingAsk = {
        id,
        kind: request.kind,
        ...(request.origin === undefined ? {} : { origin: request.origin }),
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

    answerText: (origin, text) => {
      const pending = [...byId.values()].find((item) => item.kind === 'question'
        && item.origin?.key === origin.key);
      if (pending === undefined || pending.request.readText === undefined) return false;
      const answer = pending.request.readText(text);
      if (answer === undefined) return false;
      settle(pending, { state: 'answered', answer });
      return true;
    },

    replay: async (origin, kind) => {
      const pending = bySlot.get(`${origin.key}:${kind}`);
      if (pending === undefined) return 'absent';
      const result = await send.send(pending.origin, pending.content, {
        ...(pending.request.ttlMs === undefined ? {} : { ttlMs: pending.request.ttlMs }),
      });
      if (!result.accepted) throw new Error(`undelivered (${result.reason})`);
      return 'sent';
    },

    cancel: (origin) => {
      cancelWhere((pending) => pending.origin?.key === origin.key);
    },

    cancelKind: (kind) => {
      cancelWhere((pending) => pending.kind === kind);
    },

    dispose: () => {
      cancelWhere(() => true);
    },
  };
}
