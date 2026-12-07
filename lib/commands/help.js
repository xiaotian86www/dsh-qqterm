import { ArgError, parseArgs } from "./args.js";
import { sendMarkdownChunked } from "../shared/index.js";
import { commandLink } from "../shared/inline.js";
import { visibleCommands } from "./availability.js";
import { COMMAND_GROUPS } from "./catalog.js";
import { buildUnknownCommandReply, collectCommandNames, suggestCommand, } from "../middleware/unknown-command.js";
/** 命令的主名：name 可能是数组，第一项是主名 */
function primaryName(cmd) {
    return Array.isArray(cmd.name) ? (cmd.name[0] ?? '') : cmd.name;
}
/** 别名：name 数组里除主名之外的名字 */
function aliasesOf(cmd) {
    const names = Array.isArray(cmd.name) ? cmd.name : [cmd.name];
    return names.slice(1);
}
/** 按主名或别名查找命令（`/help think` 与 `/help reasoning` 等价） */
function findCommand(commands, name) {
    const needle = name.toLowerCase();
    return commands.find((cmd) => {
        const names = Array.isArray(cmd.name) ? cmd.name : [cmd.name];
        return names.some((candidate) => candidate.toLowerCase() === needle);
    });
}
/** 用法页：命令自带 usage；不带参数的指令用一行签名兜底 */
function usagePage(cmd) {
    const name = primaryName(cmd);
    const page = cmd.usage ?? [
        `### 📖 /${name} 用法`,
        '',
        `\`/${name}\` ${cmd.description ?? ''}`.trimEnd(),
    ].join('\n');
    const aliases = aliasesOf(cmd).map((alias) => `\`/${alias}\``);
    if (aliases.length === 0)
        return page;
    // 别名挂在标题下：主名与别名共用同一份用法，不各写一页
    const [title, ...rest] = page.split('\n\n');
    return [title, `**别名**: ${aliases.join(' · ')}`, ...rest].join('\n\n');
}
/** 索引行：点击填 `/help <命令>`，看用法不会误触发换会话、发文件 */
function indexLine(cmd) {
    const name = primaryName(cmd);
    const aliases = aliasesOf(cmd).map((alias) => `\`/${alias}\``);
    const suffix = aliases.length > 0 ? `（别名 ${aliases.join(' · ')}）` : '';
    return `· ${commandLink(`/help ${name}`, `/${name}`)} ${cmd.description ?? ''}${suffix}`.trimEnd();
}
/** /help — 按指令目录查看所有指令 */
export function helpCommand({ config }, allCommands) {
    return {
        name: 'help',
        scope: 'all',
        description: '查看指令',
        usage: [
            '### 📖 /help 用法',
            '',
            '`/help` 查看所有指令',
            '`/help <命令>` 查看某个指令的用法',
        ].join('\n'),
        handler: async (cmdCtx) => {
            // 参数走共用解析器：只收一个指令名，多写一段按参数错误回绝
            let parsed;
            try {
                parsed = parseArgs(cmdCtx.command?.raw ?? '', { command: 'help' });
            }
            catch (error) {
                if (error instanceof ArgError)
                    return error.message;
                throw error;
            }
            // 能力门控在每次查看时现算：晚挂载的服务立刻出现在用法页
            const commands = visibleCommands(allCommands());
            const [name] = parsed.words;
            if (name !== undefined) {
                if (parsed.words.length > 1)
                    return '⚠️ 只能看一个指令 · 用法: /help <命令>';
                const target = findCommand(commands, name);
                if (target === undefined) {
                    // 与未知指令守卫共用回执：同样的回显、建议与 /help 指引
                    const candidate = { raw: name, name: name.toLowerCase(), prefix: '/' };
                    const suggestion = suggestCommand(candidate.name, collectCommandNames(commands));
                    return buildUnknownCommandReply(candidate, suggestion, { context: 'help' }).markdown;
                }
                await sendMarkdownChunked(cmdCtx, usagePage(target), config.textChunkLimit);
                return { kind: 'noop' };
            }
            const lines = [`### 🤖 指令（${commands.length} 个）`];
            const byName = new Map();
            for (const cmd of commands)
                byName.set(primaryName(cmd), cmd);
            // 组间、组内都按目录顺序；目录里没有的命令排在最后，不显示组名
            const listed = new Set();
            for (const group of COMMAND_GROUPS) {
                const entries = group.names
                    .map((entry) => byName.get(entry))
                    .filter((entry) => entry !== undefined);
                if (entries.length === 0)
                    continue;
                lines.push('', `**${group.label}**`, ...entries.map(indexLine));
                for (const entry of entries)
                    listed.add(primaryName(entry));
            }
            const rest = commands.filter((cmd) => !listed.has(primaryName(cmd)));
            if (rest.length > 0)
                lines.push('', ...rest.map(indexLine));
            await sendMarkdownChunked(cmdCtx, lines.join('\n'), config.textChunkLimit);
            return { kind: 'noop' };
        },
    };
}
//# sourceMappingURL=help.js.map