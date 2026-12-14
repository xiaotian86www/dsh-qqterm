import { WorktreeError, worktreeErrorText, worktreeReceipt } from "./index.js";
import { errorMessage } from "../shared/utils.js";
import { hasInboundContent } from "../features/inbound.js";
export function createSessionInbound(deps) {
    const { manager, logger, sendText, ask, chat } = deps;
    return {
        // 回答走问答通道：命中就由中间件停掉这条消息，不再当成新提问
        answer(senderId, text) {
            return manager.questionChannel?.tryAnswer('c2c', senderId, text.trim()) ?? false;
        },
        async message(frame) {
            if (!hasInboundContent(frame))
                return;
            const record = await createSession(manager, logger, sendText, frame);
            if (record === undefined)
                return;
            // 会话归属已经确定：功能层只看内容和 sessionId，不再看发信人
            await chat.message({
                text: frame.text,
                attachments: frame.attachments,
                ...(frame.quote === undefined ? {} : { quote: frame.quote }),
                sessionId: record.sessionId,
            });
        },
        click(click) {
            // owner 校验在装配处（网关事件携带点击者身份）完成
            return ask.handleButton(click.data, click.clicker);
        },
    };
}
async function createSession(manager, logger, sendText, frame) {
    const scope = 'c2c';
    const peerId = frame.senderId;
    const replyTarget = { scope, targetId: peerId };
    let record;
    try {
        record = await manager.getOrCreate(scope, peerId, frame.senderId, replyTarget);
    }
    catch (err) {
        logger.error(`ERROR creating session: ${errorMessage(err)}`);
        // 兜底回复：会话创建失败时告知用户，避免静默无响应
        try {
            // 工作树失败是最常见的一种：说清「会话没建」或「目录回不来」，别混进通用兜底
            const text = err instanceof WorktreeError
                ? worktreeErrorText(err)
                : '⚠️ 处理消息时出现异常';
            sendText(text);
        }
        catch (sendErr) {
            logger.error(`fallback reply failed: ${errorMessage(sendErr)}`);
        }
        return undefined;
    }
    // `/new --worktree` 的建树回执只发一次：说清会话落在哪、树从哪拉出
    if (record.worktreeReceipt !== undefined) {
        const receipt = record.worktreeReceipt;
        delete record.worktreeReceipt;
        try {
            sendText(worktreeReceipt(receipt));
        }
        catch (sendErr) {
            logger.warn(`worktree notice failed: ${errorMessage(sendErr)}`);
        }
    }
    // `/new --team` 的团队模式要到建会话时才真正开启：没开成时在这里补一句——
    // 回执不再提团队模式，失败不能悄无声息地落空
    if (record.teamError !== undefined) {
        const teamError = record.teamError;
        delete record.teamError;
        try {
            sendText(`⚠️ 团队模式没开: ${teamError}`);
        }
        catch (sendErr) {
            logger.warn(`team notice failed: ${errorMessage(sendErr)}`);
        }
    }
    // 新会话的待定模型/强度/权限在创建后应用：某项失败时在这里补一句——
    // 会话本身已经建好，不能因为一项设置失败就吞掉整条消息
    if (record.settingWarning !== undefined) {
        const settingWarning = record.settingWarning;
        delete record.settingWarning;
        try {
            sendText(`⚠️ 设置没生效: ${settingWarning}`);
        }
        catch (sendErr) {
            logger.warn(`setting notice failed: ${errorMessage(sendErr)}`);
        }
    }
    return { sessionId: record.sessionId };
}
//# sourceMappingURL=inbound.js.map