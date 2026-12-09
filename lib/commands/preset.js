import { ArgError, parseArgs } from "./args.js";
import { ownerOnlyAuth } from "./auth.js";
import { getScopePeer, sendMarkdownChunked } from "../shared/index.js";
import { commandLinkRaw } from "../shared/inline.js";
import { unavailableCommandReply } from "./availability.js";
const PRESET_SPEC = {
    command: 'preset',
    options: [{ name: 'default', kind: 'flag' }],
};
export function presetCommand({ manager, config, logger }) {
    return {
        name: 'preset',
        // 管理类指令：私聊可用，但仅限绑定用户（复用审批的 owner 语义）
        scope: 'all',
        authorized: ownerOnlyAuth(config, logger),
        // agentPresets 可能晚于插件挂载；每次现查，不在构造期固化缺失
        available: () => manager.presetsAvailable(),
        description: '查看或切换 preset',
        usage: [
            '### 📖 /preset 用法',
            '',
            '`/preset` 查看当前与默认 preset',
            '`/preset <id>` 没有会话时设置当前 preset',
            '`/preset <id> --default` 设置默认 preset（没有会话时同时设置当前 preset）',
        ].join('\n'),
        handler: async (cmdCtx) => {
            // SDK 的命令表是注册期快照：能力翻转到不可用时由 handler 自己按未知指令回绝
            if (!manager.presetsAvailable())
                return unavailableCommandReply(cmdCtx, 'preset');
            const { scope, peerId } = getScopePeer(cmdCtx);
            let parsed;
            try {
                parsed = parseArgs(cmdCtx.command?.raw ?? '', PRESET_SPEC);
            }
            catch (err) {
                if (err instanceof ArgError)
                    return err.message;
                throw err;
            }
            // 无参数：当前 + 默认两行，再接可点击的 preset
            if (parsed.words.length === 0) {
                const presets = await manager.listPresets();
                if (presets.length === 0) {
                    return '⚠️ 当前部署无可用的 agent preset';
                }
                const view = manager.getPresetSettings(scope, peerId);
                const lines = [
                    '### 🧩 Agent Preset',
                    '',
                    `**当前**: ${view.current ?? '—'}`,
                    `**默认**: ${view.default ?? '—'}`,
                    '',
                ];
                for (const p of presets) {
                    const display = p.name ? `${p.name} (${p.id})` : p.id;
                    // 有会话时当前值已固定，列表只能改默认值；没有会话时列表改的是待定当前值
                    const command = view.hasSession ? `/preset ${p.id} --default` : `/preset ${p.id}`;
                    const checked = view.hasSession ? p.id === view.default : p.id === view.current;
                    lines.push(commandLinkRaw(command, `/preset ${display}${checked ? ' ✅' : ''}`));
                }
                await sendMarkdownChunked(cmdCtx, lines.join('\n'), config.textChunkLimit);
                return { kind: 'noop' };
            }
            if (parsed.words.length > 1) {
                return '⚠️ 用法: /preset <id> [--default]';
            }
            const target = parsed.words[0];
            const writeDefault = parsed.options.default === true;
            const outcome = await manager.setPresetOverride(scope, peerId, target, { writeDefault });
            if (!outcome.ok) {
                switch (outcome.reason) {
                    case 'unknown-preset':
                        return `⚠️ 未知 preset: ${target}`;
                    case 'session-immutable':
                        return [
                            '❌ preset 不能修改当前会话，只支持默认值',
                            '',
                            commandLinkRaw(`/preset ${target} --default`, `/preset ${target} --default`),
                        ].join('\n');
                    case 'broken':
                        return `❌ preset ${target} 加载失败: ${outcome.message ?? '未知错误'}`;
                    case 'unavailable':
                        return '⚠️ 当前部署无可用的 agent preset';
                    default:
                        return `❌ preset 切换失败: ${outcome.message ?? '未知错误'}`;
                }
            }
            const resolved = outcome.presetId ?? target;
            const view = manager.getPresetSettings(scope, peerId);
            const defaultChanged = outcome.defaultChanged === true;
            const lines = [];
            if (!view.hasSession) {
                const currentChanged = view.current !== resolved;
                if (currentChanged) {
                    lines.push(`✅ preset 已设置: ${resolved}`);
                }
                if (defaultChanged) {
                    lines.push(`✅ 默认 preset 已切换: ${resolved}`);
                }
                if (lines.length === 0) {
                    lines.push(`✅ 已是当前 preset: ${resolved}`);
                }
                if (outcome.defaultError !== undefined) {
                    lines.push(`⚠️ 默认 preset 没写成: ${outcome.defaultError}`);
                }
                // 只改了当前值时，给一条能直接补写默认值的链接
                if (!writeDefault && resolved !== view.default) {
                    lines.push('', commandLinkRaw(`/preset ${resolved} --default`, '设为默认'));
                }
                return lines.join('\n');
            }
            // 有会话时只可能改默认值（当前值在会话创建时已落定）
            if (defaultChanged) {
                lines.push(`✅ 默认 preset 已切换: ${resolved}`);
                lines.push('> 💡 对新建会话生效');
            }
            else {
                lines.push(`✅ 已是默认 preset: ${resolved}`);
            }
            if (outcome.defaultError !== undefined) {
                lines.push(`⚠️ 默认 preset 没写成: ${outcome.defaultError}`);
            }
            return lines.join('\n');
        },
    };
}
//# sourceMappingURL=preset.js.map