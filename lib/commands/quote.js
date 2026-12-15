import { downloadQuoteAttachments } from "../transport/attachment.js";
import { isQuoteResolvable } from "../features/prompt-body.js";
import { errorMessage } from "../features/shared/utils.js";
/** 引用了消息但内容取不到：命令不执行，什么都不动 */
export const QUOTE_UNRESOLVED = '❌ 引用内容取不到，没有执行';
const silentLogger = {
    info: () => { },
    warn: () => { },
    error: () => { },
    debug: () => { },
};
/**
 * 取命令带来的引用素材。
 *
 * - 没引用 → undefined（命令按原样执行）
 * - 有引用但解析不出（无正文且无附件）→ 错误文案
 * - 正常 → { quote }，缺本地路径的附件按需下载后补上
 */
export async function takeQuote(cmdCtx, media, logger) {
    const quote = cmdCtx.quote;
    if (quote === undefined)
        return undefined;
    if (!isQuoteResolvable(quote))
        return QUOTE_UNRESOLVED;
    const pending = quote.attachments.filter((attachment) => attachment.localPath === undefined && attachment.url !== undefined);
    if (pending.length === 0)
        return { quote };
    let files = [];
    try {
        files = await downloadQuoteAttachments(pending, media, logger ?? silentLogger);
    }
    catch (err) {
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
//# sourceMappingURL=quote.js.map