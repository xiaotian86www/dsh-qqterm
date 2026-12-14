/**
 * 出站路由 — session/event → QQ 消息；功能层只按事件顺序提交，不重试、不改写内容。
 */
import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import type { Send } from './ports.ts';
import { sessionDiffLink, type SessionView } from './session-source.ts';
import { formatToolResult, type ToolsRegistryLike, type ToolResultData } from './tool-presenter.ts';
import type { DeliverablesDelivererLike } from './deliverables.ts';
import type { RetryChannel } from './retry-channel.ts';
import {
  segmentMessageContent,
  splitMarkdownImages,
  type MessageSegment,
} from './outbound-images.ts';
import { rewriteLocalFileLinks } from './file-links.ts';
import {
  RETRY_NOTICE_AFTER,
  RETRYABLE_FAILURE_CODES,
  formatRetryNotice,
  formatTurnFailure,
} from './retry-renderer.ts';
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
  type SessionEventPreparer,
  type RetryEvent,
} from './events.ts';
import { errorMessage } from '../shared/utils.ts';
import { closeOpenFence } from '../shared/markdown-chunk.ts';

export type { ToolsRegistryLike } from './tool-presenter.ts';

/** 出站只按会话 id、宿主 agent 与最近提示词工作；功能层不认会话记录类型 */
export interface SessionRecordLike {
  sessionId: string;
  agent: unknown;
  lastPrompt?: string;
}

/** 出站要用的会话能力；由会话层实现，装配处原样传入 */
export interface SessionManagerLike {
  findBySessionId(sessionId: string): SessionRecordLike | undefined;
  directoryForAgent(agent: unknown): string | undefined;
  isCurrentSession(sessionId: string): boolean;
  retryChannel?: RetryChannel;
  /** 会话标题（非当前会话来源行用）；缺省时只有 id */
  sessionTitle?(sessionId: string): string | undefined;
  workspaceRegistryAvailable?(): boolean;
  sessionReferencesAvailable?(): boolean;
}

export interface OutboundHost {
  on(
    event: string,
    handler: (...args: unknown[]) => void,
    options?: { global?: boolean },
  ): unknown;
  prepareEvent?: SessionEventPreparer;
}

export interface OutboundFeature {
  /** 功能层自己注册宿主回调；装配处只把订阅入口交进来。 */
  install(host: OutboundHost): void;
  routeSessionEvent(session: SessionLike, event: RawSessionEvent): void;
  replayDelivery(record: SessionRecordLike, delivery: ReplayDelivery): Promise<void>;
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
  private readonly manager: SessionManagerLike;
  private readonly sender: Send;
  private readonly config: QQTermConfig;
  private readonly logger: Logger;
  private readonly toolsRegistry: ToolsRegistryLike | undefined;
  private readonly deliverer: DeliverablesDelivererLike | undefined;
  private readonly preparer: SessionEventPreparer;

  public constructor(
    manager: SessionManagerLike,
    sender: Send,
    config: QQTermConfig,
    logger: Logger,
    toolsRegistry: ToolsRegistryLike | undefined,
    deliverer: DeliverablesDelivererLike | undefined,
    preparer: SessionEventPreparer,
  ) {
    this.manager = manager;
    this.sender = sender;
    this.config = config;
    this.logger = logger;
    this.toolsRegistry = toolsRegistry;
    this.deliverer = deliverer;
    this.preparer = preparer;
  }

  public route(session: SessionLike, raw: RawSessionEvent): void {
    const event = parseEvent(raw);
    if (event === undefined) return;

    if (event.type === 'llm/retry') {
      this.retryCounts.set(session.header.id, event);
      if (event.retry > RETRY_NOTICE_AFTER) {
        const record = this.manager.findBySessionId(session.header.id);
        if (record !== undefined) {
          this.send(record, formatRetryNotice(event));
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

  private onMessage(record: SessionRecordLike, event: MessageEvent): void {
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

  async replayDelivery(record: SessionRecordLike, delivery: ReplayDelivery): Promise<void> {
    if (delivery.content.length > 0) {
      const prepared = await this.preparer({
        type: 'assistant/message',
        data: { message: { content: [...delivery.content] } },
      });
      const event = parseEvent(prepared);
      if (event?.type === 'assistant/message') this.onMessage(record, event);
    }
    if (delivery.files.length === 0 || this.deliverer === undefined) return;
    this.fire('files', this.deliverer.deliver(record, [...delivery.files]));
  }

  private queueSegments(record: SessionRecordLike, segments: readonly MessageSegment[]): void {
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
      this.sender.text(record.sessionId, this.replyBody(record, segment.text, index === lastText));
    }
  }

  private queueImages(record: SessionRecordLike, images: ReadonlyArray<{ mediaType: string; bytes: Uint8Array }>): void {
    for (const image of images) {
      this.sender.image(record.sessionId, image.mediaType, image.bytes);
    }
  }

  private queueImageFiles(record: SessionRecordLike, paths: readonly string[]): void {
    for (const path of paths) {
      this.sender.file(record.sessionId, path);
    }
  }

  private fire(what: string, work: Promise<unknown>): void {
    void work.catch((err: unknown) => {
      this.logger.error(`qqterm: ${what} failed: ${errorMessage(err)}`);
    });
  }

  private onToolCall(event: ToolCallEvent): void {
    this.toolCalls.set(event.callId, { name: event.name, args: event.arguments });
  }

  private onToolResult(record: SessionRecordLike, event: ToolResultEvent): void {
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

    this.send(record, text);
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
  private onTurnEnd(sessionId: string, record: SessionRecordLike, event: TurnEndEvent): void {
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
    record: SessionRecordLike,
    files: readonly PresentedFileRef[],
    failure: { code: string; message: string } | undefined,
    retries: number,
  ): Promise<void> {
    const deliverer = this.deliverer;
    try {
      if (failure !== undefined && !SILENT_TURN_ERROR_CODES.has(failure.code)) {
        // 不要把它包进 order 的任务里：任务内部再进同一条链会等自己。
        this.reportFailure(record, failure, retries);
      }
      if (files.length > 0 && deliverer !== undefined) {
        this.fire('files', deliverer.deliver(record, [...files]));
      }
      this.logger.debug(`qqterm: turn/end sessionId=${sessionId}`);
    } catch (err) {
      this.logger.error(`qqterm: turn end delivery failed: ${errorMessage(err)}`);
    }
  }

  private reportFailure(
    record: SessionRecordLike,
    failure: { code: string; message: string },
    retries: number,
  ): void {
    const channel = this.manager.retryChannel;
    if (channel !== undefined && RETRYABLE_FAILURE_CODES.has(failure.code)
      && channel.offer(record, failure, retries)) return;
    const canRetry = RETRYABLE_FAILURE_CODES.has(failure.code) && (record.lastPrompt ?? '').trim() !== '';
    this.sender.text(record.sessionId, this.compose(record, formatTurnFailure(failure, canRetry)));
  }


  private compose(record: SessionRecordLike, text: string): string {
    return rewriteLocalFileLinks(text, this.manager.directoryForAgent(record.agent));
  }

  private replyBody(record: SessionRecordLike, text: string, withFooter: boolean): string {
    const body = this.compose(record, text);
    if (!withFooter || !this.manager.isCurrentSession(record.sessionId)) return body;
    return `${body}\n\n${sessionDiffLink(record.sessionId)}`;
  }

  private send(record: SessionRecordLike, text: string): void {
    this.sender.text(record.sessionId, this.compose(record, text));
  }

}

export function sessionViewOf(manager: SessionManagerLike): SessionView {
  return {
    isCurrent: (sessionId) => manager.isCurrentSession(sessionId),
    titleOf: (sessionId) => manager.sessionTitle?.(sessionId),
    canArchive: () => manager.workspaceRegistryAvailable?.() ?? false,
    canReference: () => manager.sessionReferencesAvailable?.() ?? false,
  };
}

export function createOutboundRouter(
  manager: SessionManagerLike,
  sender: Send,
  config: QQTermConfig,
  logger: Logger,
  toolsRegistry?: ToolsRegistryLike,
  deliverer?: DeliverablesDelivererLike,
): OutboundFeature {
  let prepareEvent: SessionEventPreparer | undefined;
  const router = new OutboundRouter(
    manager,
    sender,
    config,
    logger,
    toolsRegistry,
    deliverer,
    async (event) => (prepareEvent === undefined ? event : prepareEvent(event)),
  );
  const feature: OutboundFeature = {
    install(host) {
      prepareEvent = host.prepareEvent;
      // session/event 按 agent 作用域派发；根作用域必须带 global 才收得到所有已获取会话的事件。
      host.on('session/event', (async (session: SessionLike, event: RawSessionEvent): Promise<void> => {
        const prepared = prepareEvent === undefined ? event : await prepareEvent(event);
        feature.routeSessionEvent(session, prepared);
      }) as (...args: unknown[]) => void, { global: true });
    },
    routeSessionEvent: (session, event) => router.route(session, event),
    replayDelivery: (record, delivery) => router.replayDelivery(record, delivery),
  };
  return feature;
}