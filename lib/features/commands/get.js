/**
 * `/get <路径>` — 把本地文件发到当前聊天
 *
 * 正文里的本地文件链接会被出站改写成本命令（见 features/file-links.ts），
 * 用户点链接或手动输入都能发。图片 / 视频 / 语音按扩展名走对应
 * 通道，其余走通用文件通道。文件发送与正文共用同一条出站队列：命令只把
 * 「发哪个文件」交给发送端口，失败分类、重试、排队与未送达告知都归发送层。
 *
 * 与 `/run`、`/ls` 同一组扩展功能：默认根目录是宿主进程的当前目录；开头写
 * `#<会话>` 时按该会话此刻的工作目录解析。只有唯一绑定用户（`access.owner`）能执行，
 * 文件也只会发到该用户的私聊，因此不限制目录：给什么路径就发什么，存在性与
 * 「是不是普通文件」由发送前检查。
 */
import { statSync } from 'node:fs';
import { parseRest, usageHint } from "./args.js";
import { resolveLsTarget } from "./ls.js";
import { resolveSessionDirectory, takeSessionPrefix } from "./session-cwd.js";
const USAGE = [
    '### 📖 /get 用法',
    '',
    '`/get <路径>` 发送文件',
    '`/get #<会话> <路径>` 按该会话的工作目录发送文件',
    '',
    '路径相对当前目录（dsh 进程启动时所在的位置）或指定会话的工作目录；也可用绝对路径或 `~`',
].join('\n');
export function getCommand({ sendFile, shell, manager, logger }) {
    return {
        name: 'get',
        group: '文件与执行',
        // 发文件等于让人取走这台电脑上的文件：与 /ls 同一权限面
        description: '发送本地文件',
        usage: USAGE,
        handler: async (cmdCtx) => {
            // 整行都是路径：带空格的路径不用引号也对，写了引号就去掉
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
            // 只发给唯一绑定用户：目标在发送端口里绑定，这里只说发哪个文件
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