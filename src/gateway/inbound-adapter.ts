/**
 * 平台适配器 — SDK 事件与命令上下文 → 功能层契约
 *
 * 只做字段名与形状的翻译：不判会话、不拼正文、不下载附件、不决定谁被消费。
 * SDK 类型只出现在这个文件与 gateway 的装配处。
 */
import type {
  MiddlewareContext,
  SlashCommand as SdkSlashCommand,
  SlashCommandHandlerContext,
} from '@tencent-connect/qqbot-nodejs';
import type { InboundMessage } from '../features/ports.ts';
import type { Attachment, Quote } from '../features/inbound.ts';
import type { CommandContext, SlashCommand } from '../commands/types.ts';
import { quoteAttachmentsOf, type InboundState } from '../transport/inbound-state.ts';
import { restoreText } from '../middleware/multiline-command.ts';
import { classifyContentType } from '../transport/attachment.ts';
/** 平台把没有正文的引用标成这个字符串 */
const EMPTY_QUOTE_TEXT = '[empty message]';

/**
 * 引用正文的截取上限（平台侧）：到了这个长度就认为 store 里存的是截断副本，
 * 渲染时补省略号；同时作为 quoteRef 中间件的取用上限。
 */
export const QUOTE_CONTENT_LIMIT = 2000;

function attachmentOf(
  content: string,
  filename: string,
  url: string | undefined,
  state: InboundState,
  asrText?: string,
): Attachment {
  const kind = classifyContentType(content);
  const local = state.downloadedFiles?.find(file => file.filename === filename && file.contentType === kind);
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
  return (ctx.message.attachments ?? []).map(attachment =>
    attachmentOf(
      attachment.content_type,
      attachment.filename ?? '',
      attachment.url,
      state,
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
    truncated: quote.source === 'store' && (quote.entry?.content?.length ?? 0) >= QUOTE_CONTENT_LIMIT,
    attachments: withQuoteLocals(quoteAttachmentsOf(quote), state),
  };
}

/** 引用附件已经在链路上下载过：补上本地路径，正文才能直接引用文件 */
function withQuoteLocals(attachments: Attachment[], state: InboundState): Attachment[] {
  return attachments.map((attachment) => {
    const local = state.downloadedQuoteFiles?.find(
      file => file.filename === attachment.filename && file.contentType === attachment.kind,
    );
    return local === undefined ? attachment : { ...attachment, localPath: local.localPath };
  });
}

/** 普通消息（也会喂给回答截获） */
export function toInboundMessage(ctx: MiddlewareContext): InboundMessage {
  const quote = quoteOf(ctx.state as InboundState);
  return {
    senderId: ctx.message.senderId,
    text: ctx.message.content ?? '',
    attachments: attachmentsOf(ctx),
    ...(quote === undefined ? {} : { quote }),
  };
}

/** 被 slashCommand 中间件匹配后的命令上下文 */
export function toCommandContext(ctx: SlashCommandHandlerContext): CommandContext {
  const quote = quoteOf(ctx.state as InboundState);
  return {
    name: ctx.command.name,
    raw: restoreText(ctx.command.raw),
    text: ctx.message.content ?? '',
    senderId: ctx.message.senderId,
    ...(quote === undefined ? {} : { quote }),
  };
}

/** 插件命令 → SDK 命令表；usage 可能是 getter，按取值时机原样保留 */
export function toSdkCommands(commands: readonly SlashCommand[]): SdkSlashCommand[] {
  return commands.map((command) => {
    const sdk: SdkSlashCommand = {
      name: command.name,
      ...(command.description === undefined ? {} : { description: command.description }),
      ...(command.hidden === undefined ? {} : { hidden: command.hidden }),
      ...(command.scope === undefined ? {} : { scope: command.scope }),
      handler: ctx => command.handler(toCommandContext(ctx)),
    };
    if (command.usage !== undefined) {
      Object.defineProperty(sdk, 'usage', { get: () => command.usage, enumerable: true });
    }
    if (command.authorized !== undefined) {
      sdk.authorized = ctx => command.authorized!(toCommandContext(ctx));
    }
    return sdk;
  });
}
