/**
 * RetryChannel — 轮次因可重试错误失败后，询问用户是否重发上一条消息。
 *
 * 背景：宿主没有「重跑已结束的一轮」的 API（Agent 只有 followup / cancel /
 * steer…），所以插件侧的重发只能再开一轮，历史里会多出一条相同的用户消息——
 * 这是明确接受的代价，换来「不重打原文就能再试一次」。
 *
 * 只在 turn/end 的失败可重试（RETRYABLE_FAILURE_CODES）且拿到原文时挂按钮；
 * 卡片不过期（重发的是上一条消息，什么时候点都成立），会话回收、用户点
 * 「放弃」会清掉待重发状态。按钮由投递层配对，这里只做重发与回执。
 */
import type { Logger } from '../types.ts';
import { errorMessage } from './shared/utils.ts';
import type { AskHandle, OutboundPort } from './ports.ts';
import { buildRetryOptions, formatRetryOffer, formatTurnFailure, type TurnFailureInfo } from './retry-renderer.ts';
import type { SessionPresenter } from './session-source.ts';
import type { RetryPromptOutcome } from './session/types.ts';

// ── 依赖接口（结构化，便于单测） ──

/**
 * 把一条原文重新交给宿主（轮次失败后的「重发」）。
 *
 * 功能层只决定「要重发」；成消息、排队还是插话由会话层实现（装配处接到
 * `manager.retryLastPrompt`），重发与普通入站因此走同一条路。
 */
export type RetryResend = (sessionId: string, text: string) => Promise<RetryPromptOutcome>;

export interface RetryChannelConfigLike {
  retryOffer: { enabled: boolean };
}

interface PendingRetry {
  sessionId: string;
  lastPrompt: string;
  handle?: AskHandle;
}

export class RetryChannel {
  /** 待确认的重发：sessionId → 状态（同一会话只留最新一张卡） */
  private readonly pending = new Map<string, PendingRetry>();
  /** 卡片 / 文本 + 非当前会话署名：署名规则只在发送端口里实现一次 */
  private readonly sender: Pick<OutboundPort, 'text'>;
  private readonly ask: Pick<OutboundPort, 'ask'>;
  private readonly config: RetryChannelConfigLike;
  private readonly logger: Logger;
  /** 重发原文交给会话层的入口；功能层不构造宿主消息 */
  private readonly resendPrompt: RetryResend;
  private readonly present: SessionPresenter;

  public constructor(
    ask: Pick<OutboundPort, 'ask'>,
    sender: Pick<OutboundPort, 'text'>,
    config: RetryChannelConfigLike,
    logger: Logger,
    resendPrompt: RetryResend,
    present: SessionPresenter,
  ) {
    this.ask = ask;
    this.sender = sender;
    this.config = config;
    this.logger = logger;
    this.resendPrompt = resendPrompt;
    this.present = present;
  }

  /** 是否启用（关闭时调用方直接发普通失败文案） */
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
    const handle = this.ask.ask({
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

  /** 会话回收 / 卸载时清掉待确认状态，避免闭包泄漏 */
  public cancelPending(sessionId: string): void {
    const entry = this.pending.get(sessionId);
    if (!entry) return;
    this.pending.delete(sessionId);
    entry.handle?.abandon();
  }

  /** 卸载：清掉全部待确认状态 */
  public uninstall(): void {
    for (const entry of this.pending.values()) entry.handle?.abandon();
    this.pending.clear();
  }

  /** 重发原文：唯一的「开新一轮」入口 */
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
    this.sender.text(this.present(sessionId, body));
  }
}