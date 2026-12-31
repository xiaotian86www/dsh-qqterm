import { statSync } from 'node:fs';
import { parseRest, usageHint } from "./args.js";
import { resolveLsTarget } from "./ls.js";
import { resolveSessionDirectory, takeSessionPrefix } from "./session-cwd.js";
const USAGE = [
    '### 📖 /get 用法',
    '',
    '`/get <路径>` 发送文件',
    '`/get s:<会话> <路径>` 按该会话的工作目录发送文件',
    '',
    '路径相对当前目录（dsh 进程启动时所在的位置）或指定会话的工作目录；也可用绝对路径或 `~`',
].join('\n');
export function getCommand({ sendFile, shell, manager, logger }) {
    return {
        name: 'get',
        group: '文件与执行',
        description: '发送本地文件',
        usage: USAGE,
        handler: async (cmdCtx) => {
            const raw = parseRest(cmdCtx.raw ?? '');
            if (raw === '')
                return `⚠️ 缺少文件路径${usageHint('get')}`;
            const prefix = takeSessionPrefix(raw);
            const arg = prefix === undefined ? raw : parseRest(prefix.rest);
            if (arg === '')
                return `⚠️ 缺少文件路径${usageHint('get')}`;
            if (sendFile === undefined)
                return '⚠️ 发送通道不可用';
            let base = shell.root();
            if (prefix !== undefined) {
                const resolved = await resolveSessionDirectory(manager, prefix.target, logger, 'get');
                if (!resolved.ok)
                    return resolved.text;
                base = resolved.directory;
            }
            // 目标聊天由发送端口绑定，这里只说发哪个文件
            const target = resolveLsTarget(base, arg);
            let isFile = false;
            try {
                isFile = statSync(target).isFile();
            }
            catch {
                return `⚠️ 文件不存在: \`${target}\``;
            }
            if (!isFile)
                return `⚠️ 不是文件: \`${target}\``;
            // 文件在声明后、排队轮到时消失，是投递层内部的事：它记日志并结束，不再回问命令
            sendFile(target);
            return;
        },
    };
}
//# sourceMappingURL=get.js.map