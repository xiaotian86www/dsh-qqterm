import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';
import { buildApprovalOptions, buildApprovalText } from './approval-renderer.ts';
import type { AskResponse, OutboundPort } from './ports.ts';
import type { SessionPresenter } from './session-source.ts';
import type { HostApprovalOutcome, HostApprovalRequest } from './host-port.ts';
import { attachAbort, detachAbort, PendingRegistry, type PendingEntryBase } from './pending-registry.ts';

export type ApprovalOutcome = HostApprovalOutcome;
export type ApprovalRequest = HostApprovalRequest;

interface PendingApproval extends PendingEntryBase {
  request: ApprovalRequest;
  resolve: (outcome: ApprovalOutcome) => void;
  handoff?: () => Promise<ApprovalOutcome>;
}

function outcomeOf(response: AskResponse): ApprovalOutcome {
  if (response.state !== 'answered') return 'cancelled';
  return response.answer.values[0] === 'allow' ? 'allowed-once' : 'rejected';
}

export class ApprovalChannel {
  private readonly pending = new PendingRegistry<string, PendingApproval>();
  private readonly ask: Pick<OutboundPort, 'ask'>;
  private readonly logger: Logger;
  private readonly present: SessionPresenter;

  public constructor(
    ask: Pick<OutboundPort, 'ask'>,
    logger: Logger,
    present: SessionPresenter,
  ) {
    this.ask = ask;
    this.logger = logger;
    this.present = present;
  }

  public handleRequest(
    request: ApprovalRequest,
    next: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    const sessionId = request.sessionId;
    if (sessionId === undefined) return next();
    return this.park(sessionId, request, next);
  }

  /** 避免旧 Promise 悬挂 */
  public cancelPending(sessionId: string): void {
    const entry = this.pending.remove(sessionId);
    if (!entry) return;
    entry.resolve('cancelled');
  }

  /**
   * 渠道释放时把待批审批交回宿主：先摘除本地挂起项再走 nextFn，调用方不应等待
   * （Web 端可能很久才决策）；无 answerer 或交还失败按 cancelled 结束。
   */
  public async handoffPending(sessionId: string): Promise<void> {
    const entry = this.pending.remove(sessionId);
    if (entry === undefined) return;
    if (entry.handoff === undefined) {
      entry.resolve('cancelled');
      return;
    }
    try {
      entry.resolve(await entry.handoff());
    } catch (err) {
      this.logger.error(`qqterm: no answerer accepted the approval after release: ${errorMessage(err)}`);
      entry.resolve('cancelled');
    }
  }

  public hasPending(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }

  /** 关闭会话功能时把所有待批审批交回宿主。 */
  public handoffAllPending(): void {
    for (const sessionId of [...this.pending.keys()]) void this.handoffPending(sessionId);
  }

  /**
   * 回放当前审批（\/pull）：只重发同一请求的卡片，挂起项与请求 id 不变；
   * 旧、新卡上的按钮都仍可点；审批必须有按钮才能作答，不给纯文本兜底。
   */
  public replayPending(sessionId: string): Promise<boolean> {
    return this.pending.replay(sessionId);
  }

  private park(
    sessionId: string,
    request: ApprovalRequest,
    delegate: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败
    if (request.signal?.aborted) return Promise.resolve('cancelled');
    // 同会话旧挂起项作废，避免覆盖后旧 Promise 永远不结算
    this.cancelPending(sessionId);

    return new Promise<ApprovalOutcome>((resolve) => {
      const entry: PendingApproval = { request, resolve, handoff: delegate };
      attachAbort(entry, request.signal, () => {
        if (this.pending.get(sessionId) !== entry) return;
        this.pending.remove(sessionId);
        resolve('cancelled');
      });
      this.pending.set(sessionId, entry);
      void this.deliver(sessionId, request, entry);
    });
  }

  private async deliver(
    sessionId: string,
    request: ApprovalRequest,
    entry: PendingApproval,
  ): Promise<void> {
    let ready!: () => void;
    entry.ready = new Promise<void>((resolve) => { ready = resolve; });
    try {
      const markdown = await this.present(sessionId, buildApprovalText(request, request.command), false);
      if (this.pending.get(sessionId) !== entry) return;
      const handle = this.ask.ask({
        sessionId,
        markdown,
        options: buildApprovalOptions(),
        multiSelect: false,
        allowCustom: false,
      });
      entry.handle = handle;
      ready();
      const response = await handle.response;
      if (this.pending.get(sessionId) !== entry) return;
      this.pending.delete(sessionId);
      detachAbort(entry);
      const outcome = outcomeOf(response);
      this.logger.info(`qqterm: approval decided via QQ sessionId=${sessionId} outcome=${outcome}`);
      entry.resolve(outcome);
    } catch (err) {
      if (this.pending.get(sessionId) !== entry) return;
      this.pending.delete(sessionId);
      detachAbort(entry);
      this.logger.error(`qqterm: approval could not be delivered sessionId=${sessionId}: ${errorMessage(err)}`);
      entry.resolve('unavailable');
    } finally {
      ready();
    }
  }

}
