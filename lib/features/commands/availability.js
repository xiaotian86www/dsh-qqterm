import { buildUnknownCommandReply, parseCommandCandidate } from "./unknown-command.js";
/** 可用性必须现算：服务可能晚于 apply 挂载或中途卸载；未声明 available 的命令恒可用 */
export function isCommandAvailable(command) {
    return command.available?.() ?? true;
}
export function visibleCommands(commands) {
    return commands.filter(isCommandAvailable);
}
export function createCommandRegistry(commands) {
    return { all: commands, visible: () => visibleCommands(commands) };
}
/** 能力翻转后不可用的命令仍会命中 handler；候选按真实入站文本构造，才能给出正确的未知指令名与相近指令建议 */
export function unavailableCommandReply(ctx, name) {
    const candidate = parseCommandCandidate(ctx.text ?? '') ?? {
        raw: name,
        name,
        prefix: '/',
    };
    return buildUnknownCommandReply(candidate, undefined);
}
//# sourceMappingURL=availability.js.map