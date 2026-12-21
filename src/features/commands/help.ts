/** 用法只在命令声明的 usage 维护，缺参统一指向 /help <命令> */
import type { CommandDeps, SlashCommand } from './types.ts';
import { ArgError, parseArgs } from './args.ts';
import { commandLink } from '../format/inline.ts';
import {
  buildUnknownCommandReply,
  collectCommandNames,
  suggestCommand,
} from './unknown-command.ts';

/** name 为数组时第一项是主名 */
function primaryName(cmd: SlashCommand): string {
  return Array.isArray(cmd.name) ? (cmd.name[0] ?? '') : cmd.name;
}

function aliasesOf(cmd: SlashCommand): string[] {
  const names = Array.isArray(cmd.name) ? cmd.name : [cmd.name];
  return names.slice(1);
}

function findCommand(commands: readonly SlashCommand[], name: string): SlashCommand | undefined {
  const needle = name.toLowerCase();
  return commands.find((cmd) => {
    const names = Array.isArray(cmd.name) ? cmd.name : [cmd.name];
    return names.some((candidate) => candidate.toLowerCase() === needle);
  });
}

function usagePage(cmd: SlashCommand): string {
  const name = primaryName(cmd);
  const page = cmd.usage ?? [
    `### 📖 /${name} 用法`,
    '',
    `\`/${name}\` ${cmd.description ?? ''}`.trimEnd(),
  ].join('\n');

  const aliases = aliasesOf(cmd).map((alias) => `\`/${alias}\``);
  if (aliases.length === 0) return page;
  // 别名挂在标题下：主名与别名共用同一份用法，不各写一页
  const [title, ...rest] = page.split('\n\n');
  return [title, `**别名**: ${aliases.join(' · ')}`, ...rest].join('\n\n');
}

/** 索引行：点击填 `/help <命令>`，看用法不会误触发换会话、发文件 */
function indexLine(cmd: SlashCommand): string {
  const name = primaryName(cmd);
  const aliases = aliasesOf(cmd).map((alias) => `\`/${alias}\``);
  const suffix = aliases.length > 0 ? `（别名 ${aliases.join(' · ')}）` : '';
  return `· ${commandLink(`/help ${name}`, `/${name}`)} ${cmd.description ?? ''}${suffix}`.trimEnd();
}

export function helpCommand(
  _deps: CommandDeps,
  visibleCommands: () => readonly SlashCommand[],
): SlashCommand {
  return {
    name: 'help',
    group: '插件与帮助',
    description: '查看指令',
    usage: [
      '### 📖 /help 用法',
      '',
      '`/help` 查看所有指令',
      '`/help <命令>` 查看某个指令的用法',
    ].join('\n'),
    handler: async (cmdCtx) => {
      let parsed;
      try {
        parsed = parseArgs(cmdCtx.raw ?? '', { command: 'help' });
      } catch (error) {
        if (error instanceof ArgError) return error.message;
        throw error;
      }
      const commands = visibleCommands();
      const [name] = parsed.words;

      if (name !== undefined) {
        if (parsed.words.length > 1) return '⚠️ 只能看一个指令 · 用法: /help <命令>';
        const target = findCommand(commands, name);
        if (target === undefined) {
          // 与未知指令守卫共用回执：同样的回显、建议与 /help 指引
          const candidate = { raw: name, name: name.toLowerCase(), prefix: '/' };
          const suggestion = suggestCommand(candidate.name, collectCommandNames(commands));
          return buildUnknownCommandReply(candidate, suggestion, { context: 'help' });
        }

        return usagePage(target);
      }

      const lines: string[] = [`### 🤖 指令（${commands.length} 个）`];
      const byName = new Map<string, SlashCommand>();
      for (const cmd of commands) byName.set(primaryName(cmd), cmd);

      // 组间按首次出现的顺序，组内按命令表顺序
      const grouped = new Map<string, SlashCommand[]>();
      for (const cmd of commands) {
        const entries = grouped.get(cmd.group);
        if (entries === undefined) grouped.set(cmd.group, [cmd]);
        else entries.push(cmd);
      }
      for (const [label, entries] of grouped) {
        lines.push('', `**${label}**`, ...entries.map(indexLine));
      }

      return lines.join('\n');
    },
  };
}
