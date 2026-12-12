import { sendMarkdownChunked } from "../shared/send-helper.js";
import { newCommand, resetCommand, compactCommand } from "./session.js";
import { teamCommand, worktreeCommand } from "./session-mode.js";
import { goalCommand } from "./goal.js";
import { sessionsCommand } from "./sessions.js";
import { toCommand } from "./to.js";
import { pullCommand } from "./pull.js";
import { lsCommand } from "./ls.js";
import { getCommand } from "./get.js";
import { diffCommand } from "./diff.js";
import { runCommand } from "./run.js";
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
/**
 * 构建标准命令列表
 */
export function buildCommandList(deps) {
    const commands = [
        newCommand(deps),
        worktreeCommand(deps),
        teamCommand(deps),
        resetCommand(deps),
        compactCommand(deps),
        goalCommand(deps),
        sessionsCommand(deps),
        toCommand(deps),
        pullCommand(deps),
        lsCommand(deps),
        getCommand(deps),
        diffCommand(deps),
        runCommand(deps),
        modelCommand(deps),
        reasoningCommand(deps),
        costCommand(deps),
        sessionStatusCommand(deps),
        // 可选能力门控命令始终注册，由命令自己现查可用性并「按未知指令」回复。
        // 不能在构造期求值：服务可能晚于插件 apply 才挂载。
        presetCommand(deps),
        permissionCommand(deps),
        stopCommand(deps),
        // 插话与取消排队走宿主 sessionController.updateQueue；能力现查，缺服务时
        // 按未知指令处理，排队回执也不给链接。
        steerCommand(deps),
        unqueueCommand(deps),
        retryCommand(deps),
        pluginsCommand(deps),
    ];
    // help 需要访问完整列表（含自身），通过闭包惰性引用
    commands.push(helpCommand(deps, () => commands));
    return commands.map(withQueuedReply);
}
/**
 * 命令返回字符串时由宿主直接发——那是唯一绕过发送层的出站路径。
 * 统一改成：返回字符串就走发送层（无会话队列 + 回执有效期）并发 noop，
 * 命令表里没有哪条命令能把正文交给宿主代发。
 */
function withQueuedReply(command) {
    return {
        ...command,
        handler: async (cmdCtx) => {
            const result = await command.handler(cmdCtx);
            if (typeof result !== 'string')
                return result;
            await sendMarkdownChunked(result);
            return { kind: 'noop' };
        },
    };
}
//# sourceMappingURL=index.js.map