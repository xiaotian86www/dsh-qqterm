import { resolveLocalFile } from "./file-links.js";
export function segmentMessageContent(content) {
    const segments = [];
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
        const image = block.image;
        if (image === undefined)
            continue;
        flushText();
        images.push(image);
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
    target;
    constructor(bot, peer) {
        this.bot = bot;
        this.target = { scope: 'c2c', targetId: peer };
    }
    async send(_mediaType, bytes) {
        // QQ 按字节识别图片；MIME 只保留在端口上，不参与上传。
        await this.bot.sendImage(this.target, { buffer: Buffer.from(bytes) });
    }
}
//# sourceMappingURL=outbound-images.js.map