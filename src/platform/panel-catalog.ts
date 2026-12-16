/**
 * 把命令注册表包成面板快照 — 功能层只认 PanelCatalogLike，分组、归组与当前
 * 可见命令由命令在这里交出，可见性每次同步时现查。
 */
import type { PanelCatalogLike } from './command-panel.ts';
import { visibleCommands } from '../features/commands/availability.ts';
import { COMMAND_GROUPS, commandGroupOf } from '../features/commands/catalog.ts';
import type { SlashCommand } from '../features/commands/types.ts';

export function commandPanelCatalog(commands: readonly SlashCommand[]): PanelCatalogLike {
  return {
    groups: COMMAND_GROUPS,
    groupOf: commandGroupOf,
    visible: () => visibleCommands(commands),
  };
}
