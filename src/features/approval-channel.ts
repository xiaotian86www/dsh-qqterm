/**
 * ApprovalChannel — 把 dsh 的审批 seam（`approval/request` waterfall）桥接到 QQ。
 *
 * 接入方式：监听 `approval/request` waterfall，按 `request.agent.id` 路由到 QQ
 * 会话；非 QQ 会话委托链上其他 answerer（`next()`），多通道（Web/TUI）共存。
 *
 * 每个会话同一时间最多一个 pending 审批（审批是阻塞式的）；outcome 是 dsh
 * 协议的闭合集合，无 allow-always，只提供「允许一次 / 拒绝」两个按钮。
 * 卡片投递、点击配对、超时与取消都在 Ask 里，这里只维护「交还宿主」所需的挂起项。
 */
import type { EventOptions } from '@deepseek-ai/cordis';
import type { Logger } from '../types.ts';
import { errorMessage } from '../shared/utils.ts';
import { buildApprovalKeyboard, buildApprovalText } from './approval-renderer.ts';
import { originOf } from '../transport/send.ts';
import type { Ask, AskResponse } from '../transport/ask.ts';

// ── 最小契约（对齐 dsh-user-approval，避免硬依赖） ──

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

/** session log 中 tool/call 事件的最小结构（commandOf 回显命令用） */
interface ApprovalSessionEvent {
  type: string;
  data?: { callId?: unknown; arguments?: unknown; [key: string]: unknown };
}

export interface ApprovalRequest {
  agent: {
    id: string;
    /**
     * dsh-agent 的 `Agent.session` 在类型上是必选，但审批请求可能来自跨进程或
     * 投影后的上下文，运行时拿不到 live session（类型契约与运行时的 gap）。此时
     * 只是无法回显命令原文，不应让整个审批失败，故这里标为可选。
     */
    session?: { snapshotEvents?(): readonly ApprovalSessionEvent[] };
  };
  toolName: string;
  /** 关联的 tool/call 事件 id，用于从 session log 找回被 gate 的命令 */
  callId?: string;
  /** asker 的人类可读解释 */
  reason?: string;
  signal?: AbortSignal;
}

// ── 依赖接口（结构化，便于单测） ──

export interface ApprovalSessionRecordLike {
  /** 宿主会话 id，挂起项的键 */
  sessionId: string;
}

export interface ApprovalChannelManagerLike {
  findBySessionId(sessionId: string): ApprovalSessionRecordLike | undefined;
}

/** approval/request waterfall 的 answerer handler */
export interface ApprovalChannelContext {
  on(
    event: string,
    handler: (...args: unknown[]) => unknown,
    options?: EventOptions,
  ): () => boolean;
}

// ── 每会话挂起项（只用于交还宿主与取消） ──

interface PendingApproval {
  request: ApprovalRequest;
  resolve: (outcome: ApprovalOutcome) => void;
  onAbort?: () => void;
  /** 交回宿主 answerer（渠道释放时用） */
  handoff?: () => Promise<ApprovalOutcome>;
}

const COMMAND_CLIP = 500;

/**
 * 从 session log 按 callId 找回被 gate 的命令（审批请求本身不重复携带 arguments）。
 * 对齐 TUI/web 的 `commandOf` 语义。
 */
function commandOf(req: ApprovalRequest): string | undefined {
  if (req.callId === undefined) return undefined;
  // 审批请求可能来自没有 live session 的上下文（例如跨进程/投影后的 Agent），
  // 此时只是拿不到命令原文，不能因此让整个审批失败。
  const events = req.agent.session?.snapshotEvents?.();
  if (!Array.isArray(events)) return undefined;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event || event.type !== 'tool/call') continue;
    const data = event.data;
    if (String(data?.callId) !== String(req.callId)) continue;
    const raw = data?.arguments;
    if (typeof raw !== 'string') return undefined;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed !== null && typeof parsed === 'object' && 'command' in parsed) {
        const command = (parsed as { command?: unknown }).command;
        if (typeof command === 'string') return command;
      }
    } catch {
      // 非 JSON，回退到原始字符串
    }
    return raw.length <= COMMAND_CLIP ? raw : `${raw.slice(0, COMMAND_CLIP)}…`;
  }
  return undefined;
}

function outcomeOf(response: AskResponse): ApprovalOutcome {
  if (response.state !== 'answered') return 'cancelled';
  return response.answer.kind === 'approval' && response.answer.decision === 'allow'
    ? 'allowed-once'
    : 'rejected';
}

export class ApprovalChannel {
  private readonly pending = new Map<string, PendingApproval>();
  private readonly manager: ApprovalChannelManagerLike;
  private readonly ask: Ask;
  private readonly logger: Logger;

  public constructor(
    manager: ApprovalChannelManagerLike,
    ask: Ask,
    logger: Logger,
  ) {
    this.manager = manager;
    this.ask = ask;
    this.logger = logger;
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
  public install(ctx: ApprovalChannelContext): void {
    const self = this;
    ctx.on('approval/request', (req: unknown, next: unknown) => {
      const request = req as ApprovalRequest;
      const nextFn = next as () => Promise<ApprovalOutcome>;
      const record = self.manager.findBySessionId(request.agent.id);
      if (record) return self.park(record, request, nextFn);
      return nextFn();
    }, { global: true, prepend: true });
    this.logger.info('qqterm: QQ approval channel installed');
  }

  /** 会话回收时清理其 pending 审批，避免 Promise 悬挂 */
  public cancelPending(sessionId: string): void {
    const entry = this.pending.get(sessionId);
    if (!entry) return;
    this.pending.delete(sessionId);
    this.removeAbort(entry);
    this.ask.cancel(originOf(sessionId)!);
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
    this.ask.cancel(originOf(sessionId)!);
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
  public async replayPending(sessionId: string): Promise<'sent' | 'absent'> {
    if (!this.pending.has(sessionId)) return 'absent';
    return this.ask.replay(originOf(sessionId)!, 'approval');
  }

  /** 走 QQ 通道：先登记待批，再投递卡片；投递失败留在队列里，等重连重发 */
  private park(
    record: ApprovalSessionRecordLike,
    request: ApprovalRequest,
    delegate: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    const sessionId = record.sessionId;
    // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败
    if (request.signal?.aborted) return Promise.resolve('cancelled');

    return new Promise<ApprovalOutcome>((resolve) => {
      const entry: PendingApproval = { request, resolve, handoff: delegate };
      if (request.signal) {
        const onAbort = (): void => {
          if (this.pending.get(sessionId) !== entry) return;
          this.pending.delete(sessionId);
          this.ask.cancel(originOf(sessionId)!);
          resolve('cancelled');
        };
        entry.onAbort = onAbort;
        request.signal.addEventListener('abort', onAbort, { once: true });
      }
      this.pending.set(sessionId, entry);
      const origin = originOf(sessionId)!;
      void this.ask.ask({
        kind: 'approval',
        origin,
        content: {
          kind: 'card',
          markdown: buildApprovalText(request, commandOf(request)),
          keyboard: buildApprovalKeyboard(),
        },
        timeoutMs: 0,
        onDispatch: (result) => {
          if (result.accepted) {
            this.logger.info(`qqterm: approval sent to QQ, waiting for decision sessionId=${sessionId}`);
          } else {
            this.logger.warn(`qqterm: approval send failed sessionId=${sessionId}: undelivered (${result.reason})`);
          }
        },
      }).then((response) => {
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
