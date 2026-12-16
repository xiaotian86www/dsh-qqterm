// 提问门面：卡片的注册、配对、文本解析、超时与终态都在投递层；功能层只拿按题的句柄。
// 请求 id 由这里生成并塞进按钮 data，点击事件按 id 找回提问——不由每个通道各解析一遍。
import type { Logger } from '../types.ts';
import { errorMessage } from '../features/shared/utils.ts';
import type { AskAnswer, AskHandle, AskOption, AskRequest, AskResponse, DropReason } from '../features/ports.ts';
import { dropText } from './delivery.ts';

export type { AskAnswer, AskOption, AskResponse, AskResponse as AskResult } from '../features/ports.ts';

/** 卡片发送能力：投递层内部共用，公共 OutboundPort 里没有 keyboard。 */
export type SendCard = (
  markdown: string,
  keyboard: unknown,
  ttlMs?: number,
  onDiscard?: (reason: DropReason) => void,
) => Promise<DropReason | undefined>;

export interface CreateAskOptions {
  readonly sendCard: SendCard;
  /** 回绝不支持文本的回答、告知回放失败；都是投递层的即时提示 */
  readonly sendText: (markdown: string) => void;
  readonly logger: Logger;
  /** 点击者必须是绑定用户；身份最终归平台适配器，这里再复核一次 */
  readonly isOwner: (clicker: string | undefined) => boolean;
}

interface PendingAsk {
  readonly id: string;
  readonly sessionId?: string;
  readonly markdown: string;
  readonly keyboard?: unknown;
  readonly options: readonly AskOption[];
  readonly multiSelect: boolean;
  readonly allowCustom: boolean;
  readonly ttlMs?: number;
  resolve(response: AskResponse): void;
  timer?: ReturnType<typeof setTimeout>;
}

/** QQ 按钮 label 有长度限制，超长截断（正文保留完整文本） */
const BUTTON_LABEL_MAX = 10;
/** 一行按钮的文字宽度（半角为单位）：约 10 个汉字；两个按钮并排时按合计宽度判断 */
const BUTTON_ROW_WIDTH = 20;
/** 一行最多两个：再多每个按钮分到的宽度会小到读不清 */
const MAX_BUTTONS_PER_ROW = 2;

/** 全角（汉字 / 假名 / 全角符号）与 emoji 占两个半角 */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|[\u{1f000}-\u{1faff}\u{2600}-\u{27bf}]/u;

function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    // 组合符号与变体选择符不占位
    if (code === 0x200d || code === 0xfe0e || code === 0xfe0f) continue;
    if (code >= 0x300 && code <= 0x36f) continue;
    width += WIDE.test(char) ? 2 : 1;
  }
  return width;
}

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

interface KeyboardButton {
  id: string;
  render_data: { label: string; visited_label: string; style: number };
  action: { type: number; permission: { type: number }; click_limit: number; data: string };
}
type KeyboardRows = Array<{ buttons: KeyboardButton[] }>;

/** 请求 id 与选项下标只写进按钮 data：点击时只靠它配对 */
function buttonOf(option: AskOption, index: number, id: string): KeyboardButton {
  return {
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
  };
}

/** 按钮按行等分宽度：两个 label 合计放得进一行才并排，否则各占一行。 */
function buildKeyboard(options: readonly AskOption[], id: string): { content: { rows: KeyboardRows } } {
  const rows: KeyboardRows = [];
  let buttons: KeyboardButton[] = [];
  let width = 0;
  for (const [index, option] of options.entries()) {
    const button = buttonOf(option, index, id);
    const labelWidth = displayWidth(button.render_data.label);
    if (buttons.length > 0
      && (buttons.length >= MAX_BUTTONS_PER_ROW || width + labelWidth > BUTTON_ROW_WIDTH)) {
      rows.push({ buttons });
      buttons = [];
      width = 0;
    }
    buttons.push(button);
    width += labelWidth;
  }
  if (buttons.length > 0) rows.push({ buttons });
  return { content: { rows } };
}

const NUMBER_LIST = /^[0-9０-９]+(?:[\s,，、;；/]+[0-9０-９]+)*$/;

function parseText(pending: PendingAsk, text: string): AskAnswer | undefined {
  const content = text.trim();
  if (content === '') return undefined;

  const options = pending.options;
  if (options.length > 0) {
    // 带选项时只认编号或完整 label；认不出就继续等，避免一句无关文本把审批结算掉。
    const normalized = content.toLowerCase();
    const labels = options.filter((option) => option.label.trim().toLowerCase() === normalized);
    if (labels.length > 0) return { values: labels.map((option) => option.value) };

    if (NUMBER_LIST.test(content)) {
      const numbers = content
        .split(/[\s,，、;；/]+/)
        .map((part) => Number(part.replace(/[０-９]/g, (char) => String(char.charCodeAt(0) - 0xff10))));
      if (!pending.multiSelect && numbers.length > 1) return undefined;
      const ordered = [...new Set(numbers)].sort((a, b) => a - b);
      const values = ordered.map((number) => options[number - 1]?.value);
      if (values.some((value) => value === undefined)) return undefined;
      return { values: values as string[] };
    }
  }

  // 认不出时是否接受自由文本由这道题自己声明；带选项也不会因此变出 custom。
  return pending.allowCustom ? { values: [], custom: content } : undefined;
}

export interface AskDelivery {
  ask(request: AskRequest): AskHandle;
  /** 点击：按 button_data 里的请求 id 找回提问；返回是否消费这次点击 */
  handleButton(raw: string, clicker: string | undefined): boolean;
  dispose(): void;
}

export function createAsk(options: CreateAskOptions): AskDelivery {
  const { sendCard, sendText, logger, isOwner } = options;
  const byId = new Map<string, PendingAsk>();
  let seq = 0;

  const settle = (pending: PendingAsk, response: AskResponse): void => {
    if (byId.get(pending.id) !== pending) return;
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    byId.delete(pending.id);
    pending.resolve(response);
  };

  const cancelWhere = (predicate: (pending: PendingAsk) => boolean): void => {
    for (const pending of [...byId.values()]) {
      if (predicate(pending)) settle(pending, { state: 'cancelled' });
    }
  };

  const settledFromDrop = (pending: PendingAsk, reason: DropReason): void => {
    settle(pending, reason === 'expired' ? { state: 'timeout' } : { state: 'not-asked' });
  };

  const dispatch = async (pending: PendingAsk): Promise<void> => {
    let dropped: DropReason | undefined;
    try {
      dropped = await sendCard(
        pending.markdown,
        pending.keyboard,
        pending.ttlMs,
        (reason) => settledFromDrop(pending, reason),
      );
    } catch (err) {
      logger.warn(`qqterm: ask send failed sessionId=${pending.sessionId ?? '-'}: ${errorMessage(err)}`);
      settle(pending, { state: 'not-asked' });
      return;
    }
    if (dropped !== undefined) settledFromDrop(pending, dropped);
  };

  const replay = (pending: PendingAsk): void => {
    void (async () => {
      let dropped: DropReason | undefined;
      try {
        dropped = await sendCard(
          pending.markdown,
          pending.keyboard,
          pending.ttlMs,
          (reason) => settledFromDrop(pending, reason),
        );
      } catch (err) {
        logger.warn(`qqterm: ask replay failed sessionId=${pending.sessionId ?? '-'}: ${errorMessage(err)}`);
        sendText('❌ 回放失败：卡片没能发出');
        return;
      }
      if (dropped !== undefined) {
        logger.warn(`qqterm: ask replay dropped sessionId=${pending.sessionId ?? '-'} reason=${dropped}`);
        sendText(`❌ 回放失败：${dropText(dropped)}`);
      }
    })();
  };

  return {
    ask: ({ sessionId, markdown, options, multiSelect = false, allowCustom, ttlMs }) => {
      const list = options ?? [];
      seq += 1;
      const id = `a${Date.now().toString(36)}${seq.toString(36)}`;
      let resolve!: (response: AskResponse) => void;
      const answer = new Promise<AskResponse>((r) => {
        resolve = r;
      });
      const pending: PendingAsk = {
        id,
        ...(sessionId === undefined ? {} : { sessionId }),
        markdown,
        ...(list.length === 0 || multiSelect ? {} : { keyboard: buildKeyboard(list, id) }),
        options: list,
        multiSelect,
        allowCustom,
        ...(ttlMs === undefined ? {} : { ttlMs }),
        resolve,
      };
      byId.set(id, pending);
      if (ttlMs !== undefined && ttlMs > 0) {
        pending.timer = setTimeout(() => settle(pending, { state: 'timeout' }), ttlMs);
        pending.timer.unref?.();
      }
      void dispatch(pending);

      return {
        response: answer,
        submit: (text) => {
          if (byId.get(id) !== pending) return false;
          const content = text.trim();
          if (content === '') return false;
          const parsed = parseText(pending, content);
          if (parsed === undefined) {
            // 只可能是这道题不允许自由文本且文本认不出：回绝这条输入，题目继续等。
            sendText('❌ 这个问题不支持文本回答');
            return true;
          }
          settle(pending, { state: 'answered', answer: parsed });
          return true;
        },
        abandon: () => {
          settle(pending, { state: 'cancelled' });
        },
        replay: () => {
          if (byId.get(id) !== pending) return;
          replay(pending);
        },
      };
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

    dispose: () => {
      cancelWhere(() => true);
    },
  };
}
