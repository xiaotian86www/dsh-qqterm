import type { CommandDeps, SlashCommand } from './types.ts';
import { createCommandRegistry, isCommandAvailable, type CommandRegistry } from './availability.ts';
import type { OutboundPort } from '../ports.ts';
import { newCommand, compactCommand } from './session.ts';
import { teamCommand, worktreeCommand } from './session-mode.ts';
import { sessionsCommand } from './sessions.ts';
import { sessionCommand } from './session-switch.ts';
import { toCommand } from './to.ts';
import { pullCommand } from './pull.ts';
import { modelCommand } from './model.ts';
import { reasoningCommand } from './reasoning.ts';
import { costCommand } from './cost.ts';
import { sessionStatusCommand } from './session-status.ts';
import { actionsCommand } from './actions.ts';
import { tasksCommand } from './tasks.ts';
import { scheduleCommand } from './schedule.ts';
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

export function buildCommandRegistry(deps: CommandDeps): CommandRegistry {
  const commands: SlashCommand[] = [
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

  let registry: CommandRegistry;
  // help 要看到完整注册表（含自己），所以惰性引用
  commands.push(helpCommand(deps, () => registry.visible()));
  const core = new Set(['session', 'help', 'plugins', 'ls', 'get', 'diff', 'run']);
  registry = createCommandRegistry(commands.map((command) => {
    const wired = withQueuedReply(command, deps.sendText);
    const primary = Array.isArray(command.name) ? command.name[0] : command.name;
    if (primary !== undefined && core.has(primary)) return wired;
    return { ...wired, available: () => (deps.manager.isSessionFeatureEnabled?.() ?? true) && isCommandAvailable(command) };
  }));
  return registry;
}

/** 命令返回字符串会被宿主直接发出，绕过发送层；统一改成经 OutboundPort 发送 */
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
