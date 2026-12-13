// 交互门面：卡片的注册、配对、文本解析、超时与终态都在这里；功能层只拿 AskResponse。
// 请求 id 由这里生成并塞进按钮 data，点击事件按 id 找回提问——不由每个通道各解析一遍。
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { Logger } from '../types.ts';
import { errorMessage } from '../shared/utils.ts';
import type { Ask, AskAnswer, AskOption, AskResponse } from '../ports.ts';
import type { SendResult } from '../ports.ts';

export type { Ask, AskAnswer, AskOption, AskResponse, AskResponse as AskResult } from '../ports.ts';

/** 卡片发送能力：Ask 专用，公共 Send 契约里没有 keyboard。 */
export type SendCard = (
  sessionId: string | undefined,
  markdown: string,
  keyboard: InlineKeyboard | undefined,
  ttlMs?: number,
) => Promise<SendResult>;

export interface CreateAskOptions {
  readonly sendCard: SendCard;
  readonly logger: Logger;
  /** 点击者必须是绑定用户；identity 最终归平台适配器，这里再复核一次 */
  readonly isOwner: (clicker: string | undefined) => boolean;
}

interface PendingAsk {
  readonly id: string;
  readonly sessionId?: string;
  readonly slot: string;
  readonly markdown: string;
  readonly keyboard?: InlineKeyboard;
  readonly options: readonly AskOption[];
  readonly multiSelect: boolean;
  readonly ttlMs?: number;
  readonly onDispatch?: (result: SendResult) => void;
  resolve(response: AskResponse): void;
  timer?: ReturnType<typeof setTimeout>;
}

/** QQ 按钮 label 有长度限制，超长截断（正文保留完整文本；按钮越窄能显示的字越少） */
const BUTTON_LABEL_MAX = 10;

function buttonLabel(text: string): string {
  const s = text.trim();
  return s.length > BUTTON_LABEL_MAX ? s.slice(0, BUTTON_LABEL_MAX - 1) + '…' : s;
}

function parseButton(raw: string): { a?: unknown; i?: unknown } | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object') return undefined;
    return parsed as { a?: unknown; i?: unknown };
  } catch {
    return undefined;
  }
}

/** 把请求 id 与选项下标写进按钮 data：点击时只靠它配对 */
function buildKeyboard(options: readonly AskOption[], id: string): InlineKeyboard {
  const rows: InlineKeyboard['content']['rows'] = options.map((option, index) => ({
    buttons: [{
      id: `ask-${index}`,
      render_data: {
        label: buttonLabel(option.label),
        visited_label: option.visitedLabel ?? '✓ 已选',
        style: option.danger === true ? 0 : 1,
      },
      action: {
        type: 1,
        permission: { type: 2 },
        click_limit: 1,
        data: JSON.stringify({ a: id, i: index }),
      },
    }],
  }));
  return { content: { rows } };
}

const NUMBER_LIST = /^[0-9０-９]+(?:[\s,，、;；/]+[0-9０-９]+)*$/;

function parseText(pending: PendingAsk, text: string): AskAnswer | undefined {
  const content = text.trim();
  if (content === '') return undefined;

  const options = pending.options;
  if (options.length === 0) return { values: [], custom: content };

  // 带选项时只认编号或完整 label；认不出就继续等，避免一句无关文本把审批结算掉。
  const normalized = content.toLowerCase();
  const labels = options.filter((option) => option.label.trim().toLowerCase() === normalized);
  if (labels.length > 0) return { values: labels.map((option) => option.value) };

  if (NUMBER_LIST.test(content)) {
    const numbers = content
      .split(/[\s,，、;；/]+/)
      .map((part) => Number(part.replace(/[０-９]/g, (char) => String(char.charCodeAt(0) - 0xff10))));
    if (!pending.multiSelect && numbers.length > 1) return undefined;
    const values = numbers.map((number) => options[number - 1]?.value);
    if (values.some((value) => value === undefined)) return undefined;
    return { values: [...new Set(values as string[])] };
  }

  return undefined;
}

export function createAsk(options: CreateAskOptions): Ask {
  const { sendCard, logger, isOwner } = options;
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
      result = await sendCard(pending.sessionId, pending.markdown, pending.keyboard, pending.ttlMs);
    } catch (err) {
      logger.warn(`qqterm: ask send failed sessionId=${pending.sessionId ?? '-'}: ${errorMessage(err)}`);
      pending.onDispatch?.({ accepted: false, reason: 'transient' });
      settle(pending, { state: 'dropped', reason: 'transient' });
      return;
    }
    pending.onDispatch?.(result);
    if (!result.accepted) settle(pending, { state: 'dropped', reason: result.reason });
  };

  return {
    ask: (sessionId, markdown, options, multiSelect, onDispatch, ttlMs) => {
      const list = options ?? [];
      const slot = sessionId ?? '';
      const previous = bySlot.get(slot);
      if (previous !== undefined) settle(previous, { state: 'cancelled' });

      seq += 1;
      const id = `a${Date.now().toString(36)}${seq.toString(36)}`;
      let resolve!: (response: AskResponse) => void;
      const answer = new Promise<AskResponse>((r) => {
        resolve = r;
      });
      const pending: PendingAsk = {
        id,
        ...(sessionId === undefined ? {} : { sessionId }),
        slot,
        markdown,
        ...(list.length === 0 || multiSelect ? {} : { keyboard: buildKeyboard(list, id) }),
        options: list,
        multiSelect,
        ...(ttlMs === undefined ? {} : { ttlMs }),
        ...(onDispatch === undefined ? {} : { onDispatch }),
        resolve,
      };
      byId.set(id, pending);
      bySlot.set(slot, pending);
      if (ttlMs !== undefined && ttlMs > 0) {
        pending.timer = setTimeout(() => settle(pending, { state: 'timeout' }), ttlMs);
        pending.timer.unref?.();
      }
      void dispatch(pending);
      return answer;
    },

    handleButton: (raw, clicker) => {
      if (!isOwner(clicker)) return false;
      const data = parseButton(raw);
      if (data === undefined || typeof data.a !== 'string' || typeof data.i !== 'number') return false;
      const pending = byId.get(data.a);
      if (pending === undefined) return false;
      const option = pending.options[data.i];
      if (option === undefined) return false;
      settle(pending, { state: 'answered', answer: { values: [option.value] } });
      return true;
    },

    answerText: (sessionId, text) => {
      const pending = bySlot.get(sessionId);
      if (pending === undefined) return false;
      const answer = parseText(pending, text);
      if (answer === undefined) return false;
      settle(pending, { state: 'answered', answer });
      return true;
    },

    replay: async (sessionId) => {
      const pending = bySlot.get(sessionId);
      if (pending === undefined) return 'absent';
      const result = await sendCard(pending.sessionId, pending.markdown, pending.keyboard, pending.ttlMs);
      if (!result.accepted) throw new Error(`undelivered (${result.reason})`);
      return 'sent';
    },

    cancel: (sessionId) => {
      const slot = sessionId ?? '';
      const pending = bySlot.get(slot);
      if (pending !== undefined) settle(pending, { state: 'cancelled' });
    },

    dispose: () => {
      cancelWhere(() => true);
    },
  };
}
