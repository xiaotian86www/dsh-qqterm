/** 轮次失败后的重发询问：重发只能再开一轮，历史里会多一条相同用户消息（有意接受）。 */
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';
import type { OutboundPort } from './ports.ts';
import { buildRetryOptions, formatRetryOffer, formatTurnFailure, type TurnFailureInfo } from './retry-renderer.ts';
import type { SessionPresenter } from './session-source.ts';
import type { RetryPromptOutcome } from './session/types.ts';
import { PendingRegistry, type PendingEntryBase } from './pending-registry.ts';

/**
 * 把一条原文重新交给宿主（轮次失败后的「重发」）。
 *
 * 成消息、排队还是插话由会话层实现（重发与普通入站走同一条路）。
 */
export type RetryResend = (sessionId: string, text: string) => Promise<RetryPromptOutcome>;

export interface RetryChannelConfigLike {
  retryOffer: { enabled: boolean };
}

interface PendingRetry extends PendingEntryBase {
  sessionId: string;
  lastPrompt: string;
}

export class RetryChannel {
  /** 同一会话只留最新一张待确认卡 */
  private readonly pending = new PendingRegistry<string, PendingRetry>();
  private readonly outbound: Pick<OutboundPort, 'ask' | 'text'>;
  private readonly config: RetryChannelConfigLike;
  private readonly logger: Logger;
  /** 重发原文交给会话层的入口；功能层不构造宿主消息 */
  private readonly resendPrompt: RetryResend;
  private readonly present: SessionPresenter;

  public constructor(
    outbound: Pick<OutboundPort, 'ask' | 'text'>,
    config: RetryChannelConfigLike,
    logger: Logger,
    resendPrompt: RetryResend,
    present: SessionPresenter,
  ) {
    this.outbound = outbound;
    this.config = config;
    this.logger = logger;
    this.resendPrompt = resendPrompt;
    this.present = present;
  }

  public get enabled(): boolean {
    return this.config.retryOffer?.enabled !== false;
  }

  /**
   * 询问是否重发上一条消息。
   *
   * @returns true = 由本通道接手（卡片没送到时改发普通失败文案）；false = 没有可重发原文 /
   *          未启用，调用方自己发普通失败文案。
   */
  public offer(
    sessionId: string,
    lastPrompt: string | undefined,
    failure: TurnFailureInfo,
    retries: number,
  ): boolean {
    if (!this.enabled) return false;
    if (lastPrompt === undefined || lastPrompt.trim() === '') return false;

    const prompt = lastPrompt;
    // 上一张卡还挂着：直接作废，避免两张卡都能点
    this.cancelPending(sessionId);

    const entry: PendingRetry = { sessionId, lastPrompt: prompt };
    this.pending.set(sessionId, entry);
    const handle = this.outbound.ask({
      sessionId,
      markdown: this.present(sessionId, formatRetryOffer(failure, retries), false),
      options: buildRetryOptions(),
      multiSelect: false,
      allowCustom: false,
    });
    entry.handle = handle;
    void handle.response.then((response) => {
      // 被新卡作废 / 会话回收 / 卸载：终态已由那条路径处理
      if (this.pending.get(sessionId) !== entry) return;
      this.pending.delete(sessionId);
      switch (response.state) {
        case 'answered': {
          if (response.answer.values[0] === 'discard') {
            this.send(sessionId, '✅ 已放弃重发');
            return;
          }
          void this.resend(entry.sessionId, entry.lastPrompt);
          return;
        }
        case 'not-asked': {
          // 卡片没送到：这轮失败仍要告诉用户，改发普通失败文案。
          this.send(sessionId, formatTurnFailure(failure, true));
          return;
        }
        default:
          return;
      }
    });
    return true;
  }

  /** 取消该会话当前待确认的重发（新卡顶替、会话回收时用） */
  public cancelPending(sessionId: string): void {
    this.pending.remove(sessionId);
  }

  public uninstall(): void {
    this.pending.clear();
  }

  private async resend(sessionId: string, prompt: string): Promise<void> {
    if (prompt.trim() === '') {
      this.send(sessionId, '⚠️ 找不到上一条消息');
      return;
    }
    try {
      const outcome = await this.resendPrompt(sessionId, prompt);
      if (!outcome.ok) {
        const message = outcome.message
          ?? (outcome.reason === 'no-session' ? `会话不存在: ${sessionId}` : '找不到上一条消息');
        this.logger.error(`qqterm: retry followup failed sessionId=${sessionId}: ${message}`);
        this.send(sessionId, `⚠️ 重发失败: ${message}`);
        return;
      }
    } catch (err) {
      const message = errorMessage(err);
      this.logger.error(`qqterm: retry followup failed sessionId=${sessionId}: ${message}`);
      this.send(sessionId, `⚠️ 重发失败: ${message}`);
      return;
    }
    this.logger.info(`qqterm: prompt resent via retry button sessionId=${sessionId}`);
    this.send(sessionId, '✅ 已重发上一条消息');
  }

  private send(sessionId: string, body: string): void {
    this.outbound.text(this.present(sessionId, body));
  }
}
