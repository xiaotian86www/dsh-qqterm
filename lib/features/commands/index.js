import { createCommandRegistry } from "./availability.js";
import { newCommand, resetCommand, compactCommand } from "./session.js";
import { teamCommand, worktreeCommand } from "./session-mode.js";
import { goalCommand } from "./goal.js";
import { sessionsCommand } from "./sessions.js";
import { toCommand } from "./to.js";
import { pullCommand } from "./pull.js";
import { modelCommand } from "./model.js";
import { reasoningCommand } from "./reasoning.js";
import { costCommand } from "./cost.js";
import { sessionStatusCommand } from "./session-status.js";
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
/**
 * 构建功能层命令注册表
 *
 * help 的闭包看到的是完整注册表（含自身与扩展命令）。返回前统一包装字符串回复。
 */
export function buildCommandRegistry(deps) {
    const commands = [
        // 命令表顺序就是分组顺序与组内顺序；每条命令都必须在声明里写 group
        newCommand(deps),
        worktreeCommand(deps),
        teamCommand(deps),
        resetCommand(deps),
        compactCommand(deps),
        goalCommand(deps),
        sessionsCommand(deps),
        toCommand(deps),
        pullCommand(deps),
        sessionStatusCommand(deps),
        stopCommand(deps),
        // 插话与取消排队走宿主 sessionController.updateQueue；能力现查，缺服务时
        // 按未知指令处理，排队回执也不给链接。
        steerCommand(deps),
        unqueueCommand(deps),
        retryCommand(deps),
        modelCommand(deps),
        reasoningCommand(deps),
        costCommand(deps),
        // 可选能力门控命令始终注册，由命令自己现查可用性并「按未知指令」回复。
        // 不能在构造期求值：服务可能晚于插件 apply 才挂载。
        presetCommand(deps),
        permissionCommand(deps),
        lsCommand(deps),
        getCommand(deps),
        diffCommand(deps),
        runCommand(deps),
        pluginsCommand(deps),
    ];
    let registry;
    // help 需要访问完整注册表（含自身与扩展命令），通过闭包惰性引用
    commands.push(helpCommand(deps, () => registry.visible()));
    registry = createCommandRegistry(commands.map((command) => withQueuedReply(command, deps.sendText)));
    return registry;
}
/**
 * 命令返回字符串时由宿主直接发——那是唯一绕过发送层的出站路径。
 * 统一改成：返回字符串就走发送层（无会话队列 + 回执有效期），不再把正文交给宿主代发。
 */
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