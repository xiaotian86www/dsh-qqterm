import { classifyContentType, type DownloadedFile } from './attachment.ts';
import type { Attachment } from '../features/index.ts';
import type { QuotedAttachment } from '../types.ts';

/** 引用正文的平台取用上限；store 正文达到此长度时可能只是恰好满长，只能按截断副本处理。 */
export const QUOTE_CONTENT_LIMIT = 2000;

export interface InboundQuoteState {
  refKey?: string;
  /** store = 缓存命中；msg_elements = QQ 推送的原文；none = 取不到 */
  source?: 'store' | 'msg_elements' | 'none';
  text?: string;
  entry?: { senderId?: string; content?: string };
  attachments?: QuotedAttachment[];
}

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

/** 下载结果按原附件下标配对：同名同类型的多个附件也能各配各的本地路径。 */
export function downloadedFileAt(
  files: readonly DownloadedFile[] | undefined,
  index: number,
): DownloadedFile | undefined {
  return files?.find(file => file.index === index);
}

export function isQuoteTruncated(quote: InboundQuoteState): boolean {
  return quote.source === 'store' && (quote.entry?.content?.length ?? 0) >= QUOTE_CONTENT_LIMIT;
}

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

export interface InboundState {
  quote?: InboundQuoteState;
  processedAttachments?: InboundAttachmentState[];
  downloadedFiles?: DownloadedFile[];
  downloadedQuoteFiles?: DownloadedFile[];
  [key: string]: unknown;
}
