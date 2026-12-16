/** 装饰 bot 实例接管被动凭证：SDK 内部调用点不在插件代码里，只有装饰实例能覆盖。 */
import { MsgType } from '@tencent-connect/qqbot-nodejs';
const TARGET_FIRST_METHODS = ['sendText', 'sendTextWithKeyboard'];
/** 凭证失效码：重放无意义，丢掉凭证让下一次改走主动推送。 */
const PASSIVE_EXPIRED_CODES = new Set([40034005, 304103, 40034026, 40034128]);
function bindMethod(bot, name) {
    const fn = bot[name];
    return typeof fn === 'function' ? fn.bind(bot) : undefined;
}
export function createReplyAwareBot(bot, store) {
    const target = bot;
    const forgetExpired = (result, replyTarget) => {
        if (typeof result?.then !== 'function')
            return result;
        return result.catch((err) => {
            const code = err.bizCode;
            if (typeof code === 'number' && PASSIVE_EXPIRED_CODES.has(code))
                store.forget(replyTarget);
            throw err;
        });
    };
    const send = bindMethod(bot, 'send');
    if (send === undefined) {
        throw new Error('QQBot 实例缺少 send()，无法接管被动回复');
    }
    const markdown = bindMethod(bot, 'sendMarkdown');
    if (markdown !== undefined) {
        target['sendMarkdown'] = (replyTarget, content, opts) => {
            const resolved = store.resolve(replyTarget, true);
            if (resolved.eventId !== undefined) {
                return forgetExpired(send({
                    target: { scope: resolved.scope, targetId: resolved.targetId, msgId: undefined },
                    msgType: MsgType.MARKDOWN,
                    markdown: { content },
                    keyboard: opts?.keyboard,
                    extra: { event_id: resolved.eventId, msg_seq: resolved.msgSeq },
                }), replyTarget);
            }
            return forgetExpired(markdown(resolved, content, opts), replyTarget);
        };
    }
    for (const name of TARGET_FIRST_METHODS) {
        const original = bindMethod(bot, name);
        if (original === undefined)
            continue;
        target[name] = (replyTarget, ...rest) => forgetExpired(original(store.resolve(replyTarget, false), ...rest), replyTarget);
    }
    // 媒体只在这一层解析凭证：便利方法再解析会重复记用量、吃掉被动回复额度。
    const sendMedia = bindMethod(bot, 'sendMedia');
    if (sendMedia !== undefined) {
        target['sendMedia'] = (opts) => forgetExpired(sendMedia({ ...opts, target: store.resolve(opts.target, false) }), opts.target);
    }
    return bot;
}
//# sourceMappingURL=reply-bot.js.map