/**
 * `/diff <路径>` — 看一个文件当前的改动（含已暂存与未暂存，不含已提交历史）。
 *
 * 与 `/ls`、`/get`、`/run` 同一组扩展功能：路径按宿主进程当前目录解析，与会话的
 * 工作区无关；仓库从文件所在目录往上找。轮末改动回执里的每个文件都链到这里。
 *
 * 只读：不改索引、不写工作区。未跟踪文件按「新增文件」合成一份 diff；二进制只
 * 说明不展开；超长按行数与字节截断。
 */
import { statSync } from 'node:fs';
import { parseRest } from "./args.js";
import { sessionAdminAuth } from "./sessions.js";
import { resolveLsTarget } from "./ls.js";
import { execRoot } from "../shell/local-exec.js";
import { runGit } from "../shell/git.js";
import { fileDiff } from "../transport/file-diff.js";
const USAGE = [
    '### 📖 /diff 用法',
    '',
    '\`/diff <路径>\` 查看文件的未提交改动',
    '',
    '路径相对当前目录（dsh 进程启动时所在的位置），也可用绝对路径或 \`~\`；未跟踪文件按新增文件展示',
].join('\n');
/** 把 diff 结果包成消息：标题 + diff 代码块（内容行都带 +/-/空格 前缀，不会截断围栏） */
function renderDiff(path, text) {
    return `📝 ${path}\n\n\`\`\`diff\n${text}\n\`\`\``;
}
export function diffCommand({ config, logger, git }) {
    const runner = git ?? runGit;
    return {
        name: 'diff',
        // 看代码改动 = 暴露这台电脑上的文件内容：与 /get、/ls 同一权限面
        scope: 'c2c',
        authorized: sessionAdminAuth(config, logger),
        description: '查看文件改动',
        usage: USAGE,
        handler: async (cmdCtx) => {
            // 整行都是路径：带空格的路径不用引号也对，写了引号就去掉
            const raw = parseRest(cmdCtx.command?.raw ?? '');
            if (raw === '')
                return '⚠️ 缺少文件路径 · 用法: /help diff';
            const target = resolveLsTarget(execRoot(), raw);
            try {
                if (statSync(target).isDirectory())
                    return `⚠️ 不是文件: \`${target}\``;
            }
            catch {
                // 不存在也可能是「已删除但仓库里还有记录」：交给 fileDiff 判，别提前回绝
            }
            const result = await fileDiff(runner, target, execRoot());
            switch (result.kind) {
                case 'diff':
                    return renderDiff(result.path, result.text);
                case 'unchanged':
                    return '✅ 该文件没有未提交的改动';
                case 'missing':
                    return `⚠️ 文件不存在: \`${target}\``;
                case 'no-git':
                    return '❌ 无法执行 git（没找到可用的 git 命令）';
                case 'not-repo':
                    return '❌ 当前目录不在 Git 仓库内';
                case 'outside':
                    return '❌ 该路径不在 Git 仓库内';
                case 'error':
                    return `❌ 读取 diff 失败: ${result.message}`;
            }
        },
    };
}
//# sourceMappingURL=diff.js.map