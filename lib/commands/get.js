/**
 * `/get <路径>` — 把本地文件发到当前聊天
 *
 * 正文里的本地文件链接会被出站改写成本命令（见 transport/file-links.ts），
 * 用户点链接或手动输入都能发。图片 / 视频 / 语音按扩展名走对应
 * 通道，其余走通用文件通道。文件发送与正文共用同一条出站队列：命令只把
 * 「发哪个文件」交给发送端口，失败分类、重试与排队都归发送层。
 *
 * 与 `/run`、`/ls` 同一组扩展功能：根目录是宿主进程的当前目录，与会话的工作区、
 * 运行目录都无关。只有唯一绑定用户（`access.owner`）能执行，
 * 文件也只会发到该用户的私聊，因此不限制目录：给什么路径就发什么，存在性与
 * 「是不是普通文件」由发送前检查。
 */
import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { parseRest } from "./args.js";
import { sessionAdminAuth } from "./sessions.js";
import { resolveLsTarget } from "./ls.js";
import { execRoot } from "../shell/local-exec.js";
import { createMediaSender } from "../media/send-media.js";
import { sendMarkdownChunked } from "../shared/send-helper.js";
import { errorMessage } from "../shared/utils.js";
const USAGE = [
    '### 📖 /get 用法',
    '',
    '`/get <路径>` 发送文件',
    '',
    '路径相对当前目录（dsh 进程启动时所在的位置），也可用绝对路径或 `~`',
].join('\n');
/** 发送层失败原因的说法：只说没送达，不给下一步建议 */
const FAULT_TEXT = {
    blocked: '被平台拦截',
    oversize: '超过平台上限',
    transient: '网络中断',
    unavailable: '通道不可用',
    expired: '等待期间已过期',
    overflow: '积压过多被丢弃',
};
function faultText(reason) {
    return FAULT_TEXT[reason] ?? '发送失败';
}
export function getCommand({ config, bot, logger, sendTask }) {
    return {
        name: 'get',
        // 发文件等于让人取走这台电脑上的文件：与 /ls 同一权限面
        scope: 'c2c',
        authorized: sessionAdminAuth(config, logger),
        description: '发送本地文件',
        usage: USAGE,
        handler: async (cmdCtx) => {
            // 整行都是路径：带空格的路径不用引号也对，写了引号就去掉
            const raw = parseRest(cmdCtx.command?.raw ?? '');
            if (raw === '')
                return '⚠️ 缺少文件路径 · 用法: /help get';
            const sender = bot;
            if (sender === undefined || sendTask === undefined)
                return '⚠️ 发送通道不可用';
            // 只发给唯一绑定用户：目标在媒体发送器里绑定，这里只说发哪个文件
            const media = createMediaSender(sender, config.access.owner);
            const target = resolveLsTarget(execRoot(), raw);
            let isFile = false;
            try {
                isFile = statSync(target).isFile();
            }
            catch {
                return `⚠️ 文件不存在: \`${target}\``;
            }
            if (!isFile)
                return `⚠️ 不是文件: \`${target}\``;
            const name = basename(target);
            let failure;
            let missing = false;
            const fate = await sendTask(undefined, `file ${name}`, async () => {
                try {
                    const result = await media.send(target);
                    if (result.outcome === 'missing')
                        missing = true;
                }
                catch (err) {
                    failure = errorMessage(err);
                    throw err;
                }
            }, (reason) => {
                void sendMarkdownChunked(`❌ 文件未送达: ${name}（${faultText(reason)}）`);
            });
            if (missing)
                return `⚠️ 文件不存在: \`${target}\``;
            if (fate.state === 'undelivered')
                return `❌ 发送失败: ${name}\n${failure ?? faultText(fate.reason)}`;
            if (fate.state === 'queued')
                return `⚠️ 文件还没发出（网络中断），恢复后重发: ${name}`;
            return { kind: 'noop' };
        },
    };
}
//# sourceMappingURL=get.js.map