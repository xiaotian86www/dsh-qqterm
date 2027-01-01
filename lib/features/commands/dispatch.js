import { errorMessage } from "../../errors.js";
import { isCommandAvailable, unavailableCommandReply } from "./availability.js";
import { COMMAND_PREFIXES, buildUnknownCommandReply, collectCommandNames, parseCommandCandidate, suggestCommand, } from "./unknown-command.js";
const COMMAND_RE = /^(\S+)(?:\s+([\s\S]*))?$/;
/** 关闭会话功能时仍可用的命令；其余按未知指令处理 */
const CORE_COMMANDS = new Set(['session', 'help', 'plugins', 'ls', 'get', 'diff', 'run']);
function commandNamesOf(command) {
    return Array.isArray(command.name) ? command.name : [command.name];
}
function cleanContent(content) {
    return content.trim().replace(/<@!?[^>]+>\s*/g, '').trim();
}
export function findCommandInvocation(content, commands) {
    const cleaned = cleanContent(content);
    if (cleaned === '')
        return undefined;
    const prefix = COMMAND_PREFIXES.find((candidate) => cleaned.startsWith(candidate));
    if (prefix === undefined)
        return undefined;
    const match = COMMAND_RE.exec(cleaned.slice(prefix.length));
    if (match === null)
        return undefined;
    const typed = match[1] ?? '';
    const raw = match[2] ?? '';
    const name = typed.toLowerCase();
    const command = commands.find((candidate) => commandNamesOf(candidate).some((candidateName) => candidateName.toLowerCase() === name));
    if (command === undefined)
        return undefined;
    return { command, name, raw };
}
export function createCommandRouter(commands, options) {
    const { manager, sendText, logger } = options;
    return {
        async handle(message) {
            const invocation = findCommandInvocation(message.text, commands.all);
            if (invocation !== undefined) {
                const context = {
                    name: invocation.name,
                    raw: invocation.raw,
                    text: message.text,
                    ...(message.quote === undefined ? {} : { quote: message.quote }),
                };
                const enabled = manager.isSessionFeatureEnabled?.() ?? true;
                if ((!enabled && !CORE_COMMANDS.has(invocation.name)) || !isCommandAvailable(invocation.command)) {
                    sendText(unavailableCommandReply(context, invocation.name));
                    return true;
                }
                try {
                    await invocation.command.handler(context);
                }
                catch (err) {
                    logger?.error?.(`qqterm: 命令执行失败 (${invocation.name}): ${errorMessage(err)}`);
                    sendText('⚠️ 处理指令时出现异常');
                }
                return true;
            }
            if ((manager.isSessionFeatureEnabled?.() ?? true) && manager.tryAnswer(message.text.trim()))
                return true;
            const candidate = parseCommandCandidate(message.text);
            if (candidate !== undefined) {
                const names = collectCommandNames(commands.visible());
                const suggestion = suggestCommand(candidate.name, names);
                logger?.debug?.(`[qqterm] unknown command: ${candidate.prefix}${candidate.raw}`);
                sendText(buildUnknownCommandReply(candidate, suggestion));
                return true;
            }
            return false;
        },
    };
}
//# sourceMappingURL=dispatch.js.map