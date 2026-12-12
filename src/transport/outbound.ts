/**
 * 出站路由 — session/event → QQ 消息；只按事件顺序提交，不重试、不改写内容。
 */
import type { SessionManager, SessionRecord } from '../session/index.ts';
import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { NO_TTL, type Outbound, type SessionView } from './send.ts';
import type { Fate } from './delivery.ts';
import { sessionDiffLink } from './session-source.ts';
import type { DiscardReason } from './outbox.ts';
import { imageNotice } from './channel.ts';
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
import { closeOpenFence } from '../shared/markdown-chunk.ts';

export type { ToolsRegistryLike } from './tool-presenter.ts';

export type { QQBotSender } from './send.ts';

export interface OutboundHandlers {
  routeSessionEvent(session: SessionLike, event: RawSessionEvent): void;
  flushPending(): Promise<void>;
  clearPending(): void;
  replayDelivery(record: SessionRecord, delivery: ReplayDelivery): Promise<void>;
}

export interface ReplayDelivery {
  content: readonly MessageContentBlock[];
  files: readonly PresentedFileRef[];
}

export interface SessionLike {
  header: { id: string };
}

interface ToolCallRecord {
  name: string;
  args: string;
}

const SILENT_TURN_ERROR_CODES = new Set(['STREAM_CLOSED']);

class OutboundRouter {
  private readonly toolCalls = new Map<string, ToolCallRecord>();
  private readonly presentedFiles = new Map<string, PresentedFileRef[]>();
  private readonly presentedCalls = new Map<string, Set<string>>();
  private readonly retryCounts = new Map<string, RetryEvent>();
  private readonly manager: SessionManager;
  private readonly sender: Outbound;
  private readonly config: QQTermConfig;
  private readonly logger: Logger;
  private readonly toolsRegistry: ToolsRegistryLike | undefined;
  private readonly deliverer: DeliverablesDelivererLike | undefined;
  private readonly images: OutboundImages | undefined;

  public constructor(
    manager: SessionManager,
    sender: Outbound,
    config: QQTermConfig,
    logger: Logger,
    toolsRegistry: ToolsRegistryLike | undefined,
    deliverer?: DeliverablesDelivererLike,
    images?: OutboundImages,
  ) {
    this.manager = manager;
    this.sender = sender;
    this.config = config;
    this.logger = logger;
    this.toolsRegistry = toolsRegistry;
    this.deliverer = deliverer;
    this.images = images;
  }

  public route(session: SessionLike, raw: RawSessionEvent): void {
    const event = parseEvent(raw);
    if (event === undefined) return;

    if (event.type === 'llm/retry') {
      this.retryCounts.set(session.header.id, event);
      if (event.retry > RETRY_NOTICE_AFTER) {
        const record = this.manager.findBySessionId(session.header.id);
        if (record !== undefined) {
          void this.send(record, formatRetryNotice(event));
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

  private onMessage(record: SessionRecord, event: MessageEvent): void {
    const cwd = this.manager.directoryForAgent(record.agent);
    const segments = segmentMessageContent(event.content)
      .flatMap((segment) => (segment.kind === 'text' ? splitMarkdownImages(segment.text, cwd) : [segment]))
      .map((segment) => {
        if (segment.kind !== 'text') return segment;
        const text = closeOpenFence(segment.text);
        if (text === segment.text) return segment;
        this.logger.warn(`qqterm: 模型正文的围栏没有闭合，已补上收尾（会话 ${record.sessionId}）`);
        return { ...segment, text };
      });
    this.queueSegments(record, segments);
  }

  async replayDelivery(record: SessionRecord, delivery: ReplayDelivery): Promise<void> {
    if (delivery.content.length > 0) {
      this.onMessage(record, { type: 'assistant/message', content: [...delivery.content] });
    }
    if (delivery.files.length === 0 || this.deliverer === undefined) return;
    this.fire('files', this.deliverer.deliver(record, [...delivery.files]));
  }

  private queueSegments(record: SessionRecord, segments: readonly MessageSegment[]): void {
    const lastText = segments.reduce(
      (last, segment, index) => (segment.kind === 'text' && segment.text.trim() !== '' ? index : last),
      -1,
    );
    for (const [index, segment] of segments.entries()) {
      if (segment.kind === 'image') {
        this.queueImages(record, segment.refs);
        continue;
      }
      if (segment.kind === 'image-file') {
        this.queueImageFiles(record, segment.paths);
        continue;
      }
      if (segment.text.trim() === '') continue;
      this.fire('text', this.sender.sendText(
        this.replyBody(record, segment.text, index === lastText),
        NO_TTL,
        record.sessionId,
      ));
    }
  }

  private queueImages(record: SessionRecord, refs: readonly ImageAttachmentLike[]): void {
    const sender = this.images;
    if (sender === undefined) return;
    for (const ref of refs) {
      this.trackImageSend(record, this.sender.sendTask(
        record.sessionId,
        'image',
        () => sender.send(ref),
        (fault) => this.announceImageDrop(record, fault),
      ));
    }
  }

  private queueImageFiles(record: SessionRecord, paths: readonly string[]): void {
    const sender = this.images;
    if (sender === undefined) return;
    for (const path of paths) {
      this.trackImageSend(record, this.sender.sendTask(
        record.sessionId,
        'image',
        () => sender.sendPath(path),
        (fault) => this.announceImageDrop(record, fault),
      ));
    }
  }

  private trackImageSend(record: SessionRecord, job: Promise<Fate>): void {
    this.fire('images', job.then((fate) => {
      if (fate.state === 'undelivered') this.announceImageDrop(record, fate.reason);
      return fate;
    }));
  }

  private announceImageDrop(record: SessionRecord, fault: DiscardReason): void {
    const notice = imageNotice(fault);
    if (notice === undefined) {
      this.logger.warn(`qqterm: 图片补发时被丢弃（会话 ${record.sessionId}，${fault}）`);
      return;
    }
    this.fire('images', this.sender.sendText(notice, NO_TTL, record.sessionId));
  }

  private fire(what: string, work: Promise<unknown>): void {
    void work.catch((err: unknown) => {
      this.logger.error(`qqterm: ${what} failed: ${errorMessage(err)}`);
    });
  }

  private onToolCall(event: ToolCallEvent): void {
    this.toolCalls.set(event.callId, { name: event.name, args: event.arguments });
  }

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

    void this.send(record, text);
  }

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

  // 外层轮次失败不撤销已完成的声明（宿主契约），失败轮的文件仍投递。
  private onTurnEnd(sessionId: string, record: SessionRecord, event: TurnEndEvent): void {
    const files = this.presentedFiles.get(sessionId) ?? [];
    this.presentedFiles.delete(sessionId);
    this.presentedCalls.delete(sessionId);

    const failure = extractTurnError(event.reason);
    const retries = this.retryCounts.get(sessionId)?.retry ?? 0;
    this.retryCounts.delete(sessionId);
    void this.finishTurn(sessionId, record, files, failure, retries);
  }

  private async finishTurn(
    sessionId: string,
    record: SessionRecord,
    files: readonly PresentedFileRef[],
    failure: { code: string; message: string } | undefined,
    retries: number,
  ): Promise<void> {
    const deliverer = this.deliverer;
    try {
      if (failure !== undefined && !SILENT_TURN_ERROR_CODES.has(failure.code)) {
        // 不要把它包进 order 的任务里：任务内部再进同一条链会等自己。
        await this.reportFailure(record, failure, retries);
      }
      if (files.length > 0 && deliverer !== undefined) {
        this.fire('files', deliverer.deliver(record, [...files]));
      }
      this.logger.debug(`qqterm: turn/end sessionId=${sessionId}`);
    } catch (err) {
      this.logger.error(`qqterm: turn end delivery failed: ${errorMessage(err)}`);
    }
  }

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
    await this.sender.sendText(
      this.compose(record, formatTurnFailure(failure, canRetry)),
      NO_TTL,
      record.sessionId,
    );
  }


  private compose(record: SessionRecord, text: string): string {
    return rewriteLocalFileLinks(text, this.manager.directoryForAgent(record.agent));
  }

  private replyBody(record: SessionRecord, text: string, withFooter: boolean): string {
    const body = this.compose(record, text);
    if (!withFooter || !this.manager.isCurrentSession(record.sessionId)) return body;
    return `${body}\n\n${sessionDiffLink(record.sessionId)}`;
  }

  private async send(record: SessionRecord, text: string): Promise<void> {
    await this.sender.sendText(this.compose(record, text), NO_TTL, record.sessionId);
  }

  public async flushPending(): Promise<void> {
    await this.sender.flush();
  }

  public clearPending(): void {
    this.sender.drop();
  }

}

export function sessionViewOf(manager: SessionManager): SessionView {
  const optional = manager as unknown as {
    sessionTitle?(sessionId: string): string | undefined;
    workspaceRegistryAvailable?(): boolean;
    sessionReferencesAvailable?(): boolean;
  };
  return {
    isCurrent: (sessionId) => manager.isCurrentSession(sessionId),
    titleOf: (sessionId) => optional.sessionTitle?.(sessionId),
    canArchive: () => optional.workspaceRegistryAvailable?.() ?? false,
    canReference: () => optional.sessionReferencesAvailable?.() ?? false,
  };
}

export function createOutboundHandler(
  manager: SessionManager,
  sender: Outbound,
  config: QQTermConfig,
  logger: Logger,
  toolsRegistry?: ToolsRegistryLike,
  deliverer?: DeliverablesDelivererLike,
  images?: OutboundImages,
): OutboundHandlers {
  const router = new OutboundRouter(
    manager,
    sender,
    config,
    logger,
    toolsRegistry,
    deliverer,
    images,
  );
  return {
    routeSessionEvent: (session, event) => router.route(session, event),
    flushPending: () => router.flushPending(),
    clearPending: () => router.clearPending(),
    replayDelivery: (record, delivery) => router.replayDelivery(record, delivery),
  };
}
