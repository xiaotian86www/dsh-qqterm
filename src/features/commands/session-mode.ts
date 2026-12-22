import type { CommandDeps, SlashCommand } from './types.ts';
import type { SessionManager } from '../session/index.ts';
import { ArgError, parseArgs } from './args.ts';
import { commandLinkRaw } from '../format/inline.ts';
import { unavailableCommandReply } from './availability.ts';

interface FlagMode {
  name: 'worktree' | 'team';
  icon: string;
  title: string;
  description: string;
  onText: string;
  offText: string;
  available: (manager: SessionManager) => boolean;
  view: (manager: SessionManager) => FlagView;
  setEnabled: (manager: SessionManager, enabled: boolean) => Promise<string | undefined> | string | undefined;
  scopeNote: string;
}

interface FlagView {
  hasSession: boolean;
  current: boolean;
}

const MODES: Record<'worktree' | 'team', FlagMode> = {
  worktree: {
    name: 'worktree',
    icon: '🌳',
    title: '工作树',
    description: '查看或设置工作树',
    onText: '下一个新会话开在独立工作树',
    offText: '下一个新会话不开工作树',
    available: (manager) => manager.worktreesAvailable(),
    view: (manager) => manager.getWorktreeSettings(),
    setEnabled: (manager, enabled) => manager.setWorktreeMode(enabled),
    scopeNote: '默认关，不能改默认',
  },
  team: {
    name: 'team',
    icon: '👥',
    title: '团队模式',
    description: '查看或设置团队模式',
    onText: '开团队模式',
    offText: '关团队模式',
    available: (manager) => manager.teamsAvailable(),
    view: (manager) => manager.getTeamSettings(),
    setEnabled: (manager, enabled) => manager.setTeamMode(enabled),
    scopeNote: '有会话时切当前会话，没有会话时对新会话生效；默认关，不能改默认',
  },
};

function flagCommand(deps: CommandDeps, mode: FlagMode): SlashCommand {
  const { manager } = deps;
  return {
    name: mode.name,
    group: '会话',
    available: () => mode.available(manager),
    description: mode.description,
    usage: [
      `### 📖 /${mode.name} 用法`,
      '',
      `\`/${mode.name}\` 查看当前${mode.title}`,
      `\`/${mode.name} on\` ${mode.onText}`,
      `\`/${mode.name} off\` ${mode.offText}`,
      '',
      mode.scopeNote,
    ].join('\n'),
    handler: async (cmdCtx) => {
      if (!mode.available(manager)) return unavailableCommandReply(cmdCtx, mode.name);

      let parsed: ReturnType<typeof parseArgs>;
      try {
        parsed = parseArgs(cmdCtx.raw ?? '', { command: mode.name });
      } catch (err) {
        if (err instanceof ArgError) return err.message;
        throw err;
      }

      if (parsed.words.length === 0) {
        const view = mode.view(manager);
        const lines: string[] = [
          `### ${mode.icon} ${mode.title}`,
          '',
          `**当前**: ${view.current ? '开' : '关'}`,
          '**默认**: 关',
        ];
        lines.push(
          '',
          commandLinkRaw(`/${mode.name} on`, `/${mode.name} 开${view.current ? ' ✅' : ''}`),
          commandLinkRaw(`/${mode.name} off`, `/${mode.name} 关${view.current ? '' : ' ✅'}`),
        );
        return lines.join('\n');
      }

      if (parsed.words.length > 1 || (parsed.words[0] !== 'on' && parsed.words[0] !== 'off')) {
        return `⚠️ 用法: /${mode.name} on|off`;
      }

      const next = parsed.words[0] === 'on';
      const error = await mode.setEnabled(manager, next);
      if (error !== undefined) return `❌ ${mode.title}切换失败: ${error}`;
      return `✅ 已${next ? '开启' : '关闭'}${mode.title}`;
    },
  };
}

export function worktreeCommand(deps: CommandDeps): SlashCommand {
  return flagCommand(deps, MODES.worktree);
}

export function teamCommand(deps: CommandDeps): SlashCommand {
  return flagCommand(deps, MODES.team);
}
