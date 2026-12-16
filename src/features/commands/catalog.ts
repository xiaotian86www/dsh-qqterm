/**
 * 指令目录 — 分组与组内顺序的唯一来源
 *
 * /help 索引、指令面板与设置页都按这张表排：组间按表内顺序，组内按 names
 * 顺序。没收录的命令不显示组名，排在所有分组之后，不会从任何入口消失。
 */
export interface CommandGroup {
  readonly label: string;
  readonly names: readonly string[];
}

export const COMMAND_GROUPS: readonly CommandGroup[] = [
  { label: '会话', names: ['new', 'worktree', 'team', 'clear', 'compact', 'goal', 'sessions', 'to', 'pull', 'status'] },
  { label: '生成控制', names: ['stop', 'steer', 'unqueue', 'retry'] },
  { label: '模型与权限', names: ['model', 'reasoning', 'cost', 'preset', 'permission'] },
  { label: '文件与执行', names: ['ls', 'get', 'run'] },
  { label: '插件与帮助', names: ['plugins', 'help'] },
];

/** 命令所属分组：查表，未收录返回 undefined */
export function commandGroupOf(name: string): string | undefined {
  for (const group of COMMAND_GROUPS) {
    if (group.names.includes(name)) return group.label;
  }
  return undefined;
}
