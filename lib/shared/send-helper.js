/** 命令回复的分块发送入口：切分、入队与失败处理走 transport 同一条发送路径。 */
import { REPLY_WINDOW_MS } from "../transport/reply-store.js";
let installed;
export const RECEIPT_TTL_MS = 2 * 60 * 1000;
export function installSendText(send) {
    installed = send;
}
export async function sendMarkdownChunked(content, ttlMs = REPLY_WINDOW_MS) {
    if (installed === undefined)
        throw new Error('sendMarkdownChunked used before installSendText');
    await installed(content, ttlMs);
}
//# sourceMappingURL=send-helper.js.map