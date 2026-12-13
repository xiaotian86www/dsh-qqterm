/**
 * 带引用命令的引用取材
 *
 * quoteRef 中间件排在 slashCommand 之前（见 gateway/middleware-setup.ts），所以命令
 * handler 能读到已经解析好的引用。这里只补一件事：命令路径上附件还没下载，
 * 按需落盘再把本地路径补回 quote；下载失败不阻断，prompt-body 会退回 URL / 文件名。
 * 引用解析不了就回错误文案，命令在动会话之前先问一次，不留下半截动作。
 */
import type { InboundAttachment, InboundQuote } from '../ports.ts';
import type { CommandContext } from './types.ts';
import { downloadQuoteAttachments } from '../transport/attachment.ts';
import { isQuoteResolvable } from '../transport/prompt-body.ts';
import type { MediaConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { errorMessage } from '../shared/utils.ts';

/** 引用了消息但内容取不到：命令不执行，什么都不动 */
export const QUOTE_UNRESOLVED = '❌ 引用内容取不到，没有执行';

export interface CommandQuote {
  quote: InboundQuote;
}

const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

/**
 * 取命令带来的引用素材。
 *
 * - 没引用 → undefined（命令按原样执行）
 * - 有引用但解析不出（无正文且无附件）→ 错误文案
 * - 正常 → { quote }，缺本地路径的附件按需下载后补上
 */
export async function takeQuote(
  cmdCtx: CommandContext,
  media: MediaConfig,
  logger?: Logger,
): Promise<CommandQuote | string | undefined> {
  const quote = cmdCtx.quote;
  if (quote === undefined) return undefined;
  if (!isQuoteResolvable(quote)) return QUOTE_UNRESOLVED;

  const pending = quote.attachments.filter(
    (attachment): attachment is InboundAttachment & { url: string } =>
      attachment.localPath === undefined && attachment.url !== undefined,
  );
  if (pending.length === 0) return { quote };

  let files: Awaited<ReturnType<typeof downloadQuoteAttachments>> = [];
  try {
    files = await downloadQuoteAttachments(pending, media, logger ?? silentLogger);
  } catch (err) {
    // 下载失败不阻断：prompt-body 会退回 URL / 文件名描述
    (logger ?? silentLogger).warn(`qqterm: 引用附件下载失败: ${errorMessage(err)}`);
  }
  const downloaded = new Map(files.map(file => [`${file.contentType}:${file.filename}`, file.localPath]));
  return {
    quote: {
      ...quote,
      attachments: quote.attachments.map((attachment) => {
        const localPath = downloaded.get(`${attachment.kind}:${attachment.filename}`);
        return localPath === undefined ? attachment : { ...attachment, localPath };
      }),
    },
  };
}
