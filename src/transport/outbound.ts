/**
 * 出站处理器 — dsh session/event → QQ 消息发送
 *
 * 采用路由器模式：OutboundRouter 持有会话级状态（工具调用记录、交付文件），
 * 事件解析归一化在 events.ts，路由按事件类型分发到私有方法。
 */
import type { SessionManager, SessionRecord } from '../session/index.ts';
import type { GitSummaryConfig, QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { createSender, type QQBotSender, type Sender, type SessionView } from './send.ts';
import { Outbox } from './outbox.ts';
import { formatToolResult, type ToolsRegistryLike, type ToolResultData } from './tool-presenter.ts';
import type { DeliverablesDelivererLike } from './deliverables.ts';
import {
  segmentMessageContent,
  splitMarkdownImages,
  type ImageAttachmentLike,
  type MessageSegment,
  type OutboundImages,
} from './outbound-images.ts';
import { rewriteLocalFileLinks } from './file-links.ts';
import {
  RETRY_NOTICE_AFTER,
  RETRYABLE_FAILURE_CODES,
  formatRetryNotice,
  formatTurnFailure,
} from '../features/retry-renderer.ts';
import {
  parseEvent,
  extractTurnError,
  type MessageEvent,
  type ToolCallEvent,
  type ToolResultEvent,
  type TurnEndEvent,
  type DeliverablesPresentedEvent,
  type MessageContentBlock,
  type PresentedFileRef,
  type RawSessionEvent,
  type RetryEvent,
} from './events.ts';
import { errorMessage } from '../shared/utils.ts';
import { runGit, type GitRunner } from '../shell/git.ts';
import { readWorktreeState } from '../shell/git-status.ts';
import { renderGitSummary } from './git-summary.ts';

export type { ToolsRegistryLike } from './tool-presenter.ts';

/** 出站只用发送端口的这五个方法；具体能力见 send.ts 的路径对照表 */
export type { QQBotSender } from './send.ts';

/** 出站事件入口（注册到 ctx.on('session/event')） */
export interface OutboundHandlers {
  routeSessionEvent(session: SessionLike, event: RawSessionEvent): void;
  /** 网络恢复（ready / resumed）或收到新消息时补发积压 */
  flushPending(): Promise<void>;
  /** 渠道失效：积压消息不会再送达 */
  clearPending(): void;
  /** 该会话（缺省为任意会话）是否还有消息在等 */
  hasPendingDelivery(sessionId?: string): boolean;
  /** 回放一条已经产生过的投递（\/pull）：与首次发送走同一条链 */
  replayDelivery(record: SessionRecord, delivery: ReplayDelivery): Promise<void>;
}

/** 一条可回放的投递：内容块（文本/图片）+ 当轮交付文件 */
export interface ReplayDelivery {
  content: readonly MessageContentBlock[];
  files: readonly PresentedFileRef[];
}

/** dsh Session 简化类型 */
export interface SessionLike {
  header: { id: string };
}

/** 工具调用记录（tool/call 建立，tool/result 消费） */
interface ToolCallRecord {
  name: string;
  args: string;
}

/** 不展示给用户的轮次错误码（底层传输/网络错误，对用户无意义，且常被重试兜住） */
const SILENT_TURN_ERROR_CODES = new Set(['STREAM_CLOSED']);

/**
 * 出站路由器：持有会话级状态，按事件类型分发到处理器
 */
class OutboundRouter {
  private readonly toolCalls = new Map<string, ToolCallRecord>();
  /** 每会话本轮已声明的交付文件（deliverables/presented，轮末清空） */
  private readonly presentedFiles = new Map<string, PresentedFileRef[]>();
  /** 每会话已见过的 present callId（轮内去重，防事件重放导致重复投递） */
  private readonly presentedCalls = new Map<string, Set<string>>();
  /**
   * 每会话最后一笔在途文本发送（assistant/message 的 flush 是 fire-and-forget，
   * turn/end 时需等待其完成再投递交付文件，保证回复文本先于文件到达用户）。
   */
  private readonly pendingText = new Map<string, Promise<void>>();
  /** 每会话发送链：同一会话的分片连续发送，不与别的会话交错 */
  private readonly sendChains = new Map<string, Promise<void>>();
  /** 每会话本轮的重试次数（llm/retry 事件喂，turn/end 消费） */
  private readonly retryCounts = new Map<string, RetryEvent>();
  private readonly manager: SessionManager;
  /** 发送端口：署名 / 分片 / 入队重试全在它内部，路由只管事件与顺序 */
  private readonly sender: Sender;
  private readonly config: QQTermConfig;
  private readonly logger: Logger;
  private readonly toolsRegistry: ToolsRegistryLike | undefined;
  private readonly deliverer: DeliverablesDelivererLike | undefined;
  /** assistant/message 里的 image 块 → QQ 图片；未注入时不发图 */
  private readonly images: OutboundImages | undefined;
  /** 只读 git 执行器：轮末改动回执用；默认走真实 git，单测注入假实现 */
  private readonly git: GitRunner;

  public constructor(
    manager: SessionManager,
    sender: Sender,
    config: QQTermConfig,
    logger: Logger,
    toolsRegistry: ToolsRegistryLike | undefined,
    deliverer?: DeliverablesDelivererLike,
    images?: OutboundImages,
    git?: GitRunner,
  ) {
    this.manager = manager;
    this.sender = sender;
    this.config = config;
    this.logger = logger;
    this.toolsRegistry = toolsRegistry;
    this.deliverer = deliverer;
    this.images = images;
    this.git = git ?? runGit;
  }

  /** 事件分发入口 */
  public route(session: SessionLike, raw: RawSessionEvent): void {
    const event = parseEvent(raw);
    if (event === undefined) return;

    // 重试事件：计数 + 第 4 次起每条都告诉用户还在等（前三次静默，避免刷屏）
    if (event.type === 'llm/retry') {
      this.retryCounts.set(session.header.id, event);
      if (event.retry > RETRY_NOTICE_AFTER) {
        const record = this.manager.findBySessionId(session.header.id);
        if (record !== undefined) {
          void this.send(record, formatRetryNotice(event), 'sendRetryNotice');
        }
      }
      return;
    }

    const record = this.manager.findBySessionId(session.header.id);
    if (record === undefined) return;

    switch (event.type) {
      case 'assistant/message':
        this.onMessage(record, event);
        break;
      case 'tool/call':
        this.onToolCall(event);
        break;
      case 'tool/result':
        this.onToolResult(record, event);
        break;
      case 'deliverables/presented':
        this.onPresented(session.header.id, event);
        break;
      case 'turn/end':
        this.onTurnEnd(session.header.id, record, event);
        break;
    }
  }

  /**
   * 完整 assistant 消息：按内容块顺序发送，图片留在它出现的位置。
   * 文本段各自成消息，图片组交给图片转发器。
   */
  private onMessage(record: SessionRecord, event: MessageEvent): void {
    // 正文里的 ![alt](本地图片) 是模型直接写的 markdown，QQ 不渲染，换成真图片消息
    const cwd = this.manager.directoryForAgent(record.agent);
    const segments = segmentMessageContent(event.content).flatMap((segment) =>
      segment.kind === 'text' ? splitMarkdownImages(segment.text, cwd) : [segment],
    );
    this.queueSegments(record.sessionId, record, segments);
  }

  /**
   * 回放一条已经产生过的投递（\/pull）。
   *
   * 与首次发送共用同一条链：内容块切分、正文里的本地图片、链接改写、署名、
   * 分片与失败入队都走 onMessage；交付文件等正文发完再投，顺序与轮末一致。
   * 返回的 Promise 只表示已经排进本会话发送链。
   */
  async replayDelivery(record: SessionRecord, delivery: ReplayDelivery): Promise<void> {
    if (delivery.content.length > 0) {
      this.onMessage(record, { type: 'assistant/message', content: [...delivery.content] });
    }
    if (delivery.files.length === 0 || this.deliverer === undefined) return;
    const deliverer = this.deliverer;
    const pending = this.pendingText.get(record.sessionId) ?? Promise.resolve();
    await this.enqueue(record.sessionId, async () => {
      await pending;
      await deliverer.deliver(record, [...delivery.files]);
    });
  }

  /** 按顺序把片段排进发送链：文本段各发一条，图片组交给图片转发器 */
  private queueSegments(sessionId: string, record: SessionRecord, segments: readonly MessageSegment[]): void {
    for (const segment of segments) {
      if (segment.kind === 'image') {
        this.queueImages(sessionId, record, segment.refs);
        continue;
      }
      if (segment.kind === 'image-file') {
        this.queueImageFiles(sessionId, record, segment.paths);
        continue;
      }
      if (segment.text.trim() === '') continue;
      this.trackText(
        sessionId,
        this.enqueue(sessionId, () => this.sender.session(
          sessionId,
          record.replyTarget,
          this.compose(record, segment.text),
          'sendMarkdown',
        )),
      );
    }
  }

  /** 把图片发送排到本次文本之后（文本可能为空：只有图片的消息也要发出去） */
  private queueImages(sessionId: string, record: SessionRecord, refs: readonly ImageAttachmentLike[]): void {
    const sender = this.images;
    if (refs.length === 0 || sender === undefined) return;
    this.trackText(sessionId, this.enqueue(sessionId, () => sender.send(record, refs)));
  }

  /** 正文里引用的本地图片：路径已验真，交给图片转发器按本地文件发送 */
  private queueImageFiles(sessionId: string, record: SessionRecord, paths: readonly string[]): void {
    const sender = this.images;
    if (paths.length === 0 || sender === undefined) return;
    this.trackText(sessionId, this.enqueue(sessionId, () => sender.sendPaths(record, paths)));
  }

  /** 记录每会话最后一笔在途文本任务（自身吞错：错误已由 send/flush 内部记录） */
  private trackText(sessionId: string, task: Promise<void>): void {
    this.pendingText.set(sessionId, task.catch(() => {}));
  }

  /** 工具调用：仅记录，不发送（避免刷屏，等待结果） */
  private onToolCall(event: ToolCallEvent): void {
    this.toolCalls.set(event.callId, { name: event.name, args: event.arguments });
  }

  /** 工具结果：成功与失败都受 showToolResults 开关控制（失败消息里带目标与原因） */
  private onToolResult(record: SessionRecord, event: ToolResultEvent): void {
    const call = this.toolCalls.get(event.callId);
    this.toolCalls.delete(event.callId);
    if (call === undefined) return;

    if (!this.config.showToolResults) return;

    const text = formatToolResult(
      call.name,
      call.args,
      event.raw as unknown as ToolResultData,
      this.toolsRegistry,
      record.agent,
    );
    if (!text) return;

    void this.send(record, text, 'sendToolResult');
  }

  /** 收集本轮声明的交付文件：事件总是先于 turn/end 到达，轮末统一投递 */
  private onPresented(sessionId: string, event: DeliverablesPresentedEvent): void {
    if (this.config.sendFile?.sendPresentedFiles === false) return;
    let calls = this.presentedCalls.get(sessionId);
    if (calls === undefined) {
      calls = new Set();
      this.presentedCalls.set(sessionId, calls);
    }
    if (calls.has(event.callId)) return;
    calls.add(event.callId);
    const files = this.presentedFiles.get(sessionId) ?? [];
    files.push(...event.files);
    this.presentedFiles.set(sessionId, files);
  }

  /**
   * 轮次结束：文本先送达、再投递交付文件、最后清理状态，异常结束时告知用户。
   * 外层轮次失败不撤销已完成的声明（宿主契约），故失败轮的文件仍投递。
   */
  private onTurnEnd(sessionId: string, record: SessionRecord, event: TurnEndEvent): void {
    const files = this.presentedFiles.get(sessionId) ?? [];
    this.presentedFiles.delete(sessionId);
    this.presentedCalls.delete(sessionId);
    // assistant/message 已在轮内先行发送的文本可能仍在途：轮末等待其完成再投递文件
    const pending = this.pendingText.get(sessionId) ?? Promise.resolve();
    this.pendingText.delete(sessionId);

    const failure = extractTurnError(event.reason);
    const retries = this.retryCounts.get(sessionId)?.retry ?? 0;
    this.retryCounts.delete(sessionId);
    void this.enqueue(sessionId, async () => {
      await pending;
      if (failure !== undefined && !SILENT_TURN_ERROR_CODES.has(failure.code)) {
        await this.reportFailure(record, failure, retries);
      }
      if (files.length > 0 && this.deliverer !== undefined) {
        await this.deliverer.deliver(record, files);
      }
      // 交付文件之后补一条改动回执：路径链到 /diff，能取回整份文件的行再加 /get
      const changes = await this.readGitSummary(record);
      if (changes !== undefined) {
        await this.sender.session(sessionId, record.replyTarget, changes, 'sendGitSummary');
      }
      this.logger.debug(`qqterm: turn/end sessionId=${sessionId}`);
    });
  }

  /**
   * 轮末改动回执：当前工作区「此刻」的全部改动（不是本轮增量）。
   *
   * 非仓库、git 不可用、读失败、没有改动都返回 undefined——回执是附赠信息，
   * 不能因为它让这一轮的回复变成失败。
   */
  private async readGitSummary(record: SessionRecord): Promise<string | undefined> {
    const options = this.config.gitSummary as GitSummaryConfig | undefined;
    if (options !== undefined && options.enabled === false) return undefined;
    const directory = this.manager.directoryForAgent(record.agent);
    if (directory === undefined) return undefined;
    try {
      const state = await readWorktreeState(this.git, directory);
      if (state === undefined) return undefined;
      return renderGitSummary(state, { maxFiles: options?.maxFiles ?? 20 });
    } catch (err) {
      this.logger.debug(`qqterm: git summary skipped: ${errorMessage(err)}`);
      return undefined;
    }
  }

  /**
   * 轮次失败告知：可重试错误优先挂「重发 / 放弃」卡片，其余只讲原因。
   *
   * 宿主 raw 里是错误码 + JSON，直出对用户没有可执行信息；
   * 配置类失败重发也不会变好，所以不给 `/retry` 这种「下一步」。
   */
  private async reportFailure(
    record: SessionRecord,
    failure: { code: string; message: string },
    retries: number,
  ): Promise<void> {
    const channel = this.manager.retryChannel;
    if (channel !== undefined && RETRYABLE_FAILURE_CODES.has(failure.code)) {
      if (await channel.offer(record, failure, retries)) return;
    }
    const canRetry = RETRYABLE_FAILURE_CODES.has(failure.code) && (record.lastPrompt ?? '').trim() !== '';
    await this.sender.session(
      record.sessionId,
      record.replyTarget,
      this.compose(record, formatTurnFailure(failure, canRetry)),
      'sendTurnEndError',
    );
  }

  /**
   * 每会话发送链：同一会话的分片连续发送，不与别的会话交错。
   * 任务内部不要再调用 `send()`（会再次入队并等待自己），直接调 sender。
   */
  private enqueue(sessionId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.sendChains.get(sessionId) ?? Promise.resolve();
    const next = previous.then(task).catch((err: unknown) => {
      this.logger.error(`qqterm: send chain failed: ${errorMessage(err)}`);
    });
    this.sendChains.set(sessionId, next);
    void next.then(() => {
      if (this.sendChains.get(sessionId) === next) this.sendChains.delete(sessionId);
    });
    return next;
  }

  /**
   * 组装正文：本地文件链接换成 /get 命令。
   *
   * 署名不在这里做——sender.session 统一加来源行与尾部动作行，避免两条路径各写一遍。
   */
  private compose(record: SessionRecord, text: string): string {
    return rewriteLocalFileLinks(text, this.manager.directoryForAgent(record.agent));
  }

  /** 统一发送：入队 → 组装 → 交给发送端口（署名 / 分片 / 入队重试都在端口里） */
  private send(record: SessionRecord, text: string, tag: string): Promise<void> {
    return this.enqueue(record.sessionId, () => this.sender.session(
      record.sessionId,
      record.replyTarget,
      this.compose(record, text),
      tag,
    ));
  }

  /** 网络恢复：把积压在队列里的消息按原顺序补发 */
  public async flushPending(): Promise<void> {
    await this.sender.flush();
  }

  /** 渠道失效：积压消息不会再送达 */
  public clearPending(): void {
    this.sender.clear();
  }

  public hasPendingDelivery(sessionId?: string): boolean {
    return this.sender.hasPending(sessionId);
  }
}

/** 传入的是发送端口还是裸 bot：端口有 session/text，裸 bot 只有 sendMarkdown */
function isSender(value: Sender | QQBotSender): value is Sender {
  return typeof (value as Sender).session === 'function' && typeof (value as Sender).text === 'function';
}

/** 从 SessionManager 取署名需要的三件事（可选服务缺失时按单会话部署兜底） */
function sessionViewOf(manager: SessionManager): SessionView {
  const optional = manager as unknown as {
    sessionTitle?(sessionId: string): string | undefined;
    workspaceRegistryAvailable?(): boolean;
    isRunningSession?(sessionId: string): boolean;
    sessionReferencesAvailable?(): boolean;
  };
  return {
    isCurrent: (sessionId) => manager.isCurrentSession(sessionId),
    titleOf: (sessionId) => optional.sessionTitle?.(sessionId),
    // 归档入口只在部署有 workspaceRegistry 时给：没有该服务时命令不认这个子命令
    canArchive: () => optional.workspaceRegistryAvailable?.() ?? false,
    // 停止入口只在会话确实在生成时给：空闲会话点了也没东西可停
    isRunning: (sessionId) => optional.isRunningSession?.(sessionId) ?? false,
    // 引用入口只在部署有跨会话引用时给：没有该服务时 mention 只是普通文本
    canReference: () => optional.sessionReferencesAvailable?.() ?? false,
  };
}

/**
 * 创建出站事件处理器
 *
 * 返回事件入口，注册到 ctx.on('session/event')。
 * sender 传 Sender（bootstrap 用）或裸 bot（单测 / 直接调用）：裸 bot 会在内部
 * 组装发送端口与失败队列，行为与 bootstrap 一致。
 * toolsRegistry 用于工具结果的结构化展示；deliverer 用于轮末投递 present 声明的交付文件；
 * images 用于把 assistant/message 里的 image 块与正文引用的本地图片发成 QQ 图片。
 */
export function createOutboundHandler(
  manager: SessionManager,
  sender: Sender | QQBotSender,
  config: QQTermConfig,
  logger: Logger,
  toolsRegistry?: ToolsRegistryLike,
  deliverer?: DeliverablesDelivererLike,
  images?: OutboundImages,
  onChannelBroken?: (reason: string) => void,
  git?: GitRunner,
): OutboundHandlers {
  // 只给 bot 时：内部自建端口与队列，鉴权失败仍能通过 onChannelBroken 上报
  const port = isSender(sender)
    ? sender
    : createSender({
      bot: sender,
      config,
      logger,
      sessions: sessionViewOf(manager),
      outbox: new Outbox({ logger, ...(onChannelBroken === undefined ? {} : { onChannelBroken }) }),
    });
  const router = new OutboundRouter(
    manager,
    port,
    config,
    logger,
    toolsRegistry,
    deliverer,
    images,
    git,
  );
  return {
    routeSessionEvent: (session, event) => router.route(session, event),
    flushPending: () => router.flushPending(),
    clearPending: () => router.clearPending(),
    hasPendingDelivery: (sessionId) => router.hasPendingDelivery(sessionId),
    replayDelivery: (record, delivery) => router.replayDelivery(record, delivery),
  };
}
