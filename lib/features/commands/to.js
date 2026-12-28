import { ArgError, parseArgs, usageHint } from "./args.js";
import { shortSessionId } from "../session/session-id.js";
import { queuedPromptReceipt, sessionLinkRow, sessionTargetLabel, steeredPromptReceipt, } from "../session-source.js";
import { RECEIPT_TTL_MS } from "./receipt.js";
import { buildPromptBody } from "../prompt-body.js";
import { takeQuote } from "./quote.js";
const USAGE = [
    '### 📖 /to 用法',
    '',
    '`/to <会话> <文本>` 向会话发消息；正文有空格就用引号包起来',
    '`/to <会话> -- <文本>` 正文写在 `--` 之后：整段原样，空格与换行都不必再包引号',
    '',
    '正文只能一段：没包引号又有多段、或以 `-` 开头的词，按参数错误回绝',
    '目标在等答案时，文本作为回答；没打开的会话会先接回来',
    '目标在等答案时不能带引用，整条不发',
    '没有正文时写 `/to <会话> --`：只带引用，或进入「下一条消息作为回答」模式',
].join('\n');
const BODY_FORMAT = `⚠️ 正文只能一段：有空格就用引号包起来，或写到 -- 之后${usageHint('to')}`;
function displayId(id) {
    return `#${shortSessionId(id)}`;
}
const TO_SPEC = { command: 'to', terminator: true };
const MISSING_TARGET = `⚠️ 缺少会话${usageHint('to')}`;
function parseToArgs(raw) {
    let parsed;
    try {
        parsed = parseArgs(raw, TO_SPEC);
    }
    catch (error) {
        if (error instanceof ArgError)
            return { ok: false, error: error.message };
        throw error;
    }
    const [target, ...extra] = parsed.words;
    if (target === undefined)
        return { ok: false, error: MISSING_TARGET };
    if (parsed.rest !== undefined) {
        if (extra.length > 0)
            return { ok: false, error: BODY_FORMAT };
        return { ok: true, target, text: parsed.rest };
    }
    if (extra.length > 1)
        return { ok: false, error: BODY_FORMAT };
    return { ok: true, target, text: extra[0] ?? '' };
}
export function toCommand({ manager, sendText }) {
    return {
        name: 'to',
        group: '会话',
        description: '向会话发消息',
        acceptsQuote: true,
        usage: USAGE,
        handler: async (cmdCtx) => {
            const parsed = parseToArgs(cmdCtx.raw ?? '');
            if (!parsed.ok)
                return parsed.error;
            const targetArg = parsed.target;
            const text = parsed.text;
            // 引用取不到就什么都不发
            const taken = takeQuote(cmdCtx);
            if (typeof taken === 'string')
                return taken;
            const quote = taken;
            // live 但没有 cwd 的会话不在列表里，也允许直接用完整 id
            const resolved = await manager.resolveSessionTarget(targetArg, { acceptUnlisted: 'live' });
            if (!resolved.ok)
                return `⚠️ ${resolved.error}\n用 /sessions 里的 8 位短 id。`;
            const target = { id: resolved.target.sessionId };
            await manager.fillSessionTitles([target]);
            const sessionId = target.id;
            const title = target.title ?? await manager.sessionTitle(sessionId);
            const label = sessionTargetLabel(sessionId, title);
            // 等回答时文本是答案：答案不接受引用，整条拒绝
            if (manager.isAwaitingAnswer(sessionId) && quote !== undefined) {
                return '⚠️ 不支持带引用的答案';
            }
            const body = quote === undefined
                ? text
                : buildPromptBody({ quote: quote.quote, text });
            const outcome = await manager.sendTo(sessionId, body);
            if (outcome.ok) {
                let receipt;
                switch (outcome.kind) {
                    case 'answer-mode':
                        return `💡 请发送回答: ${label}`;
                    case 'queued':
                    case 'steered': {
                        // 排队 / 插话回执带有效期，必须当场交给发送层
                        const current = manager.isCurrentSession(sessionId);
                        const body = outcome.kind === 'queued'
                            ? queuedPromptReceipt(sessionId, title, outcome.messageId, current, manager.canMutateQueue())
                            : steeredPromptReceipt(sessionId, title, current);
                        sendText(body, RECEIPT_TTL_MS);
                        return;
                    }
                    case 'answered':
                        receipt = `✅ 已回答${label}`;
                        break;
                    default:
                        receipt = `✅ 已发送到${label}`;
                        break;
                }
                // 消息已经交给目标会话：下一步无非是再发一条、切过去看，或停下来。
                const current = manager.isCurrentSession(sessionId);
                const links = sessionLinkRow(sessionId, {
                    // 当前会话的回执已经说明消息交给谁了，不再重复给「状态」入口。
                    inspectable: !current,
                    referenceable: manager.sessionReferencesAvailable(),
                    resumable: !current,
                });
                return `${receipt}\n\n${links}`;
            }
            switch (outcome.reason) {
                case 'not-found':
                    return `⚠️ 没有这个会话: ${label}`;
                case 'locked':
                    return `⚠️ 这个会话正在别处使用: ${label}`;
                case 'archived':
                    return `⚠️ 该会话已归档: ${label}\n先 /sessions unarchive ${displayId(sessionId)}。`;
                case 'forbidden':
                    return `⚠️ 这个会话属于另一个用户: ${label}`;
                case 'empty':
                    return `⚠️ 缺少文本: ${label}\n/to ${displayId(sessionId)} <文本>`;
                default:
                    return `❌ 发送失败: ${label}\n${outcome.message ?? '未知错误'}`;
            }
        },
    };
}
//# sourceMappingURL=to.js.map