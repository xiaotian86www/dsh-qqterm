import { ArgError, parseArgs } from "./args.js";
import { commandLinkRaw } from "../format/inline.js";
import { unavailableCommandReply } from "./availability.js";
const MODES = {
    worktree: {
        name: 'worktree',
        icon: '🌳',
        title: '工作树',
        description: '查看或设置工作树',
        onText: '新会话开在独立工作树',
        offText: '新会话不开工作树',
        available: (manager) => manager.worktreesAvailable(),
        view: (manager) => manager.getWorktreeSettings(),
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
        view: (manager) => manager.getTeamSettings(),
        setEnabled: (manager, enabled) => manager.setPendingTeam(enabled),
    },
};
function flagCommand(deps, mode) {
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
            '设置只影响新会话，不改当前会话；默认关，不能改默认',
        ].join('\n'),
        handler: async (cmdCtx) => {
            if (!mode.available(manager))
                return unavailableCommandReply(cmdCtx, mode.name);
            let parsed;
            try {
                parsed = parseArgs(cmdCtx.raw ?? '', { command: mode.name });
            }
            catch (err) {
                if (err instanceof ArgError)
                    return err.message;
                throw err;
            }
            if (parsed.words.length === 0) {
                const view = mode.view(manager);
                const lines = [
                    `### ${mode.icon} ${mode.title}`,
                    '',
                    `**当前**: ${view.current ? '开' : '关'}`,
                    '**默认**: 关',
                ];
                if (view.hasSession)
                    lines.push('', '> 💡 仅对新会话生效');
                lines.push('', commandLinkRaw(`/${mode.name} on`, `/${mode.name} 开${view.current ? ' ✅' : ''}`), commandLinkRaw(`/${mode.name} off`, `/${mode.name} 关${view.current ? '' : ' ✅'}`));
                return lines.join('\n');
            }
            if (parsed.words.length > 1 || (parsed.words[0] !== 'on' && parsed.words[0] !== 'off')) {
                return `⚠️ 用法: /${mode.name} on|off`;
            }
            const next = parsed.words[0] === 'on';
            mode.setEnabled(manager, next);
            const head = `✅ 已${next ? '开启' : '关闭'}${mode.title}`;
            // 有会话时改的是之后新建的会话，需说明作用范围
            if (manager.currentSessionId() === undefined)
                return head;
            return `${head}\n\n> 💡 仅对新会话生效`;
        },
    };
}
export function worktreeCommand(deps) {
    return flagCommand(deps, MODES.worktree);
}
export function teamCommand(deps) {
    return flagCommand(deps, MODES.team);
}
//# sourceMappingURL=session-mode.js.map