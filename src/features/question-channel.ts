import type { Logger } from '../types.ts';
import type { AskHandle, OutboundPort } from './ports.ts';
import { formatQuestion, questionOptions } from './question-renderer.ts';
import type { SessionPresenter } from './session-source.ts';
import {
  attachAbort,
  detachAbort,
  PendingRegistry,
  type PendingEntryBase,
} from './pending-registry.ts';
import type {
  HostUserQuestion,
  HostUserQuestionAnswer,
  HostUserQuestionOption,
  HostUserQuestionRequest,
  HostUserQuestionResult,
} from './host-port.ts';

export type UserQuestionOption = HostUserQuestionOption;
export type UserQuestion = HostUserQuestion;
export type UserQuestionAnswer = HostUserQuestionAnswer;
export type UserQuestionRequest = HostUserQuestionRequest;
export type UserQuestionResult = HostUserQuestionResult;

export interface QuestionChannelConfigLike {
  askTimeoutMs: number;
}

/** 问答中断错误码：上层（如 plan-mode）按 code 区分「用户未作答」与普通发送/网络错误 */
const ASK_ABORTED = 'ASK_ABORTED';

class QuestionChannelError extends Error {
  public readonly code: string;

  public constructor(message: string, code: string) {
    super(message);
    this.code = code;
    this.name = 'QuestionChannelError';
  }
}

interface PendingEntry extends PendingEntryBase {
  sessionId: string;
  request: UserQuestionRequest;
  resolve: (result: UserQuestionResult) => void;
  reject: (err: Error) => void;
  /** 取消、交还或替换时按题放弃 */
  handle?: AskHandle;
  index: number;
  collected: UserQuestionAnswer[];
  /** 交回宿主 answerer（渠道释放时用；非 QQ 会话没有这一步） */
  handoff?: () => Promise<UserQuestionResult>;
}

export class QuestionChannel {
  /** 按会话保存，切走当前会话不会撞键 */
  private readonly pending = new PendingRegistry<string, PendingEntry>();
  private readonly outbound: Pick<OutboundPort, 'ask' | 'text'>;
  private readonly config: QuestionChannelConfigLike;
  private readonly logger: Logger;
  private readonly present: SessionPresenter;

  public constructor(
    outbound: Pick<OutboundPort, 'ask' | 'text'>,
    config: QuestionChannelConfigLike,
    logger: Logger,
    present: SessionPresenter,
  ) {
    this.outbound = outbound;
    this.config = config;
    this.logger = logger;
    this.present = present;
  }

  public handleRequest(
    request: UserQuestionRequest,
    next: () => Promise<UserQuestionResult>,
  ): Promise<UserQuestionResult> {
    const sessionId = request.sessionId;
    if (sessionId === undefined) return next();
    return this.askViaQQ(sessionId, request, next);
  }

  public uninstall(): void {
    for (const entry of this.pending.takeAll()) {
      detachAbort(entry);
      entry.handle?.abandon();
      entry.reject(new QuestionChannelError('QQ question channel was unloaded before the user answered', ASK_ABORTED));
    }
  }

  /** 避免 Promise 与闭包悬挂 */
  public cancelPending(sessionId: string): void {
    const entry = this.pending.remove(sessionId);
    if (entry === undefined) return;
    entry.reject(new QuestionChannelError('ask_user_question was cancelled before the user answered', ASK_ABORTED));
  }

  /**
   * 渠道释放时把待答问题交回宿主（Web 端仍能弹窗），不等回答：
   * Web 端可能很久才答，卸载 / 释放不能被卡住；已答过的题不保留，宿主会从头重问整组。
   */
  public handoffPending(sessionId: string): void {
    const entry = this.pending.remove(sessionId);
    if (entry === undefined) return;
    if (entry.handoff === undefined) {
      entry.reject(new QuestionChannelError(
        'QQ question channel was released before the user answered',
        ASK_ABORTED,
      ));
      return;
    }
    void entry.handoff().then(entry.resolve, (err: unknown) => {
      entry.reject(err instanceof Error ? err : new Error(String(err)));
    });
  }

  /** 关闭会话功能时把所有待答问题交回宿主。 */
  public handoffAllPending(): void {
    for (const sessionId of [...this.pending.keys()]) this.handoffPending(sessionId);
  }

  public hasPending(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }

  /** 不依赖当前会话 */
  public answer(sessionId: string, text: string): boolean {
    const entry = this.pending.get(sessionId);
    if (!entry || !text) return false;
    return entry.handle?.submit(text) ?? false;
  }

  private askViaQQ(
    sessionId: string,
    request: UserQuestionRequest,
    nextFn?: () => Promise<UserQuestionResult>,
  ): Promise<UserQuestionResult> {
    // 发送前 signal 已 abort 则直接失败，避免登记后悬挂
    if (request.signal?.aborted) {
      return Promise.reject(new QuestionChannelError('ask_user_question was aborted before delivery', ASK_ABORTED));
    }
    // 同会话旧问题被新问题取代时拒绝旧的，避免其 Promise 悬挂
    const prev = this.pending.remove(sessionId);
    if (prev) {
      prev.reject(new QuestionChannelError('superseded by a new question', ASK_ABORTED));
    }

    const first = request.questions[0];
    if (!first) return Promise.reject(new Error('ask_user_question with empty questions'));

    return new Promise<UserQuestionResult>((resolve, reject) => {
      const entry: PendingEntry = {
        sessionId,
        request,
        resolve,
        reject,
        index: 0,
        collected: [],
        handoff: nextFn,
      };
      attachAbort(entry, request.signal, () => {
        if (this.pending.get(sessionId) !== entry) return;
        this.pending.remove(sessionId);
        reject(new QuestionChannelError('ask_user_question was aborted before the user answered', ASK_ABORTED));
      });
      this.pending.set(sessionId, entry);
      void this.deliver(entry);
    });
  }

  /**
   * 投递当前这题并等终态：进队列（网络中断）时保持挂起，恢复后由发送层重发；
   * 被平台判死或超时则结束整组，不让宿主永久等待。
   */
  private async deliver(entry: PendingEntry): Promise<void> {
    const sessionId = entry.sessionId;
    const question = entry.request.questions[entry.index];
    if (question === undefined) return;
    const options = questionOptions(question);
    const withButtons = options.length > 0 && question.multiSelect !== true;
    // 有效期与提问超时同源：超时之后这张卡已经答不了，送到也没有意义
    const ttlMs = this.config.askTimeoutMs > 0 ? this.config.askTimeoutMs : undefined;
    let ready!: () => void;
    entry.ready = new Promise<void>((resolve) => { ready = resolve; });
    try {
      const markdown = await this.present(sessionId, formatQuestion(question, withButtons, sessionId), false);
      if (this.pending.get(sessionId) !== entry) return;
      const handle = this.outbound.ask({
        sessionId,
        markdown,
        options,
        multiSelect: question.multiSelect === true,
        allowCustom: true,
        ...(ttlMs === undefined ? {} : { ttlMs }),
      });
      entry.handle = handle;
      ready();
      const response = await handle.response;
      // 期间被取消 / 换题：终态已经由那条路径处理
      if (this.pending.get(sessionId) !== entry) return;

      switch (response.state) {
        case 'answered': {
          this.advance(entry, sessionId, {
            id: question.id,
            selected: [...response.answer.values],
            ...(response.answer.custom === undefined ? {} : { custom: response.answer.custom }),
          });
          return;
        }
        case 'timeout': {
          this.pending.delete(sessionId);
          detachAbort(entry);
          entry.reject(new QuestionChannelError('ask_user_question timed out before the user answered', ASK_ABORTED));
          void this.sendNotice(sessionId, '⚠️ 提问已超时，未收到回答。');
          return;
        }
        case 'not-asked': {
          this.pending.delete(sessionId);
          detachAbort(entry);
          entry.reject(new QuestionChannelError('ask_user_question could not be delivered', ASK_ABORTED));
          return;
        }
        case 'cancelled': {
          this.pending.delete(sessionId);
          detachAbort(entry);
          entry.reject(new QuestionChannelError('ask_user_question was cancelled before the user answered', ASK_ABORTED));
          return;
        }
      }
    } catch (err) {
      if (this.pending.get(sessionId) !== entry) return;
      this.pending.delete(sessionId);
      detachAbort(entry);
      entry.reject(err instanceof Error ? err : new Error(String(err)));
    } finally {
      ready();
    }
  }

  private advance(entry: PendingEntry, sessionId: string, answer: UserQuestionAnswer): void {
    entry.collected.push(answer);
    entry.index += 1;

    if (entry.index < entry.request.questions.length) {
      void this.deliver(entry);
      return;
    }

    this.pending.delete(sessionId);
    detachAbort(entry);
    this.logger.info(`qqterm: question answered via QQ sessionId=${sessionId}`);
    entry.resolve({ answers: entry.collected });
  }

  /**
   * 回放当前这题（\/pull）：只重发同一题的卡片，不动状态机；请求 id 不变，
   * 旧、新卡上的按钮都仍可点。
   */
  public replayPending(sessionId: string): Promise<boolean> {
    return this.pending.replay(sessionId);
  }

  private async sendNotice(sessionId: string, body: string): Promise<void> {
    try {
      this.outbound.text(await this.present(sessionId, body));
    } catch (err) {
      this.logger.error(`qqterm: question notice could not be delivered sessionId=${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
