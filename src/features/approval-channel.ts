/**
 * ApprovalChannel — 把 dsh 的审批 seam（`approval/request` waterfall）桥接到 QQ。
 *
 * 接入方式：监听 `approval/request` waterfall，按 `request.agent.id` 路由到 QQ
 * 会话；非 QQ 会话委托链上其他 answerer（`next()`），多通道（Web/TUI）共存。
 *
 * 每个会话同一时间最多一个 pending 审批（审批是阻塞式的）；outcome 是 dsh
 * 协议的闭合集合，无 allow-always，只提供「允许一次 / 拒绝」两个按钮。
 * 卡片投递、点击配对、超时与取消都在投递层，这里只维护「交还宿主」所需的挂起项。
 */
import type { Logger } from '../types.ts';
import { errorMessage } from './shared/utils.ts';
import { buildApprovalOptions, buildApprovalText } from './approval-renderer.ts';
import type { AskHandle, AskResponse, OutboundPort } from './ports.ts';
import type { SessionPresenter } from './session-source.ts';
import type { SessionManager } from './session/session-manager.ts';
import type { SessionRecord } from './session/types.ts';
import type { HostApprovalOutcome, HostApprovalRequest, HostPort } from './host-port.ts';

export type ApprovalOutcome = HostApprovalOutcome;
export type ApprovalRequest = HostApprovalRequest;

// ── 每会话挂起项（只用于交还宿主与取消） ──

interface PendingApproval {
  request: ApprovalRequest;
  resolve: (outcome: ApprovalOutcome) => void;
  handle?: AskHandle;
  onAbort?: () => void;
  /** 交回宿主 answerer（渠道释放时用） */
  handoff?: () => Promise<ApprovalOutcome>;
}

function outcomeOf(response: AskResponse): ApprovalOutcome {
  if (response.state !== 'answered') return 'cancelled';
  return response.answer.values[0] === 'allow' ? 'allowed-once' : 'rejected';
}

export class ApprovalChannel {
  private readonly pending = new Map<string, PendingApproval>();
  private readonly manager: SessionManager;
  private readonly ask: Pick<OutboundPort, 'ask'>;
  private readonly logger: Logger;
  private readonly present: SessionPresenter;

  public constructor(
    manager: SessionManager,
    ask: Pick<OutboundPort, 'ask'>,
    logger: Logger,
    present: SessionPresenter,
  ) {
    this.manager = manager;
    this.ask = ask;
    this.logger = logger;
    this.present = present;
  }

  /**
   * 注册 approval/request waterfall answerer。
   *
   * 不再探测 approval 服务是否已挂载：它是 optional peer，挂载时机可能晚于
   * 本插件的 apply，一次性探测失败会让通道永久失效。监听事件本身不依赖服务
   * 存在——服务就绪后请求自然经过同一条瀑布，未挂载时不会有请求到达。
   *
   * `global` 是必需的：approval/request 按 agent 作用域派发，根作用域注册的
   * 监听器不带 global 会被作用域过滤掉。
   */
  public install(host: Pick<HostPort, 'onApprovalRequest'>): void {
    const self = this;
    host.onApprovalRequest((request) => {
      const record = self.manager.findBySessionId(request.sessionId);
      if (record === undefined) return undefined;
      return self.park(record, request);
    });
    this.logger.info('qqterm: QQ approval channel installed');
  }

  /** 会话回收时清理其 pending 审批，避免 Promise 悬挂 */
  public cancelPending(sessionId: string): void {
    const entry = this.pending.get(sessionId);
    if (!entry) return;
    this.pending.delete(sessionId);
    this.removeAbort(entry);
    entry.handle?.abandon();
    entry.resolve('cancelled');
  }

  /**
   * 渠道释放时把待批审批交回宿主：删掉本地状态，再走 nextFn。
   *
   * 不 await 调用方（Web 端可能很久才决策）；no answerer 时按「未决策」结束。
   */
  public async handoffPending(sessionId: string): Promise<void> {
    const entry = this.pending.get(sessionId);
    if (entry === undefined) return;
    this.pending.delete(sessionId);
    this.removeAbort(entry);
    entry.handle?.abandon();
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

  /**
   * 回放当前这条审批（\/pull）：只再发一次卡片，挂起项与请求 id 都不变。
   *
   * 旧消息上的按钮与新卡上的按钮都还能点；不给纯文本兜底，理由与首次发出时
   * 相同（没按钮的审批卡无法作答）。
   */
  public hasPending(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }

  public replayPending(sessionId: string): void {
    this.pending.get(sessionId)?.handle?.replay();
  }

  /** 走 QQ 通道：先登记待批，再投递卡片；投递失败留在队列里，等重连重发 */
  private park(
    record: SessionRecord,
    request: ApprovalRequest,
  ): Promise<ApprovalOutcome> {
    const sessionId = record.sessionId;
    // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败
    if (request.signal?.aborted) return Promise.resolve('cancelled');

    return new Promise<ApprovalOutcome>((resolve) => {
      const entry: PendingApproval = { request, resolve, handoff: request.next };
      if (request.signal) {
        const onAbort = (): void => {
          if (this.pending.get(sessionId) !== entry) return;
          this.pending.delete(sessionId);
          entry.handle?.abandon();
          resolve('cancelled');
        };
        entry.onAbort = onAbort;
        request.signal.addEventListener('abort', onAbort, { once: true });
      }
      this.pending.set(sessionId, entry);
      const handle = this.ask.ask({
        markdown: this.present(sessionId, buildApprovalText(request, request.command), false),
        options: buildApprovalOptions(),
        multiSelect: false,
        allowCustom: false,
      });
      entry.handle = handle;
      void handle.response.then((response) => {
        if (this.pending.get(sessionId) !== entry) return;
        this.pending.delete(sessionId);
        this.removeAbort(entry);
        const outcome = outcomeOf(response);
        this.logger.info(`qqterm: approval decided via QQ sessionId=${sessionId} outcome=${outcome}`);
        entry.resolve(outcome);
      });
    });
  }

  private removeAbort(entry: PendingApproval): void {
    if (entry.onAbort && entry.request.signal) {
      entry.request.signal.removeEventListener('abort', entry.onAbort);
    }
  }
}
