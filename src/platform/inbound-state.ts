/**
 * 入站中间件与功能层之间共享的 ctx.state 形状
 *
 * SDK 的 ctx.state 是任意对象，字段全靠中间件之间约定。这里把「谁写、谁读」
 * 集中声明一次：写的一方 cast 成 InboundState，读的一方不用再猜字段名。
 */
import { classifyContentType, type DownloadedFile } from './attachment.ts';
import type { Attachment } from '../features/inbound.ts';
import type { QuotedAttachment } from '../types.ts';

/** 引用正文的平台侧取用上限：store 命中且正文达到该长度时视为截断副本 */
export const QUOTE_CONTENT_LIMIT = 2000;

/** 引用消息：quoteRef 中间件写入（source 说明解析来源，见 SDK ResolvedQuote） */
export interface InboundQuoteState {
  /** 被查的引用键（msgIdx / messageId） */
  refKey?: string;
  /** store = 缓存命中；msg_elements = QQ 推送的原文；none = 取不到 */
  source?: 'store' | 'msg_elements' | 'none';
  text?: string;
  entry?: { senderId?: string; content?: string };
  attachments?: QuotedAttachment[];
}

/** 单条附件的处理结果（语音转录、本地路径等） */
export interface InboundAttachmentState {
  type: 'voice' | 'image' | 'video' | 'file' | 'unknown';
  filename?: string;
  url?: string;
  localPath?: string;
  voiceText?: string;
  voiceSource?: 'stt' | 'asr' | 'fallback';
  duration?: number;
  width?: number;
  height?: number;
  size?: number;
}

/** 下载结果按原附件下标配对：同名同类型的多个附件也能各配各的本地路径 */
export function downloadedFileAt(
  files: readonly DownloadedFile[] | undefined,
  index: number,
): DownloadedFile | undefined {
  return files?.find(file => file.index === index);
}

/** store 命中且正文达到平台取用上限：平台存的是截断副本 */
export function isQuoteTruncated(quote: InboundQuoteState): boolean {
  return quote.source === 'store' && (quote.entry?.content?.length ?? 0) >= QUOTE_CONTENT_LIMIT;
}

/**
 * 引用附件 → 入站契约的附件
 *
 * 下载中间件与平台适配器共用这一份换算：类型判定只有一处；传入下载结果时按原附件下标补本地路径。
 */
export function quoteAttachmentsOf(
  quote?: InboundQuoteState,
  downloaded?: readonly DownloadedFile[],
): Attachment[] {
  return (quote?.attachments ?? []).map((attachment, index) => {
    const kind = classifyContentType(attachment.contentType);
    const local = downloadedFileAt(downloaded, index);
    return {
      kind,
      filename: attachment.filename ?? '',
      ...(attachment.url === undefined || attachment.url === '' ? {} : { url: attachment.url }),
      ...(local === undefined ? {} : { localPath: local.localPath }),
      ...(attachment.asrText === undefined || attachment.asrText === '' ? {} : { transcript: attachment.asrText }),
    };
  });
}

/** 中间件链在 ctx.state 上留下的字段：谁写谁读看这里 */
export interface InboundState {
  /** quoteRef 写入 */
  quote?: InboundQuoteState;
  /** 语音等预处理结果（没有对应中间件时不写） */
  processedAttachments?: InboundAttachmentState[];
  /** attachmentProcessor 写入：当前消息已下载的附件 */
  downloadedFiles?: DownloadedFile[];
  /** attachmentProcessor 写入：引用消息已下载的附件 */
  downloadedQuoteFiles?: DownloadedFile[];
  [key: string]: unknown;
}
