import { formatToolResult } from "./tool-presenter.js";
import { segmentMessageContent, splitMarkdownImages, } from "./outbound-images.js";
import { rewriteLocalFileLinks } from "./file-links.js";
import { RETRY_NOTICE_AFTER, RETRYABLE_FAILURE_CODES, formatRetryNotice, formatTurnFailure, } from "./retry-renderer.js";
import { parseEvent, extractTurnError, } from "./events.js";
import { errorMessage } from "../errors.js";
import { closeOpenFence } from "./text/markdown-fence.js";
const SILENT_TURN_ERROR_CODES = new Set(['STREAM_CLOSED']);
class OutboundRouter {
    toolCalls = new Map();
    retryCounts = new Map();
    manager;
    sender;
    config;
    logger;
    present;
    /** 发卡要等署名，事件处理保持同步，实际投递按到达顺序串行 */
    deliveries = Promise.resolve();
    constructor(manager, sender, config, logger, present) {
        this.manager = manager;
        this.sender = sender;
        this.config = config;
        this.logger = logger;
        this.present = present;
    }
    route(sessionId, raw) {
        const event = parseEvent(raw);
        if (event === undefined)
            return Promise.resolve();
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
        if (record === undefined)
            return Promise.resolve();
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
    onMessage(record, event) {
        const cwd = this.manager.directoryForAgent(record.agent);
        const segments = segmentMessageContent(event.content)
            .flatMap((segment) => (segment.kind === 'text' ? splitMarkdownImages(segment.text, cwd) : [segment]))
            .map((segment) => {
            if (segment.kind !== 'text')
                return segment;
            const closed = closeOpenFence(segment.text);
            if (closed !== segment.text) {
                this.logger.warn(`qqterm: 模型正文的围栏没有闭合，已补上收尾（会话 ${record.sessionId}）`);
            }
            return { ...segment, text: rewriteLocalFileLinks(closed, cwd, record.sessionId) };
        });
        return this.enqueue(() => this.queueSegments(record, segments), `message sessionId=${record.sessionId}`);
    }
    async replayDelivery(record, delivery) {
        if (delivery.content.length > 0) {
            const event = parseEvent({
                type: 'assistant/message',
                data: { message: { content: [...delivery.content] } },
            });
            if (event?.type === 'assistant/message')
                return this.onMessage(record, event);
        }
        return Promise.resolve();
    }
    async queueSegments(record, segments) {
        const lastText = segments.reduce((last, segment, index) => (segment.kind === 'text' && segment.text.trim() !== '' ? index : last), -1);
        for (const [index, segment] of segments.entries()) {
            if (segment.kind === 'image') {
                this.queueImages(segment.refs);
                continue;
            }
            if (segment.kind === 'image-file') {
                this.queueImageFiles(segment.paths);
                continue;
            }
            if (segment.text.trim() === '')
                continue;
            this.sender.text(await this.present(record.sessionId, segment.text, index === lastText));
        }
    }
    queueImages(images) {
        for (const image of images) {
            this.sender.image(image.bytes);
        }
    }
    queueImageFiles(paths) {
        for (const path of paths) {
            this.sender.file(path);
        }
    }
    onToolCall(event) {
        this.toolCalls.set(event.callId, { name: event.name, args: event.arguments });
    }
    onToolResult(record, event) {
        const call = this.toolCalls.get(event.callId);
        this.toolCalls.delete(event.callId);
        if (call === undefined)
            return Promise.resolve();
        if (!this.config.showToolResults)
            return Promise.resolve();
        const text = formatToolResult(call.name, call.args, event.raw, () => this.manager.presentToolResult(record.sessionId, call.name, call.args, event.raw));
        if (!text)
            return Promise.resolve();
        return this.enqueue(() => this.send(record, text), `tool result sessionId=${record.sessionId}`);
    }
    onTurnEnd(sessionId, record, event) {
        const failure = extractTurnError(event.reason);
        const retries = this.retryCounts.get(sessionId)?.retry ?? 0;
        this.retryCounts.delete(sessionId);
        return this.enqueue(() => this.finishTurn(sessionId, record, failure, retries), `turn end sessionId=${sessionId}`);
    }
    async finishTurn(sessionId, record, failure, retries) {
        if (failure !== undefined && !SILENT_TURN_ERROR_CODES.has(failure.code)) {
            await this.reportFailure(record, failure, retries);
        }
        this.logger.debug(`qqterm: turn/end sessionId=${sessionId}`);
    }
    async reportFailure(record, failure, retries) {
        if (RETRYABLE_FAILURE_CODES.has(failure.code)
            && await this.manager.offerRetry(record, failure, retries))
            return;
        const canRetry = RETRYABLE_FAILURE_CODES.has(failure.code) && (record.lastPrompt ?? '').trim() !== '';
        await this.send(record, formatTurnFailure(failure, canRetry));
    }
    compose(record, text) {
        return rewriteLocalFileLinks(text, this.manager.directoryForAgent(record.agent), record.sessionId);
    }
    async send(record, text) {
        this.sender.text(await this.present(record.sessionId, this.compose(record, text)));
    }
    enqueue(task, context) {
        const next = this.deliveries.then(task);
        this.deliveries = next.catch((err) => {
            this.logger.error(`qqterm: outbound delivery failed (${context}): ${errorMessage(err)}`);
        });
        return this.deliveries;
    }
}
export function sessionViewOf(manager) {
    return {
        isCurrent: (sessionId) => manager.isCurrentSession(sessionId),
        titleOf: (sessionId) => manager.sessionTitle(sessionId),
        canArchive: () => manager.workspaceRegistryAvailable(),
        canReference: () => manager.sessionReferencesAvailable(),
    };
}
export function createOutboundRouter(manager, sender, config, logger, present) {
    const router = new OutboundRouter(manager, sender, config, logger, present);
    const feature = {
        install(host) {
            host.onSessionEvent((sessionId, event) => {
                try {
                    void feature.routeSessionEvent(sessionId, event).catch((err) => {
                        logger.error(`qqterm: 会话事件处理失败 sessionId=${sessionId} type=${event.type}: ${errorMessage(err)}`);
                    });
                }
                catch (err) {
                    logger.error(`qqterm: 会话事件处理失败 sessionId=${sessionId} type=${event.type}: ${errorMessage(err)}`);
                }
            });
        },
        routeSessionEvent: (sessionId, event) => router.route(sessionId, event),
        replayDelivery: (record, delivery) => router.replayDelivery(record, delivery),
    };
    return feature;
}
//# sourceMappingURL=outbound.js.map