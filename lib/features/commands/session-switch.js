import { ArgError, parseArgs } from "./args.js";
import { commandLinkRaw } from "../format/inline.js";
export function sessionCommand({ manager, refreshCommands }) {
    return {
        name: 'session',
        group: '会话',
        description: '查看或设置会话功能',
        usage: [
            '### 📖 /session 用法',
            '',
            '`/session` 查看会话功能',
            '`/session on` 开启会话功能',
            '`/session off` 关闭会话功能',
            '',
            '开启时接收全部会话消息和提问、审批；关闭时只保留少量本机与帮助命令；默认开，不能改默认',
        ].join('\n'),
        handler: async (cmdCtx) => {
            let parsed;
            try {
                parsed = parseArgs(cmdCtx.raw ?? '', { command: 'session' });
            }
            catch (err) {
                if (err instanceof ArgError)
                    return err.message;
                throw err;
            }
            if (parsed.words.length === 0) {
                const current = manager.isSessionFeatureEnabled();
                return [
                    '### 🗂 会话功能',
                    '',
                    `**当前**: ${current ? '开' : '关'}`,
                    '**默认**: 开',
                    '',
                    commandLinkRaw('/session on', `/session 开${current ? ' ✅' : ''}`),
                    commandLinkRaw('/session off', `/session 关${current ? '' : ' ✅'}`),
                ].join('\n');
            }
            if (parsed.words.length > 1 || (parsed.words[0] !== 'on' && parsed.words[0] !== 'off')) {
                return '⚠️ 用法: /session on|off';
            }
            const next = parsed.words[0] === 'on';
            manager.setSessionFeatureEnabled(next);
            await refreshCommands?.();
            return `✅ 已${next ? '开启' : '关闭'}会话功能`;
        },
    };
}
//# sourceMappingURL=session-switch.js.map