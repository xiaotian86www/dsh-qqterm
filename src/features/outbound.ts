import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import type { OutboundPort } from './ports.ts';
import { type SessionPresenter, type SessionView } from './session-source.ts';
import { formatToolResult, type ToolResultData } from './tool-presenter.ts';
import type { SessionManager } from './session/session-manager.ts';
import type { SessionRecord } from './session/types.ts';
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
  type MessageContentBlock,
  type RawSessionEvent,
  type RetryEvent,
} from './events.ts';
import { errorMessage } from '../errors.ts';
import { closeOpenFence } from './text/markdown-fence.ts';
import type { HostPort } from './host-port.ts';

export interface OutboundFeature {
  /** 功能层自己注册宿主回调；装配处只把订阅入口交进来。 */
  install(host: HostPort): void;
  routeSessionEvent(sessionId: string, event: RawSessionEvent): Promise<void>;
  replayDelivery(record: SessionRecord, delivery: ReplayDelivery): Promise<void>;
}

export interface ReplayDelivery {
  content: readonly MessageContentBlock[];
}

interface ToolCallRecord {
  name: string;
  args: string;
}

const SILENT_TURN_ERROR_CODES = new Set(['STREAM_CLOSED']);

class OutboundRouter {
  private readonly toolCalls = new Map<string, ToolCallRecord>();
  private readonly retryCounts = new Map<string, RetryEvent>();
  private readonly manager: SessionManager;
  private readonly sender: Pick<OutboundPort, 'text' | 'file' | 'image'>;
  private readonly config: QQTermConfig;
  private readonly logger: Logger;
  private readonly present: SessionPresenter;
  /** 发卡要等署名，事件处理保持同步，实际投递按到达顺序串行 */
  private deliveries: Promise<void> = Promise.resolve();

  public constructor(
    manager: SessionManager,
    sender: Pick<OutboundPort, 'text' | 'file' | 'image'>,
    config: QQTermConfig,
    logger: Logger,
    present: SessionPresenter,
  ) {
    this.manager = manager;
    this.sender = sender;
    this.config = config;
    this.logger = logger;
    this.present = present;
  }

  public route(sessionId: string, raw: RawSessionEvent): Promise<void> {
    const event = parseEvent(raw);
    if (event === undefined) return Promise.resolve();

    if (event.type === 'llm/retry') {
      this.retryCounts.set(sessionId, event);
      if (event.retry > RETRY_NOTICE_AFTER) {
        const record = this.manager.findBySessionId(sessionId);
        if (record !== undefined) {
          return this.enqueue(() => this.send(record, formatRetryNotice(event)), `notice sessionId=${sessionId}`);
        }
      }
      return Promise.resolve();
    }

    const record = this.manager.findBySessionId(sessionId);
    if (record === undefined) return Promise.resolve();

    switch (event.type) {
      case 'assistant/message':
        return this.onMessage(record, event);
      case 'tool/call':
        this.onToolCall(event);
        return Promise.resolve();
      case 'tool/result':
        return this.onToolResult(record, event);
      case 'turn/end':
        return this.onTurnEnd(sessionId, record, event);
    }
    return Promise.resolve();
  }

  private onMessage(record: SessionRecord, event: MessageEvent): Promise<void> {
    const cwd = this.manager.directoryForAgent(record.agent);
    const segments = segmentMessageContent(event.content)
      .flatMap((segment) => (segment.kind === 'text' ? splitMarkdownImages(segment.text, cwd) : [segment]))
      .map((segment) => {
        if (segment.kind !== 'text') return segment;
        const closed = closeOpenFence(segment.text);
        if (closed !== segment.text) {
          this.logger.warn(`qqterm: 模型正文的围栏没有闭合，已补上收尾（会话 ${record.sessionId}）`);
        }
        return { ...segment, text: rewriteLocalFileLinks(closed, cwd, record.sessionId) };
      });
    return this.enqueue(() => this.queueSegments(record, segments), `message sessionId=${record.sessionId}`);
  }

  async replayDelivery(record: SessionRecord, delivery: ReplayDelivery): Promise<void> {
    if (delivery.content.length > 0) {
      const event = parseEvent({
        type: 'assistant/message',
        data: { message: { content: [...delivery.content] } },
      });
      if (event?.type === 'assistant/message') return this.onMessage(record, event);
    }
    return Promise.resolve();
  }

  private async queueSegments(record: SessionRecord, segments: readonly MessageSegment[]): Promise<void> {
    const lastText = segments.reduce(
      (last, segment, index) => (segment.kind === 'text' && segment.text.trim() !== '' ? index : last),
      -1,
    );
    for (const [index, segment] of segments.entries()) {
      if (segment.kind === 'image') {
        this.queueImages(segment.refs);
        continue;
      }
      if (segment.kind === 'image-file') {
        this.queueImageFiles(segment.paths);
        continue;
      }
      if (segment.text.trim() === '') continue;
      this.sender.text(await this.present(record.sessionId, segment.text, index === lastText));
    }
  }

  private queueImages(images: ReadonlyArray<{ mediaType: string; bytes: Uint8Array }>): void {
    for (const image of images) {
      this.sender.image(image.bytes);
    }
  }

  private queueImageFiles(paths: readonly string[]): void {
    for (const path of paths) {
      this.sender.file(path);
    }
  }

  private onToolCall(event: ToolCallEvent): void {
    this.toolCalls.set(event.callId, { name: event.name, args: event.arguments });
  }

  private onToolResult(record: SessionRecord, event: ToolResultEvent): Promise<void> {
    const call = this.toolCalls.get(event.callId);
    this.toolCalls.delete(event.callId);
    if (call === undefined) return Promise.resolve();

    if (!this.config.showToolResults) return Promise.resolve();

    const text = formatToolResult(
      call.name,
      call.args,
      event.raw as unknown as ToolResultData,
      () => this.manager.presentToolResult(record.sessionId, call.name, call.args, event.raw),
    );
    if (!text) return Promise.resolve();

    return this.enqueue(() => this.send(record, text), `tool result sessionId=${record.sessionId}`);
  }

  private onTurnEnd(sessionId: string, record: SessionRecord, event: TurnEndEvent): Promise<void> {
    const failure = extractTurnError(event.reason);
    const retries = this.retryCounts.get(sessionId)?.retry ?? 0;
    this.retryCounts.delete(sessionId);
    return this.enqueue(() => this.finishTurn(sessionId, record, failure, retries), `turn end sessionId=${sessionId}`);
  }

  private async finishTurn(
    sessionId: string,
    record: SessionRecord,
    failure: { code: string; message: string } | undefined,
    retries: number,
  ): Promise<void> {
    if (failure !== undefined && !SILENT_TURN_ERROR_CODES.has(failure.code)) {
      await this.reportFailure(record, failure, retries);
    }
    this.logger.debug(`qqterm: turn/end sessionId=${sessionId}`);
  }

  private async reportFailure(
    record: SessionRecord,
    failure: { code: string; message: string },
    retries: number,
  ): Promise<void> {
    if (RETRYABLE_FAILURE_CODES.has(failure.code)
      && await this.manager.offerRetry(record, failure, retries)) return;
    const canRetry = RETRYABLE_FAILURE_CODES.has(failure.code) && (record.lastPrompt ?? '').trim() !== '';
    await this.send(record, formatTurnFailure(failure, canRetry));
  }


  private compose(record: SessionRecord, text: string): string {
    return rewriteLocalFileLinks(text, this.manager.directoryForAgent(record.agent), record.sessionId);
  }

  private async send(record: SessionRecord, text: string): Promise<void> {
    this.sender.text(await this.present(record.sessionId, this.compose(record, text)));
  }

  private enqueue(task: () => Promise<void>, context: string): Promise<void> {
    const next = this.deliveries.then(task);
    this.deliveries = next.catch((err: unknown) => {
      this.logger.error(`qqterm: outbound delivery failed (${context}): ${errorMessage(err)}`);
    });
    return this.deliveries;
  }

}

export function sessionViewOf(manager: SessionManager): SessionView {
  return {
    isCurrent: (sessionId) => manager.isCurrentSession(sessionId),
    titleOf: (sessionId) => manager.sessionTitle(sessionId),
    canArchive: () => manager.workspaceRegistryAvailable(),
    canReference: () => manager.sessionReferencesAvailable(),
  };
}

export function createOutboundRouter(
  manager: SessionManager,
  sender: Pick<OutboundPort, 'text' | 'file' | 'image'>,
  config: QQTermConfig,
  logger: Logger,
  present: SessionPresenter,
): OutboundFeature {
  const router = new OutboundRouter(
    manager,
    sender,
    config,
    logger,
    present,
  );
  const feature: OutboundFeature = {
    install(host) {
      host.onSessionEvent((sessionId, event) => {
        try {
          void feature.routeSessionEvent(sessionId, event).catch((err: unknown) => {
            logger.error(`qqterm: 会话事件处理失败 sessionId=${sessionId} type=${event.type}: ${errorMessage(err)}`);
          });
        } catch (err) {
          logger.error(`qqterm: 会话事件处理失败 sessionId=${sessionId} type=${event.type}: ${errorMessage(err)}`);
        }
      });
    },
    routeSessionEvent: (sessionId, event) => router.route(sessionId, event),
    replayDelivery: (record, delivery) => router.replayDelivery(record, delivery),
  };
  return feature;
}
