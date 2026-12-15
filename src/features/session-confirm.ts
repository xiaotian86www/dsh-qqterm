/**
 * SessionConfirmChannel — 「重置会话」的二次确认卡片。
 *
 * `/clear`、`/clear all` 在有会话时会停掉它，误触代价高。
 * 命令层不直接执行，而是把动作包成闭包交给这里：先发一张确认卡，点「确认」
 * 才执行闭包，点「取消」什么都不做。卡片不过期（`/clear` 什么时候确认都成立），
 * 发新命令 / 会话被释放都会作废旧卡片。卡片投递与点击配对在投递层。
 */
import type { Logger } from '../types.ts';
import { errorMessage } from './shared/utils.ts';
import type { AskHandle, AskOption, OutboundPort } from './ports.ts';
import type { SessionManager } from './session/session-manager.ts';

export type SessionConfirmAction = 'reset' | 'reset-all';

export interface SessionConfirmRequest {
  action: SessionConfirmAction;
  /** 发起确认时的当前会话 id：点按钮时会话变了就作废，避免停掉别的会话 */
  currentId?: string;
  /** 用户确认后真正执行的动作，返回回执文案 */
  run: () => Promise<string>;
}

interface PendingConfirm {
  action: SessionConfirmAction;
  currentId?: string;
  run: () => Promise<string>;
  handle?: AskHandle;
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
export function buildConfirmOptions(): AskOption[] {
  return [
    { label: '✅ 确认', value: 'yes', visitedLabel: '✓ 已确认' },
    { label: '❌ 取消', value: 'no', visitedLabel: '✓ 已取消', danger: true },
  ];
}

export class SessionConfirmChannel {
  /** 同一聊天只留最新一张卡：发新卡即作废旧卡 */
  private pending?: PendingConfirm;
  private readonly manager: SessionManager;
  private readonly ask: Pick<OutboundPort, 'ask'>;
  private readonly sender: Pick<OutboundPort, 'text'>;
  private readonly logger: Logger;

  public constructor(
    manager: SessionManager,
    ask: Pick<OutboundPort, 'ask'>,
    sender: Pick<OutboundPort, 'text'>,
    logger: Logger,
  ) {
    this.manager = manager;
    this.ask = ask;
    this.sender = sender;
    this.logger = logger;
  }

  /** 发确认卡；卡片没送到时回执并放弃动作（失败不能退回「直接执行」）。 */
  public offer(request: SessionConfirmRequest): void {
    this.cancelPending();
    const entry: PendingConfirm = {
      action: request.action,
      ...(request.currentId === undefined ? {} : { currentId: request.currentId }),
      run: request.run,
    };
    this.pending = entry;
    const handle = this.ask.ask({
      markdown: confirmText(request.action),
      options: buildConfirmOptions(),
      multiSelect: false,
      allowCustom: false,
    });
    entry.handle = handle;
    void handle.response.then((response) => {
      // 旧卡被新命令作废 / 会话释放：终态已由那条路径处理
      if (this.pending !== entry) return;
      this.pending = undefined;
      if (response.state === 'not-asked') {
        this.logger.warn('qqterm: session confirm card not delivered');
        this.reply('⚠️ 确认卡片没能发出');
        return;
      }
      if (response.state !== 'answered') return;
      if (response.answer.values[0] === 'no') {
        this.reply('✅ 已取消');
        return;
      }
      void this.execute(entry);
    });
  }

  /** 会话释放 / 渠道回退 / 卸载：清掉待确认状态 */
  public cancelPending(): void {
    const entry = this.pending;
    this.pending = undefined;
    entry?.handle?.abandon();
  }

  private async execute(pending: PendingConfirm): Promise<void> {
    // 卡片发出后会话变了（例如 Web 端切了会话）：别把新会话停掉
    const currentId = this.manager.currentSessionId();
    if (pending.currentId !== undefined && currentId !== pending.currentId) {
      this.reply('⚠️ 当前会话已变化，重新发一次命令。');
      return;
    }
    try {
      this.reply(await pending.run());
    } catch (err) {
      const message = errorMessage(err);
      this.logger.error(`qqterm: session confirm action failed: ${message}`);
      this.reply(`❌ 操作失败: ${message}`);
    }
  }

  private reply(text: string): void {
    this.sender.text(text);
  }
}
