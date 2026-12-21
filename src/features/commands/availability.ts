import { buildUnknownCommandReply, parseCommandCandidate } from './unknown-command.ts';
import type { CommandContext, SlashCommand } from './types.ts';

/** 可用性必须现算：服务可能晚于 apply 挂载或中途卸载；未声明 available 的命令恒可用 */
export function isCommandAvailable(command: SlashCommand): boolean {
  return command.available?.() ?? true;
}

export function visibleCommands(commands: readonly SlashCommand[]): SlashCommand[] {
  return commands.filter(isCommandAvailable);
}

/** 全量表供入站解析，可见集供帮助、建议与面板 */
export interface CommandRegistry {
  /** 含当前不可用命令；入站解析只认它，不可用的由 handler 按未知指令回绝 */
  readonly all: readonly SlashCommand[];
  /** 每次调用现查可用性 */
  visible(): readonly SlashCommand[];
}

export function createCommandRegistry(commands: readonly SlashCommand[]): CommandRegistry {
  return { all: commands, visible: () => visibleCommands(commands) };
}

/** 能力翻转后不可用的命令仍会命中 handler；候选按真实入站文本构造，才能给出正确的未知指令名与相近指令建议 */
export function unavailableCommandReply(ctx: CommandContext, name: string): string {
  const candidate = parseCommandCandidate(ctx.text ?? '') ?? {
    raw: name,
    name,
    prefix: '/' as const,
  };
  return buildUnknownCommandReply(candidate, undefined);
}
