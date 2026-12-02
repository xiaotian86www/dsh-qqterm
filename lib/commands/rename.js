import { parseRest } from "./args.js";
/** 回复里展示标题的上限（宿主标题上限 80 字节，这里只防一行过长） */
const TITLE_MAX = 40;
/** 标题压成单行：换行会打散回复，markdown 字符会被 QQ 渲染掉 */
function displayTitle(raw) {
    const cleaned = (raw ?? '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/[`*_~<>"']/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (cleaned === '')
        return '未命名会话';
    const chars = [...cleaned];
    return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX).join('')}…` : cleaned;
}
/** 当前没有可改名的会话时的提示 */
const NEW_SESSION_TITLE = '⚠️ 新会话还没有标题';
const NEW_SESSION_RENAME = '⚠️ 新会话还不能改名';
export function renameCommand({ manager }) {
    return {
        name: 'rename',
        scope: 'all',
        description: '重命名会话',
        usage: [
            '### 📖 /rename 用法',
            '',
            '`/rename <标题>` 重命名当前会话',
            '改别的会话用 `/sessions rename <id> <标题>`',
        ].join('\n'),
        handler: (cmdCtx) => {
            // 整行都是标题：带空格的标题不用引号也对，写了引号就去掉
            const raw = parseRest(cmdCtx.command?.raw ?? '');
            const currentId = manager.currentSessionId();
            // 不带参数 = 看一下现在叫什么，顺带给出下一步
            if (raw === '') {
                if (!manager.hasCurrentSession() || currentId === undefined) {
                    return NEW_SESSION_TITLE;
                }
                const title = displayTitle(manager.sessionTitle(currentId));
                return `🗂 当前会话名: 「${title}」\n改名用 /rename <新标题>`;
            }
            const outcome = manager.renameCurrentSession(raw);
            if (outcome.ok)
                return `✅ 会话名已改为「${displayTitle(outcome.title)}」`;
            switch (outcome.reason) {
                case 'no-session':
                    return NEW_SESSION_RENAME;
                case 'invalid':
                    return '⚠️ 新标题不能为空';
                case 'not-live':
                    return '⚠️ 会话已关闭';
                default:
                    return `❌ 改名失败: ${outcome.message ?? '未知错误'}`;
            }
        },
    };
}
//# sourceMappingURL=rename.js.map