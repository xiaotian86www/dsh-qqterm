import { buildUnknownCommandReply, parseCommandCandidate } from './unknown-command.ts';
import type { CommandContext, SlashCommand } from './types.ts';

/**
 * 可选能力门控：命令始终注册，但「现在能不能用」必须在每个使用点现算。
 * 不把 `available()` 的结果存成常量——服务可能在插件 apply 之后才挂载，也可能中途卸载。
 * 未声明 `available` 的命令永远可用。
 */
export function isCommandAvailable(command: SlashCommand): boolean {
  return command.available?.() ?? true;
}

/** 当前可用的命令子集：帮助、未知指令守卫与指令面板都从这里取。 */
export function visibleCommands(commands: readonly SlashCommand[]): SlashCommand[] {
  return commands.filter(isCommandAvailable);
}

/** 功能层持有的命令注册表：全量表供解析，可见集供帮助、建议与面板。 */
export interface CommandRegistry {
  /** 全量命令表（含当前不可用命令），入站解析只认它，由 handler 自己按未知指令回绝 */
  readonly all: readonly SlashCommand[];
  /** 当前可用命令；每次调用现查每条命令的可用性 */
  visible(): readonly SlashCommand[];
}

export function createCommandRegistry(commands: readonly SlashCommand[]): CommandRegistry {
  return { all: commands, visible: () => visibleCommands(commands) };
}

/**
 * 能力翻转后不可用的命令仍会命中 handler；复用未知指令回复保持文案逐字一致。
 * 候选指令按真实入站文本构造，才能给出正确的「未知指令名」与相近指令建议。
 */
export function unavailableCommandReply(ctx: CommandContext, name: string): string {
  const candidate = parseCommandCandidate(ctx.text ?? '') ?? {
    raw: name,
    name,
    prefix: '/' as const,
  };
  return buildUnknownCommandReply(candidate, undefined);
}
