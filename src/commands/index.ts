/**
 * 斜杠命令注册中心
 *
 * 每个命令拆分为独立文件，此处仅编排。工厂函数注入依赖，统一导出命令列表。
 */
import type { CommandDeps, SlashCommand } from './types.ts';
import type { OutboundPort } from '../features/ports.ts';
import { newCommand, resetCommand, compactCommand } from './session.ts';
import { teamCommand, worktreeCommand } from './session-mode.ts';
import { goalCommand } from './goal.ts';
import { sessionsCommand } from './sessions.ts';
import { toCommand } from './to.ts';
import { pullCommand } from './pull.ts';
import { lsCommand } from './ls.ts';
import { getCommand } from './get.ts';
import { diffCommand } from './diff.ts';
import { runCommand } from './run.ts';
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

/**
 * 构建标准命令列表
 */
export function buildCommandList(deps: CommandDeps): SlashCommand[] {
  const commands: SlashCommand[] = [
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

  return commands.map((command) => withQueuedReply(command, deps.sendText));
}

/**
 * 命令返回字符串时由宿主直接发——那是唯一绕过发送层的出站路径。
 * 统一改成：返回字符串就走发送层（无会话队列 + 回执有效期）并发 noop，
 * 命令表里没有哪条命令能把正文交给宿主代发。
 */
function withQueuedReply(command: SlashCommand, sendText: OutboundPort['text']): SlashCommand {
  return {
    ...command,
    handler: async (cmdCtx) => {
      const result = await command.handler(cmdCtx);
      if (typeof result !== 'string') return result;
      sendText(result);
      return { kind: 'noop' };
    },
  };
}