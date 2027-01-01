import { ArgError, parseArgs } from "./args.js";
import { commandLinkRaw } from "../format/inline.js";
import { unavailableCommandReply } from "./availability.js";
import { defaultActionLink } from "./receipt.js";
import { openSettingsTarget, splitSettingsInput } from "./settings-session.js";
const PRESET_SPEC = {
    command: 'preset',
    options: [{ name: 'default', kind: 'flag' }],
};
export function presetCommand({ manager }) {
    return {
        name: 'preset',
        group: '模型与权限',
        available: () => manager.presetsAvailable(),
        description: '查看或切换 preset',
        usage: [
            '### 📖 /preset 用法',
            '',
            '`/preset` 查看当前与默认 preset',
            '`/preset <id>` 没有会话时设置当前 preset',
            '`/preset <id> --default` 设置默认 preset（没有会话时同时设置当前 preset）',
            '`/preset s:<会话>` 查看指定会话的 preset',
            '`/preset s:<会话> <id> --default` 设置默认 preset（指定会话的 preset 不可改）',
        ].join('\n'),
        handler: async (cmdCtx) => {
            if (!manager.presetsAvailable())
                return unavailableCommandReply(cmdCtx, 'preset');
            const input = splitSettingsInput(cmdCtx.raw ?? '');
            let parsed;
            try {
                parsed = parseArgs(input.rest, PRESET_SPEC);
            }
            catch (err) {
                if (err instanceof ArgError)
                    return err.message;
                throw err;
            }
            if (parsed.words.length === 0) {
                const presets = await manager.listPresets();
                if (presets.length === 0) {
                    return '⚠️ 当前部署无可用的 agent preset';
                }
                const opened = await openSettingsTarget(manager, input.target, '读取 preset');
                if (!opened.ok)
                    return opened.text;
                const view = manager.getPresetSettings(opened.sessionId);
                const lines = [
                    '### 🧩 Agent Preset',
                    '',
                    `**当前**: ${view.current ?? '—'}`,
                    `**默认**: ${view.default ?? '—'}`,
                    '',
                ];
                for (const p of presets) {
                    const display = p.name ? `${p.name} (${p.id})` : p.id;
                    // 列表链接固定不带 --default，✅ 固定标当前值，不随有无当前会话变化
                    const command = `/preset ${input.prefix}${p.id}`;
                    const checked = p.id === view.current;
                    lines.push(commandLinkRaw(command, `/preset ${display}${checked ? ' ✅' : ''}`));
                }
                return lines.join('\n');
            }
            if (parsed.words.length > 1) {
                return '⚠️ 用法: /preset [s:<会话>] <id> [--default]';
            }
            const target = parsed.words[0];
            const writeDefault = parsed.options.default === true;
            const opened = await openSettingsTarget(manager, input.target, '修改 preset');
            if (!opened.ok)
                return opened.text;
            const options = {
                writeDefault,
                ...(opened.sessionId === undefined ? {} : { sessionId: opened.sessionId }),
            };
            const outcome = await manager.setPresetOverride(target, options);
            if (!outcome.ok) {
                switch (outcome.reason) {
                    case 'unknown-preset':
                        return `⚠️ 未知 preset: ${target}`;
                    case 'session-immutable':
                        return [
                            '❌ preset 不能修改当前会话，只支持默认值',
                            '',
                            commandLinkRaw(`/preset ${input.prefix}${target} --default`, `/preset ${input.prefix}${target} --default`),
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
            const view = manager.getPresetSettings(opened.sessionId);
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
                if (!writeDefault && resolved !== view.default) {
                    lines.push('', defaultActionLink(`/preset ${input.prefix}${resolved} --default`));
                }
                return lines.join('\n');
            }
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