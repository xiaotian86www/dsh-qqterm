import { createTextSender } from "../transport/send.js";
/**
 * 分块发送 markdown（长内容自动切分）
 */
export async function sendMarkdownChunked(cmdCtx, content) {
    const bot = cmdCtx.bot;
    // SDK 的 replyTarget 只用来取「发给谁」：唯一绑定用户就是命令发起人
    const replyTarget = cmdCtx.replyTarget;
    await createTextSender(bot, { peer: replyTarget?.targetId ?? '' })(content);
}
//# sourceMappingURL=send-helper.js.map