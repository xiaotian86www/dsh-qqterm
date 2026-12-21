import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import type { Attachment, InboundMessage, Quote } from '../features/index.ts';
import { downloadedFileAt, isQuoteTruncated, quoteAttachmentsOf, type InboundState } from './inbound-state.ts';
import { classifyContentType } from './attachment.ts';
/** 平台把没有正文的引用标成这个字符串 */
const EMPTY_QUOTE_TEXT = '[empty message]';

function attachmentOf(
  content: string,
  filename: string,
  url: string | undefined,
  state: InboundState,
  index: number,
  asrText?: string,
): Attachment {
  const kind = classifyContentType(content);
  const local = downloadedFileAt(state.downloadedFiles, index);
  const voice =
    kind === 'voice'
      ? state.processedAttachments?.find(item => item.type === 'voice' && (filename === '' || item.filename === filename))
      : undefined;
  const transcript = voice?.voiceText ?? asrText;
  return {
    kind,
    filename,
    ...(url === undefined || url === '' ? {} : { url }),
    ...(local === undefined ? {} : { localPath: local.localPath }),
    ...(voice?.size === undefined ? {} : { size: voice.size }),
    ...(voice?.duration === undefined ? {} : { seconds: voice.duration }),
    ...(transcript === undefined || transcript === '' ? {} : { transcript }),
  };
}

function attachmentsOf(ctx: MiddlewareContext): Attachment[] {
  const state = ctx.state as InboundState;
  return (ctx.message.attachments ?? []).map((attachment, index) =>
    attachmentOf(
      attachment.content_type,
      attachment.filename ?? '',
      attachment.url,
      state,
      index,
      attachment.asr_refer_text,
    ),
  );
}

function quoteOf(state: InboundState): Quote | undefined {
  const quote = state.quote;
  if (quote === undefined) return undefined;
  // 取不到的引用按空处理：正文与附件都空，下游只看到「没有内容」
  if (quote.source === 'none') return { text: '', truncated: false, attachments: [] };
  const text = (quote.text ?? quote.entry?.content ?? '').trim();
  return {
    text: text === EMPTY_QUOTE_TEXT ? '' : text,
    truncated: isQuoteTruncated(quote),
    attachments: quoteAttachmentsOf(quote, state.downloadedQuoteFiles),
  };
}

export function toInboundMessage(ctx: MiddlewareContext): InboundMessage {
  const quote = quoteOf(ctx.state as InboundState);
  return {
    text: ctx.message.content ?? '',
    attachments: attachmentsOf(ctx),
    ...(quote === undefined ? {} : { quote }),
  };
}
