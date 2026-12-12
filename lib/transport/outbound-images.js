import { resolveLocalFile } from "./file-links.js";
function imageRefOf(block) {
    if (block.offloaded === true)
        return undefined;
    const ref = block.attachment;
    if (ref === undefined || typeof ref.attachmentId !== 'string' || ref.attachmentId === '')
        return undefined;
    return {
        attachmentId: ref.attachmentId,
        mediaType: typeof ref.mediaType === 'string' ? ref.mediaType : '',
        ...(typeof ref.width === 'number' ? { width: ref.width } : {}),
        ...(typeof ref.height === 'number' ? { height: ref.height } : {}),
        ...(typeof ref.name === 'string' ? { name: ref.name } : {}),
    };
}
export function segmentMessageContent(content) {
    const segments = [];
    const seen = new Set();
    let text = [];
    let images = [];
    const flushText = () => {
        if (text.length > 0)
            segments.push({ kind: 'text', text: text.join('\n') });
        text = [];
    };
    const flushImages = () => {
        if (images.length > 0)
            segments.push({ kind: 'image', refs: images });
        images = [];
    };
    for (const block of content) {
        if (block.type === 'text') {
            flushImages();
            text.push(typeof block.text === 'string' ? block.text : '');
            continue;
        }
        if (block.type !== 'image')
            continue;
        const ref = imageRefOf(block);
        if (ref === undefined || seen.has(ref.attachmentId))
            continue;
        seen.add(ref.attachmentId);
        flushText();
        images.push(ref);
    }
    flushText();
    flushImages();
    return segments;
}
const IMAGE_FILE = /\.(?:png|jpe?g|webp|gif)$/i;
const MD_IMAGE = /!\[([^\]\n]*)\]\(\s*(<[^>\n]*>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
/** QQ 不渲染本地路径图片：只有真实存在且类型受支持的图片才拆成图片消息，其余保持原文。 */
export function splitMarkdownImages(text, cwd) {
    const segments = [];
    let last = 0;
    const pushText = (part) => {
        if (part !== '')
            segments.push({ kind: 'text', text: part });
    };
    for (const match of text.matchAll(MD_IMAGE)) {
        const rawTarget = match[2] ?? '';
        const target = rawTarget.startsWith('<') ? rawTarget.slice(1, -1) : rawTarget;
        const absolute = resolveLocalFile(target, cwd);
        if (absolute === undefined || !IMAGE_FILE.test(absolute))
            continue;
        const start = match.index ?? 0;
        const between = text.slice(last, start);
        const previous = segments[segments.length - 1];
        if (between.trim() === '' && previous !== undefined && previous.kind === 'image-file') {
            previous.paths.push(absolute);
        }
        else {
            pushText(between);
            segments.push({ kind: 'image-file', paths: [absolute] });
        }
        last = start + match[0].length;
    }
    pushText(text.slice(last));
    return segments;
}
export class OutboundImages {
    bot;
    attachments;
    logger;
    target;
    constructor(bot, attachments, logger, peer) {
        this.bot = bot;
        this.attachments = attachments;
        this.logger = logger;
        this.target = { scope: 'c2c', targetId: peer };
    }
    /** 失败原样抛出，交给发送端口分类、重试与排队。 */
    async send(ref) {
        const source = await this.resolve(ref);
        if (source === undefined) {
            this.logger.debug(`qqterm: 图片无法定位附件 attachmentId=${ref.attachmentId}`);
            return;
        }
        await this.bot.sendImage(this.target, source);
    }
    async sendPath(path) {
        await this.bot.sendImage(this.target, { localPath: path });
    }
    async resolve(ref) {
        const store = this.attachments;
        if (store === undefined)
            return undefined;
        if (store.imageHostPath !== undefined) {
            const path = store.imageHostPath(ref);
            if (path !== undefined && path !== '')
                return { localPath: path };
        }
        if (store.readImage === undefined)
            return undefined;
        const stored = await store.readImage(ref);
        if (stored.data.length === 0)
            return undefined;
        return { buffer: Buffer.from(stored.data) };
    }
}
//# sourceMappingURL=outbound-images.js.map