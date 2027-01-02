import { createCommandRegistry, isCommandAvailable } from "./availability.js";
import { newCommand, compactCommand } from "./session.js";
import { teamCommand, worktreeCommand } from "./session-mode.js";
import { sessionsCommand } from "./sessions.js";
import { sessionCommand } from "./session-switch.js";
import { toCommand } from "./to.js";
import { pullCommand } from "./pull.js";
import { modelCommand } from "./model.js";
import { reasoningCommand } from "./reasoning.js";
import { costCommand } from "./cost.js";
import { sessionStatusCommand } from "./session-status.js";
import { actionsCommand } from "./actions.js";
import { tasksCommand } from "./tasks.js";
import { scheduleCommand } from "./schedule.js";
import { presetCommand } from "./preset.js";
import { permissionCommand } from "./permission.js";
import { retryCommand } from "./retry.js";
import { helpCommand } from "./help.js";
import { pluginsCommand } from "./plugins.js";
import { steerCommand, stopCommand, unqueueCommand } from "./misc.js";
import { lsCommand } from "./ls.js";
import { getCommand } from "./get.js";
import { diffCommand } from "./diff.js";
import { runCommand } from "./run.js";
export function buildCommandRegistry(deps) {
    const commands = [
        // 命令表顺序决定 /help 的分组顺序与组内顺序；每条命令都必须在声明里写 group
        newCommand(deps),
        worktreeCommand(deps),
        teamCommand(deps),
        sessionCommand(deps),
        compactCommand(deps),
        sessionsCommand(deps),
        toCommand(deps),
        pullCommand(deps),
        sessionStatusCommand(deps),
        actionsCommand(deps),
        tasksCommand(deps),
        scheduleCommand(deps),
        stopCommand(deps),
        steerCommand(deps),
        unqueueCommand(deps),
        retryCommand(deps),
        modelCommand(deps),
        reasoningCommand(deps),
        costCommand(deps),
        presetCommand(deps),
        permissionCommand(deps),
        lsCommand(deps),
        getCommand(deps),
        diffCommand(deps),
        runCommand(deps),
        pluginsCommand(deps),
    ];
    let registry;
    // help 要看到完整注册表（含自己），所以惰性引用
    commands.push(helpCommand(deps, () => registry.visible()));
    const core = new Set(['session', 'help', 'plugins', 'ls', 'get', 'diff', 'run']);
    registry = createCommandRegistry(commands.map((command) => {
        const wired = withQueuedReply(command, deps.sendText);
        const primary = Array.isArray(command.name) ? command.name[0] : command.name;
        if (primary !== undefined && core.has(primary))
            return wired;
        return { ...wired, available: () => (deps.manager.isSessionFeatureEnabled?.() ?? true) && isCommandAvailable(command) };
    }));
    return registry;
}
/** 命令返回字符串会被宿主直接发出，绕过发送层；统一改成经 OutboundPort 发送 */
function withQueuedReply(command, sendText) {
    return {
        ...command,
        handler: async (cmdCtx) => {
            const result = await command.handler(cmdCtx);
            if (typeof result !== 'string')
                return;
            sendText(result);
        },
    };
}
//# sourceMappingURL=index.js.map