import { classifyDeliveryError } from "./outbox.js";
import { fitFenceLanguages, fitInlineTags, longestInlineTag, splitForLimit } from "./chunker.js";
import { errorMessage } from "../shared/utils.js";
/**
 * 单条消息字符上限：官方未公布字数，实测 20000 字符可完整送达，取 16000 留余量。
 * 不开放配置——上限是通道事实，换部署不该换出另一种切分行为。
 */
export const TEXT_CHUNK_LIMIT = 16_000;
/** 风控拦截后的替代文案（只发一次）：只写事实，不把 Web 会话当兜底 */
const BLOCKED_NOTICE = '❌ 上一条消息被 QQ 拦截，未送达。';
/**
 * 已按上限分片仍被判超长：说明还有没摸清的限制（例如链接长度）。
 * 再猜着切只会把内容切碎，换一条说明事实的话。
 */
const TOO_LONG_NOTICE = '❌ 上一条消息超过长度上限，未送达。';
/** 最长的 http(s) 链接：平台的链接长度限制独立于整条消息长度 */
function longestLink(text) {
    let longest = 0;
    for (const match of text.matchAll(/https?:\/\/\S+/g))
        longest = Math.max(longest, match[0].length);
    return longest;
}
/** 网络类失败重试一次；其它错误原样抛给调用方 */
async function sendOnceWithRetry(run) {
    try {
        await run();
    }
    catch (err) {
        if (classifyDeliveryError(err) !== 'transient')
            throw err;
        await run();
    }
}
export function createDelivery(platform, options) {
    const { limit, logger, outbox, decorate } = options;
    const markdown = async (target, body, deliver = {}) => {
        if (body === '')
            return;
        const { sessionId, tag = 'sendMarkdown' } = deliver;
        const composed = sessionId !== undefined && decorate !== undefined
            ? decorate(sessionId, body)
            : body;
        const pieces = splitForLimit(fitInlineTags(fitFenceLanguages(composed), limit), limit);
        // 没有会话就没有可保的序、也没有可入的队：逐片发，网络类失败重试一次
        if (outbox === undefined || sessionId === undefined) {
            for (const piece of pieces) {
                await sendOnceWithRetry(() => platform.sendMarkdown(target, piece));
            }
            return;
        }
        const queue = [...pieces];
        let notified = false;
        while (queue.length > 0) {
            const part = queue.shift();
            const outcome = await outbox.deliver(sessionId, tag, () => platform.sendMarkdown(target, part));
            // 暂不可用：本条与后续分片一起排队，恢复后按原顺序补发
            if (outcome === 'queued') {
                for (const rest of queue) {
                    outbox.enqueue(sessionId, tag, () => platform.sendMarkdown(target, rest));
                }
                return;
            }
            // 渠道判死：后续分片已经没有任何意义
            if (outcome === 'broken')
                return;
            if (outcome === 'sent')
                continue;
            // 内容类失败：已按上限分片仍被判超长，说明还有没摸清的限制，不再猜着折半
            // 重切或临时改写内容，记日志并换一条提示语。风控与超长各用自己的措辞，
            // 内容类失败只告知一次。
            let notice = BLOCKED_NOTICE;
            if (outcome === 'too-long') {
                // 这是「拆分没覆盖到的限制」，不是偶发：把与上限对不上的证据留进日志
                // （平台错误码由 Outbox 记），这一段换成提示语后停发剩余分片。
                logger?.warn(`qqterm: ${tag} still too long after splitting `
                    + `(piece ${part.length} chars, limit ${limit}, `
                    + `${queue.length} piece(s) left, longest inline tag ${longestInlineTag(part)}, `
                    + `longest link ${longestLink(part)})`);
                notice = TOO_LONG_NOTICE;
            }
            if (!notified) {
                notified = true;
                await outbox.deliver(sessionId, 'sendBlockedNotice', () => platform.sendMarkdown(target, notice));
            }
            // 切分假设已经失效：剩下的分片多半也会撞同一处限制，继续发只会把
            // 尾巴（链接行之类）单独甩出去，停在这里。
            if (outcome === 'too-long')
                return;
        }
    };
    const keyboard = async (target, body, keys, fallbackBody) => {
        try {
            await platform.sendKeyboard(target, fitInlineTags(fitFenceLanguages(body)), keys);
        }
        catch (err) {
            if (fallbackBody === undefined)
                throw err;
            // 键盘通道不可用时正文仍要有下一步（例如「发 /retry」），不能静默丢消息
            logger?.warn('qqterm: keyboard send failed, fallback to text: ' + errorMessage(err));
            await markdown(target, fallbackBody);
        }
    };
    return { markdown, keyboard };
}
//# sourceMappingURL=delivery.js.map