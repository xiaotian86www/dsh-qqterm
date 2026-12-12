/**
 * RetryChannel — 轮次因可重试错误失败后，询问用户是否重发上一条消息。
 *
 * 背景：宿主没有「重跑已结束的一轮」的 API（Agent 只有 followup / cancel /
 * steer…），所以插件侧的重发只能再开一轮，历史里会多出一条相同的用户消息——
 * 这是明确接受的代价，换来「不重打原文就能再试一次」。
 *
 * 只在 turn/end 的失败可重试（RETRYABLE_FAILURE_CODES）且拿到原文时挂按钮；
 * 卡片不过期（重发的是上一条消息，什么时候点都成立），会话回收、用户点
 * 「放弃」会清掉待重发状态。按钮由 Ask 配对，这里只做重发与回执。
 */
import type { ChatScope, Logger } from '../types.ts';
import { createQQUserMessage } from '../session/user-message.ts';
import { errorMessage } from '../shared/utils.ts';
import { originOf, type ChannelSender } from '../transport/send.ts';
import type { Ask } from '../transport/ask.ts';
import { buildRetryKeyboard, formatRetryOffer, type TurnFailureInfo } from './retry-renderer.ts';

// ── 依赖接口（结构化，便于单测） ──

export interface RetrySessionRecordLike {
  sessionId: string;
  scope: ChatScope;
  /** 最近一条用户消息的原文；没有就不能重发 */
  lastPrompt?: string;
  agent: { followup(message: unknown): void };
}

export interface RetryChannelConfigLike {
  retryOffer: { enabled: boolean };
}

interface PendingRetry {
  record: RetrySessionRecordLike;
}

export class RetryChannel {
  /** 待确认的重发：sessionId → 状态（同一会话只留最新一张卡） */
  private readonly pending = new Map<string, PendingRetry>();
  /** 卡片 / 文本 + 非当前会话署名：署名规则只在发送端口里实现一次 */
  private readonly sender: ChannelSender;
  private readonly ask: Ask;
  private readonly config: RetryChannelConfigLike;
  private readonly logger: Logger;

  public constructor(
    ask: Ask,
    sender: ChannelSender,
    config: RetryChannelConfigLike,
    logger: Logger,
  ) {
    this.ask = ask;
    this.sender = sender;
    this.config = config;
    this.logger = logger;
  }

  /** 是否启用（关闭时调用方直接发普通失败文案） */
  public get enabled(): boolean {
    return this.config.retryOffer?.enabled !== false;
  }

  /**
   * 询问是否重发上一条消息。
   *
   * @returns true = 卡片已交给发送链（含排队）；false = 没有可重发原文 / 未启用 /
   *          平台判死，调用方应改发普通失败文案。
   */
  public async offer(
    record: RetrySessionRecordLike,
    failure: TurnFailureInfo,
    retries: number,
  ): Promise<boolean> {
    if (!this.enabled) return false;
    const prompt = record.lastPrompt;
    if (prompt === undefined || prompt.trim() === '') return false;

    const sessionId = record.sessionId;
    // 上一张卡还挂着：直接作废，避免两张卡都能点
    this.cancelPending(sessionId);

    const entry: PendingRetry = { record };
    let settle!: (accepted: boolean) => void;
    const dispatched = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    void this.ask.ask({
      kind: 'retry',
      origin: originOf(sessionId),
      content: {
        kind: 'card',
        markdown: formatRetryOffer(failure, retries),
        keyboard: buildRetryKeyboard(),
      },
      timeoutMs: 0,
      onDispatch: (result) => {
        if (result.accepted) {
          this.pending.set(sessionId, entry);
          settle(true);
          return;
        }
        this.logger.warn(`qqterm: retry notice send failed sessionId=${sessionId}: undelivered (${result.reason})`);
        settle(false);
      },
    }).then((response) => {
      // 被新卡作废 / 会话回收 / 卸载：终态已由那条路径处理
      if (this.pending.get(sessionId) !== entry) return;
      this.pending.delete(sessionId);
      if (response.state !== 'answered' || response.answer.kind !== 'retry') return;
      if (response.answer.decision === 'discard') {
        void this.send(sessionId, '✅ 已放弃重发');
        return;
      }
      this.resend(entry.record, sessionId);
    });
    return dispatched;
  }

  /** 会话回收 / 卸载时清掉待确认状态，避免闭包泄漏 */
  public cancelPending(sessionId: string): void {
    if (!this.pending.has(sessionId)) return;
    this.pending.delete(sessionId);
    this.ask.cancel(originOf(sessionId)!);
  }

  /** 卸载：清掉全部待确认状态 */
  public uninstall(): void {
    this.pending.clear();
    this.ask.cancelKind('retry');
  }

  /** 重发原文：唯一的「开新一轮」入口 */
  private resend(record: RetrySessionRecordLike, sessionId: string): void {
    const prompt = record.lastPrompt;
    if (prompt === undefined || prompt.trim() === '') {
      void this.send(sessionId, '⚠️ 找不到上一条消息');
      return;
    }
    try {
      record.agent.followup(createQQUserMessage(prompt));
    } catch (err) {
      const message = errorMessage(err);
      this.logger.error(`qqterm: retry followup failed sessionId=${sessionId}: ${message}`);
      void this.send(sessionId, `⚠️ 重发失败: ${message}`);
      return;
    }
    this.logger.info(`qqterm: prompt resent via retry button sessionId=${sessionId}`);
    void this.send(sessionId, '✅ 已重发上一条消息');
  }

  private send(sessionId: string, body: string): Promise<void> {
    return this.sender
      .send(originOf(sessionId), { kind: 'text', markdown: body })
      .then(() => {})
      .catch((err: unknown) => {
        this.logger.error(`qqterm: retry reply send failed: ${errorMessage(err)}`);
      });
  }
}
