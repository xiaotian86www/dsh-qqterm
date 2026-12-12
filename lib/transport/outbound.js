import { NO_TTL } from "./send.js";
import { sessionDiffLink } from "./session-source.js";
import { imageNotice } from "./channel.js";
import { formatToolResult } from "./tool-presenter.js";
import { segmentMessageContent, splitMarkdownImages, } from "./outbound-images.js";
import { rewriteLocalFileLinks } from "./file-links.js";
import { RETRY_NOTICE_AFTER, RETRYABLE_FAILURE_CODES, formatRetryNotice, formatTurnFailure, } from "../features/retry-renderer.js";
import { parseEvent, extractTurnError, } from "./events.js";
import { errorMessage } from "../shared/utils.js";
import { closeOpenFence } from "../shared/markdown-chunk.js";
const SILENT_TURN_ERROR_CODES = new Set(['STREAM_CLOSED']);
class OutboundRouter {
    toolCalls = new Map();
    presentedFiles = new Map();
    presentedCalls = new Map();
    retryCounts = new Map();
    manager;
    sender;
    config;
    logger;
    toolsRegistry;
    deliverer;
    images;
    constructor(manager, sender, config, logger, toolsRegistry, deliverer, images) {
        this.manager = manager;
        this.sender = sender;
        this.config = config;
        this.logger = logger;
        this.toolsRegistry = toolsRegistry;
        this.deliverer = deliverer;
        this.images = images;
    }
    route(session, raw) {
        const event = parseEvent(raw);
        if (event === undefined)
            return;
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
        if (record === undefined)
            return;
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
    onMessage(record, event) {
        const cwd = this.manager.directoryForAgent(record.agent);
        const segments = segmentMessageContent(event.content)
            .flatMap((segment) => (segment.kind === 'text' ? splitMarkdownImages(segment.text, cwd) : [segment]))
            .map((segment) => {
            if (segment.kind !== 'text')
                return segment;
            const text = closeOpenFence(segment.text);
            if (text === segment.text)
                return segment;
            this.logger.warn(`qqterm: 模型正文的围栏没有闭合，已补上收尾（会话 ${record.sessionId}）`);
            return { ...segment, text };
        });
        this.queueSegments(record, segments);
    }
    async replayDelivery(record, delivery) {
        if (delivery.content.length > 0) {
            this.onMessage(record, { type: 'assistant/message', content: [...delivery.content] });
        }
        if (delivery.files.length === 0 || this.deliverer === undefined)
            return;
        this.fire('files', this.deliverer.deliver(record, [...delivery.files]));
    }
    queueSegments(record, segments) {
        const lastText = segments.reduce((last, segment, index) => (segment.kind === 'text' && segment.text.trim() !== '' ? index : last), -1);
        for (const [index, segment] of segments.entries()) {
            if (segment.kind === 'image') {
                this.queueImages(record, segment.refs);
                continue;
            }
            if (segment.kind === 'image-file') {
                this.queueImageFiles(record, segment.paths);
                continue;
            }
            if (segment.text.trim() === '')
                continue;
            this.fire('text', this.sender.sendText(this.replyBody(record, segment.text, index === lastText), NO_TTL, record.sessionId));
        }
    }
    queueImages(record, refs) {
        const sender = this.images;
        if (sender === undefined)
            return;
        for (const ref of refs) {
            this.trackImageSend(record, this.sender.sendTask(record.sessionId, 'image', () => sender.send(ref), (fault) => this.announceImageDrop(record, fault)));
        }
    }
    queueImageFiles(record, paths) {
        const sender = this.images;
        if (sender === undefined)
            return;
        for (const path of paths) {
            this.trackImageSend(record, this.sender.sendTask(record.sessionId, 'image', () => sender.sendPath(path), (fault) => this.announceImageDrop(record, fault)));
        }
    }
    trackImageSend(record, job) {
        this.fire('images', job.then((fate) => {
            if (fate.state === 'undelivered')
                this.announceImageDrop(record, fate.reason);
            return fate;
        }));
    }
    announceImageDrop(record, fault) {
        const notice = imageNotice(fault);
        if (notice === undefined) {
            this.logger.warn(`qqterm: 图片补发时被丢弃（会话 ${record.sessionId}，${fault}）`);
            return;
        }
        this.fire('images', this.sender.sendText(notice, NO_TTL, record.sessionId));
    }
    fire(what, work) {
        void work.catch((err) => {
            this.logger.error(`qqterm: ${what} failed: ${errorMessage(err)}`);
        });
    }
    onToolCall(event) {
        this.toolCalls.set(event.callId, { name: event.name, args: event.arguments });
    }
    onToolResult(record, event) {
        const call = this.toolCalls.get(event.callId);
        this.toolCalls.delete(event.callId);
        if (call === undefined)
            return;
        if (!this.config.showToolResults)
            return;
        const text = formatToolResult(call.name, call.args, event.raw, this.toolsRegistry, record.agent);
        if (!text)
            return;
        void this.send(record, text);
    }
    onPresented(sessionId, event) {
        if (this.config.sendFile?.sendPresentedFiles === false)
            return;
        let calls = this.presentedCalls.get(sessionId);
        if (calls === undefined) {
            calls = new Set();
            this.presentedCalls.set(sessionId, calls);
        }
        if (calls.has(event.callId))
            return;
        calls.add(event.callId);
        const files = this.presentedFiles.get(sessionId) ?? [];
        files.push(...event.files);
        this.presentedFiles.set(sessionId, files);
    }
    // 外层轮次失败不撤销已完成的声明（宿主契约），失败轮的文件仍投递。
    onTurnEnd(sessionId, record, event) {
        const files = this.presentedFiles.get(sessionId) ?? [];
        this.presentedFiles.delete(sessionId);
        this.presentedCalls.delete(sessionId);
        const failure = extractTurnError(event.reason);
        const retries = this.retryCounts.get(sessionId)?.retry ?? 0;
        this.retryCounts.delete(sessionId);
        void this.finishTurn(sessionId, record, files, failure, retries);
    }
    async finishTurn(sessionId, record, files, failure, retries) {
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
        }
        catch (err) {
            this.logger.error(`qqterm: turn end delivery failed: ${errorMessage(err)}`);
        }
    }
    async reportFailure(record, failure, retries) {
        const channel = this.manager.retryChannel;
        if (channel !== undefined && RETRYABLE_FAILURE_CODES.has(failure.code)) {
            if (await channel.offer(record, failure, retries))
                return;
        }
        const canRetry = RETRYABLE_FAILURE_CODES.has(failure.code) && (record.lastPrompt ?? '').trim() !== '';
        await this.sender.sendText(this.compose(record, formatTurnFailure(failure, canRetry)), NO_TTL, record.sessionId);
    }
    compose(record, text) {
        return rewriteLocalFileLinks(text, this.manager.directoryForAgent(record.agent));
    }
    replyBody(record, text, withFooter) {
        const body = this.compose(record, text);
        if (!withFooter || !this.manager.isCurrentSession(record.sessionId))
            return body;
        return `${body}\n\n${sessionDiffLink(record.sessionId)}`;
    }
    async send(record, text) {
        await this.sender.sendText(this.compose(record, text), NO_TTL, record.sessionId);
    }
    async flushPending() {
        await this.sender.flush();
    }
    clearPending() {
        this.sender.drop();
    }
}
export function sessionViewOf(manager) {
    const optional = manager;
    return {
        isCurrent: (sessionId) => manager.isCurrentSession(sessionId),
        titleOf: (sessionId) => optional.sessionTitle?.(sessionId),
        canArchive: () => optional.workspaceRegistryAvailable?.() ?? false,
        canReference: () => optional.sessionReferencesAvailable?.() ?? false,
    };
}
export function createOutboundHandler(manager, sender, config, logger, toolsRegistry, deliverer, images) {
    const router = new OutboundRouter(manager, sender, config, logger, toolsRegistry, deliverer, images);
    return {
        routeSessionEvent: (session, event) => router.route(session, event),
        flushPending: () => router.flushPending(),
        clearPending: () => router.clearPending(),
        replayDelivery: (record, delivery) => router.replayDelivery(record, delivery),
    };
}
//# sourceMappingURL=outbound.js.map