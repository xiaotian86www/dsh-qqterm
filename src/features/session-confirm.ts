/**
 * SessionConfirmChannel — 「重置会话」的二次确认卡片。
 *
 * `/clear`、`/clear all` 在有会话时会停掉它，误触代价高。
 * 命令层不直接执行，而是把动作包成闭包交给这里：先发一张确认卡，点「确认」
 * 才执行闭包，点「取消」什么都不做。卡片不过期（`/clear` 什么时候确认都成立），
 * 发新命令 / 会话被释放都会作废旧卡片。卡片投递与点击配对在 Ask 里。
 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { Logger } from '../types.ts';
import { errorMessage } from '../shared/utils.ts';
import type { ChannelSender } from '../transport/send.ts';
import type { Ask } from '../transport/ask.ts';
import { callbackButton } from './button-utils.ts';

export type SessionConfirmAction = 'reset' | 'reset-all';

export interface SessionConfirmRequest {
  action: SessionConfirmAction;
  /** 发起确认时的当前会话 id：点按钮时会话变了就作废，避免停掉别的会话 */
  currentId?: string;
  /** 用户确认后真正执行的动作，返回回执文案 */
  run: () => Promise<string>;
}

export interface SessionConfirmManagerLike {
  currentSessionId?(): string | undefined;
}

interface PendingConfirm {
  action: SessionConfirmAction;
  currentId?: string;
  run: () => Promise<string>;
}

/**
 * 卡片正文：与审批 / 问答卡片同一骨架——加粗标题（是什么）+ 空行 +
 * 一句正文（会发生什么）+ 空行 + 引用块（怎么操作）。
 *
 * 标题不用 markdown 标题：QQ 端 `###` 会放大字号，整条消息更像模型正文。
 * 两种范围各给一句后果：停当前还是停全部。
 */
function confirmText(action: SessionConfirmAction): string {
  const [title, body] = action === 'reset-all'
    ? ['**⚠️ 确认重置全部会话**', '全部会话都会停止。']
    : ['**⚠️ 确认重置会话**', '当前会话会停止。'];
  return [title, '', body, '', '> 👇 点「确认」继续'].join('\n');
}

/** 两个按钮：确认 / 取消；请求 id 由 Ask 注入 */
export function buildConfirmKeyboard(): InlineKeyboard {
  const confirm = callbackButton({
    id: 'confirm-yes',
    label: '✅ 确认',
    visitedLabel: '✓ 已确认',
    data: { t: 'confirm', d: 'yes' },
  });
  const cancel = callbackButton({
    id: 'confirm-no',
    label: '❌ 取消',
    visitedLabel: '✓ 已取消',
    style: 0,
    data: { t: 'confirm', d: 'no' },
  });
  return { content: { rows: [{ buttons: [confirm, cancel] }] } };
}

export class SessionConfirmChannel {
  /** 同一聊天只留最新一张卡：发新卡即作废旧卡 */
  private pending?: PendingConfirm;
  private readonly manager: SessionConfirmManagerLike;
  private readonly ask: Ask;
  private readonly sender: ChannelSender;
  private readonly logger: Logger;

  public constructor(
    manager: SessionConfirmManagerLike,
    ask: Ask,
    sender: ChannelSender,
    logger: Logger,
  ) {
    this.manager = manager;
    this.ask = ask;
    this.sender = sender;
    this.logger = logger;
  }

  /**
   * 发确认卡。
   *
   * @returns true = 卡片已交给发送链（含排队）、等待点击；false = 平台判死，
   *          调用方应放弃本次动作（失败不能退回「直接执行」：那等于没有二次确认）。
   */
  public async offer(request: SessionConfirmRequest): Promise<boolean> {
    this.cancelPending();
    const entry: PendingConfirm = {
      action: request.action,
      ...(request.currentId === undefined ? {} : { currentId: request.currentId }),
      run: request.run,
    };
    let settle!: (accepted: boolean) => void;
    const dispatched = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    void this.ask.ask({
      kind: 'confirm',
      content: {
        kind: 'card',
        markdown: confirmText(request.action),
        keyboard: buildConfirmKeyboard(),
      },
      timeoutMs: 0,
      onDispatch: (result) => {
        if (result.accepted) {
          this.pending = entry;
          settle(true);
          return;
        }
        this.logger.warn(`qqterm: session confirm send failed: undelivered (${result.reason})`);
        settle(false);
      },
    }).then((response) => {
      // 旧卡被新命令作废 / 会话释放：终态已由那条路径处理
      if (this.pending !== entry) return;
      this.pending = undefined;
      if (response.state !== 'answered' || response.answer.kind !== 'confirm') return;
      if (response.answer.decision === 'no') {
        void this.reply('✅ 已取消');
        return;
      }
      void this.execute(entry);
    });
    return dispatched;
  }

  /** 会话释放 / 渠道回退 / 卸载：清掉待确认状态 */
  public cancelPending(): void {
    this.pending = undefined;
    this.ask.cancelKind('confirm');
  }

  private async execute(pending: PendingConfirm): Promise<void> {
    // 卡片发出后会话变了（例如 Web 端切了会话）：别把新会话停掉
    const currentId = this.manager.currentSessionId?.();
    if (pending.currentId !== undefined && currentId !== pending.currentId) {
      await this.reply('⚠️ 当前会话已变化，重新发一次命令。');
      return;
    }
    try {
      await this.reply(await pending.run());
    } catch (err) {
      const message = errorMessage(err);
      this.logger.error(`qqterm: session confirm action failed: ${message}`);
      await this.reply(`❌ 操作失败: ${message}`);
    }
  }

  private reply(text: string): Promise<void> {
    return this.sender
      .send(undefined, { kind: 'text', markdown: text })
      .then(() => {})
      .catch((err: unknown) => {
        this.logger.error(`qqterm: session confirm reply failed: ${errorMessage(err)}`);
      });
  }
}
