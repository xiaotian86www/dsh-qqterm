/** 「重置会话」的二次确认卡片：不设过期，只有点确认才执行。 */
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';
import type { AskOption, OutboundPort } from './ports.ts';
import { PendingRegistry, type PendingEntryBase } from './pending-registry.ts';

export type SessionConfirmAction = 'reset' | 'reset-all';

export interface SessionConfirmRequest {
  action: SessionConfirmAction;
  /** 用户确认后真正执行的动作，返回回执文案 */
  run: () => Promise<string>;
}

interface PendingConfirm extends PendingEntryBase {
  action: SessionConfirmAction;
  run: () => Promise<string>;
}

const CONFIRM_KEY = 'confirm';

function confirmText(action: SessionConfirmAction): string {
  // 标题用加粗行而非 markdown 标题：QQ 端 `###` 会放大字号，整条消息更像模型正文。
  const [title, body] = action === 'reset-all'
    ? ['**⚠️ 确认重置全部会话**', '全部会话都会停止。']
    : ['**⚠️ 确认重置会话**', '当前会话会停止。'];
  return [title, '', body, '', '> 👇 点「确认」继续'].join('\n');
}

export function buildConfirmOptions(): AskOption[] {
  return [
    { label: '✅ 确认', value: 'yes', visitedLabel: '✓ 已确认' },
    { label: '❌ 取消', value: 'no', visitedLabel: '✓ 已取消', danger: true },
  ];
}

export class SessionConfirmChannel {
  /** 只保留最新一张确认卡：新卡顶替旧卡 */
  private readonly pending = new PendingRegistry<string, PendingConfirm>();
  private readonly outbound: Pick<OutboundPort, 'ask' | 'text'>;
  private readonly logger: Logger;

  public constructor(
    outbound: Pick<OutboundPort, 'ask' | 'text'>,
    logger: Logger,
  ) {
    this.outbound = outbound;
    this.logger = logger;
  }

  /** 发确认卡；卡片没送到时回执并放弃动作（失败不能退回「直接执行」）。 */
  public offer(request: SessionConfirmRequest): void {
    this.cancelPending();
    const entry: PendingConfirm = {
      action: request.action,
      run: request.run,
    };
    this.pending.set(CONFIRM_KEY, entry);
    const handle = this.outbound.ask({
      markdown: confirmText(request.action),
      options: buildConfirmOptions(),
      multiSelect: false,
      allowCustom: false,
    });
    entry.handle = handle;
    void handle.response.then((response) => {
      // 旧卡被新卡顶替 / 会话释放 / 卸载：终态已由那条路径处理
      if (this.pending.get(CONFIRM_KEY) !== entry) return;
      this.pending.delete(CONFIRM_KEY);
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

  /** 新卡顶替、会话释放、渠道回退或卸载时取消当前确认 */
  public cancelPending(): void {
    this.pending.remove(CONFIRM_KEY);
  }

  private async execute(pending: PendingConfirm): Promise<void> {
    try {
      this.reply(await pending.run());
    } catch (err) {
      const message = errorMessage(err);
      this.logger.error(`qqterm: session confirm action failed: ${message}`);
      this.reply(`❌ 操作失败: ${message}`);
    }
  }

  private reply(text: string): void {
    this.outbound.text(text);
  }
}
