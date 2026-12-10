/**
 * `/worktree` 与 `/team` — 查看当前状态或设置「新会话」的两个开关。
 *
 * 只影响之后新建的会话：工作树让新会话先建一棵树，团队让新会话进入团队模式。
 * 开关默认都是关，没有 `--default`（部署默认值不可改）；按聊天记在内存里，
 * 重启即丢。
 */
import type { CommandDeps, SlashCommand } from './types.ts';
import type { SessionManager } from '../session/index.ts';
import { ArgError, parseArgs } from './args.ts';
import { ownerOnlyAuth } from './auth.ts';
import { getScopePeer, sendMarkdownChunked } from '../shared/index.ts';
import type { ChatScope } from '../types.ts';
import { commandLinkRaw } from '../shared/inline.ts';
import { unavailableCommandReply } from './availability.ts';

/** 一个开关命令的差异面：查看与设置的结构完全一样 */
interface FlagMode {
  name: 'worktree' | 'team';
  icon: string;
  title: string;
  description: string;
  onText: string;
  offText: string;
  available: (manager: SessionManager) => boolean;
  /** 当前值：有会话取会话，没有会话取下一条消息的待定值 */
  view: (manager: SessionManager, scope: ChatScope, peerId: string) => FlagView;
  setEnabled: (manager: SessionManager, enabled: boolean) => void;
}

/** 查看视图的「当前」：与 /model、/preset 同一口径 */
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
    onText: '新会话开在独立工作树',
    offText: '新会话不开工作树',
    available: (manager) => manager.worktreesAvailable(),
    view: (manager, scope, peerId) => manager.getWorktreeSettings(scope, peerId),
    setEnabled: (manager, enabled) => manager.setPendingWorktree(enabled),
  },
  team: {
    name: 'team',
    icon: '👥',
    title: '团队模式',
    description: '查看或设置团队模式',
    onText: '新会话开团队模式',
    offText: '新会话不开团队模式',
    available: (manager) => manager.teamsAvailable(),
    view: (manager, scope, peerId) => manager.getTeamSettings(scope, peerId),
    setEnabled: (manager, enabled) => manager.setPendingTeam(enabled),
  },
};

function flagCommand(deps: CommandDeps, mode: FlagMode): SlashCommand {
  const { manager, config, logger } = deps;
  return {
    name: mode.name,
    // 管理类指令：只允许唯一绑定用户
    scope: 'all',
    authorized: ownerOnlyAuth(config, logger),
    // 服务可能晚于插件挂载：每次现查，缺了按未知指令回绝
    available: () => mode.available(manager),
    description: mode.description,
    usage: [
      `### 📖 /${mode.name} 用法`,
      '',
      `\`/${mode.name}\` 查看当前${mode.title}`,
      `\`/${mode.name} on\` ${mode.onText}`,
      `\`/${mode.name} off\` ${mode.offText}`,
      '',
      '设置只影响新会话，不改当前会话；默认关，不能改默认',
    ].join('\n'),
    handler: async (cmdCtx) => {
      // SDK 的命令表是注册期快照：能力翻转到不可用时由 handler 自己按未知指令回绝
      if (!mode.available(manager)) return unavailableCommandReply(cmdCtx, mode.name);

      let parsed: ReturnType<typeof parseArgs>;
      try {
        parsed = parseArgs(cmdCtx.command?.raw ?? '', { command: mode.name });
      } catch (err) {
        if (err instanceof ArgError) return err.message;
        throw err;
      }

      // 无参数：当前值 + 不可改的默认关闭，再接两个可点击动作。当前值随会话走，
      // 没有会话时就是下一条消息要用的待定值（与 /model、/preset 同一口径）
      if (parsed.words.length === 0) {
        const { scope, peerId } = getScopePeer(cmdCtx);
        const view = mode.view(manager, scope, peerId);
        const lines: string[] = [
          `### ${mode.icon} ${mode.title}`,
          '',
          `**当前**: ${view.current ? '开' : '关'}`,
          '**默认**: 关',
        ];
        if (view.hasSession) lines.push('', '> 💡 仅对新会话生效');
        lines.push(
          '',
          commandLinkRaw(`/${mode.name} on`, `/${mode.name} 开${view.current ? ' ✅' : ''}`),
          commandLinkRaw(`/${mode.name} off`, `/${mode.name} 关${view.current ? '' : ' ✅'}`),
        );
        await sendMarkdownChunked(cmdCtx, lines.join('\n'), config.textChunkLimit);
        return { kind: 'noop' as const };
      }

      if (parsed.words.length > 1 || (parsed.words[0] !== 'on' && parsed.words[0] !== 'off')) {
        return `⚠️ 用法: /${mode.name} on|off`;
      }

      const next = parsed.words[0] === 'on';
      mode.setEnabled(manager, next);
      const head = `✅ 已${next ? '开启' : '关闭'}${mode.title}`;
      // 有会话时说明作用范围：这次改的是之后新建的会话
      if (manager.currentSessionId() === undefined) return head;
      return `${head}\n\n> 💡 仅对新会话生效`;
    },
  };
}

export function worktreeCommand(deps: CommandDeps): SlashCommand {
  return flagCommand(deps, MODES.worktree);
}

export function teamCommand(deps: CommandDeps): SlashCommand {
  return flagCommand(deps, MODES.team);
}
