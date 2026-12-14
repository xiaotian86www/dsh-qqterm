/** 助手消息内容块 → 文本/图片段；以及把图片字节发成 QQ 图片。 */
import type { ReplyTarget } from '../types.ts';
import type { MessageContentBlock } from './events.ts';
import { resolveLocalFile } from './file-links.ts';

export interface ImageSenderLike {
  sendImage(
    target: ReplyTarget,
    source: { buffer: Buffer },
  ): Promise<unknown>;
}

export type MessageSegment =
  | { kind: 'text'; text: string }
  | { kind: 'image'; refs: Array<{ mediaType: string; bytes: Uint8Array }> }
  | { kind: 'image-file'; paths: string[] };

export function segmentMessageContent(content: readonly MessageContentBlock[]): MessageSegment[] {
  const segments: MessageSegment[] = [];
  let text: string[] = [];
  let images: Array<{ mediaType: string; bytes: Uint8Array }> = [];

  const flushText = () => {
    if (text.length > 0) segments.push({ kind: 'text', text: text.join('\n') });
    text = [];
  };
  const flushImages = () => {
    if (images.length > 0) segments.push({ kind: 'image', refs: images });
    images = [];
  };

  for (const block of content) {
    if (block.type === 'text') {
      flushImages();
      text.push(typeof block.text === 'string' ? block.text : '');
      continue;
    }
    if (block.type !== 'image') continue;
    const image = block.image;
    if (image === undefined) continue;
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
export function splitMarkdownImages(text: string, cwd: string | undefined): MessageSegment[] {
  const segments: MessageSegment[] = [];
  let last = 0;
  const pushText = (part: string): void => {
    if (part !== '') segments.push({ kind: 'text', text: part });
  };

  for (const match of text.matchAll(MD_IMAGE)) {
    const rawTarget = match[2] ?? '';
    const target = rawTarget.startsWith('<') ? rawTarget.slice(1, -1) : rawTarget;
    const absolute = resolveLocalFile(target, cwd);
    if (absolute === undefined || !IMAGE_FILE.test(absolute)) continue;

    const start = match.index ?? 0;
    const between = text.slice(last, start);
    const previous = segments[segments.length - 1];
    if (between.trim() === '' && previous !== undefined && previous.kind === 'image-file') {
      previous.paths.push(absolute);
    } else {
      pushText(between);
      segments.push({ kind: 'image-file', paths: [absolute] });
    }
    last = start + match[0].length;
  }

  pushText(text.slice(last));
  return segments;
}

export class OutboundImages {
  private readonly bot: ImageSenderLike;
  private readonly target: ReplyTarget;

  public constructor(bot: ImageSenderLike, peer: string) {
    this.bot = bot;
    this.target = { scope: 'c2c', targetId: peer };
  }

  public async send(_mediaType: string, bytes: Uint8Array): Promise<void> {
    // QQ 按字节识别图片；MIME 只保留在端口上，不参与上传。
    await this.bot.sendImage(this.target, { buffer: Buffer.from(bytes) });
  }
}
