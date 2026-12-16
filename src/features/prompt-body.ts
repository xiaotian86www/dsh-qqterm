/**
 * Prompt 正文拼装 — 普通消息与「带引用的命令」共用同一套格式。
 *
 * 形状（引用带附件时）：
 *
 *   [Reference attachments]
 *     - Image: <本地路径>
 *
 *   [Quoted message begins]
 *   <被引用正文>
 *   [Quoted message ends]
 *   [Current message]
 *   <正文>
 *
 * 只有引用、没有正文时省略 `[Current message]` 行（命令可以只带引用开会话）。
 * 普通入站消息与命令都走这里，避免出现第二套格式。
 */
import type { AttachmentKind, Quote } from './inbound.ts';

export const QUOTE_BEGIN = '[Quoted message begins]';
export const QUOTE_END = '[Quoted message ends]';
export const CURRENT_MARK = '[Current message]';
export const REFERENCE_MARK = '[Reference attachments]';

/** 引用正文的平台侧取用上限：store 命中且正文达到该长度时视为截断副本，渲染补省略号 */
export const QUOTE_CONTENT_LIMIT = 2000;

const ENVELOPE_MARKS = new Set([QUOTE_BEGIN, QUOTE_END, CURRENT_MARK, REFERENCE_MARK]);

/** 引用正文 */
export function quoteTextOf(quote?: Quote): string {
  return (quote?.text ?? '').trim();
}

/** 引用是否有可用内容（正文或附件）：命令据此决定执行还是回「取不到」 */
export function isQuoteResolvable(quote?: Quote): boolean {
  return quoteTextOf(quote) !== '' || (quote?.attachments.length ?? 0) > 0;
}

/** 被引用正文里整行等于信封标记时加反斜杠：引用内容不能伪造信封边界 */
export function neutralizeQuoteMarkers(text: string): string {
  return text
    .split('\n')
    .map(line => (ENVELOPE_MARKS.has(line.trim()) ? `\\${line}` : line))
    .join('\n');
}

/**
 * 引用块。`hasCurrentText` 为 false 时（命令只带引用）不写 `[Current message]`，
 * 免得正文位置留下一个空信封。
 */
export function buildQuotePart(
  quote: Quote | undefined,
  options: { hasCurrentText: boolean },
): string {
  const text = quoteTextOf(quote);
  if (text === '') return '';

  const body = neutralizeQuoteMarkers(text) + (quote?.truncated === true ? '…' : '');
  const block = `${QUOTE_BEGIN}\n${body}\n${QUOTE_END}`;

  return options.hasCurrentText ? `${block}\n${CURRENT_MARK}\n` : block;
}

/** 引用附件段（不含结尾空行）；语音没有转写时不输出悬空条目 */
export function quoteAttachmentLines(quote: Quote | undefined): string[] {
  const attachments = quote?.attachments ?? [];
  const items: string[] = [];
  for (const attachment of attachments) {
    if (attachment.kind === 'voice') {
      if (attachment.transcript) items.push(`  - Voice: ${attachment.transcript}`);
      continue;
    }
    items.push(`  - ${renderMediaLine(attachment.kind, attachment.filename, attachment.localPath, attachment.url, attachment.size)}`);
  }

  return items.length === 0 ? [] : [REFERENCE_MARK, ...items];
}

/** 引用附件段，带结尾空行（拼在正文最前面用） */
export function buildQuoteAttachmentBlock(quote: Quote | undefined): string {
  const lines = quoteAttachmentLines(quote);
  return lines.length === 0 ? '' : `${lines.join('\n')}\n\n`;
}

export interface PromptBodyInput {
  quote?: Quote;
  /** 命令文本（/new 的提示词、/to 的正文）；只有引用时传空串 */
  text: string;
}

/** 一条 prompt 的完整正文：引用附件段 + 引用块 + 命令文本 */
export function buildPromptBody(input: PromptBodyInput): string {
  const attachmentBlock = buildQuoteAttachmentBlock(input.quote);
  const quotePart = buildQuotePart(input.quote, { hasCurrentText: input.text.trim() !== '' });
  return `${attachmentBlock}${quotePart}${input.text}`;
}

/**
 * 渲染单个媒体附件（image/video/file）的上下文行内容，不含列表前缀。
 * 当前消息与引用消息共用，保证附件格式统一。语音不在此处理。
 */
export function renderMediaLine(
  kind: Exclude<AttachmentKind, 'voice'>,
  filename: string | undefined,
  localPath: string | undefined,
  url: string | undefined,
  size: number | undefined,
): string {
  switch (kind) {
    case 'image':
      return localPath
        ? `Image: ${localPath}`
        : `Image: ${url ?? filename ?? 'image'}`;
    case 'video':
      return localPath
        ? `Video: ${localPath}`
        : `Video: ${filename ?? 'video'} (download failed)`;
    case 'file':
      return localPath
        ? `File: ${localPath}`
        : `File: ${filename ?? 'file'} (${formatFileSize(size ?? 0)})`;
  }
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
