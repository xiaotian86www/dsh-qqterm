/**
 * 命令注册中心（功能层）
 *
 * 命令按文件拆分，此处只编排：构造完整列表、注入依赖，并把字符串回复统一交给
 * OutboundPort（命令不能把正文交回宿主代发）。
 */
import type { CommandDeps, SlashCommand } from './types.ts';
import { createCommandRegistry, type CommandRegistry } from './availability.ts';
import type { OutboundPort } from '../ports.ts';
import { newCommand, resetCommand, compactCommand } from './session.ts';
import { teamCommand, worktreeCommand } from './session-mode.ts';
import { goalCommand } from './goal.ts';
import { sessionsCommand } from './sessions.ts';
import { toCommand } from './to.ts';
import { pullCommand } from './pull.ts';
import { modelCommand } from './model.ts';
import { reasoningCommand } from './reasoning.ts';
import { costCommand } from './cost.ts';
import { sessionStatusCommand } from './session-status.ts';
import { presetCommand } from './preset.ts';
import { permissionCommand } from './permission.ts';
import { retryCommand } from './retry.ts';
import { helpCommand } from './help.ts';
import { pluginsCommand } from './plugins.ts';
import { steerCommand, stopCommand, unqueueCommand } from './misc.ts';
import { lsCommand } from './ls.ts';
import { getCommand } from './get.ts';
import { diffCommand } from './diff.ts';
import { runCommand } from './run.ts';

/**
 * 构建功能层命令注册表
 *
 * help 的闭包看到的是完整注册表（含自身与扩展命令）。返回前统一包装字符串回复。
 */
export function buildCommandRegistry(deps: CommandDeps): CommandRegistry {
  const commands: SlashCommand[] = [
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

  let registry: CommandRegistry;
  // help 需要访问完整注册表（含自身与扩展命令），通过闭包惰性引用
  commands.push(helpCommand(deps, () => registry.visible()));
  registry = createCommandRegistry(commands.map((command) => withQueuedReply(command, deps.sendText)));
  return registry;
}

/**
 * 命令返回字符串时由宿主直接发——那是唯一绕过发送层的出站路径。
 * 统一改成：返回字符串就走发送层（无会话队列 + 回执有效期），不再把正文交给宿主代发。
 */
function withQueuedReply(command: SlashCommand, sendText: OutboundPort['text']): SlashCommand {
  return {
    ...command,
    handler: async (cmdCtx) => {
      const result = await command.handler(cmdCtx);
      if (typeof result !== 'string') return;
      sendText(result);
    },
  };
}
