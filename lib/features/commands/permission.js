import { ArgError, parseArgs } from "./args.js";
import { commandLinkRaw } from "../format/inline.js";
import { defaultActionLink } from "./receipt.js";
import { openSettingsTarget, splitSettingsInput } from "./settings-session.js";
// 宿主只给 id，中文名由这里维护
const PRESET_LABELS = {
    'read-only': '仅可查看',
    'workspace-write': '工作区内修改',
    'danger-full-access': '完全权限',
    auto: '自动审查',
};
/** 不启用沙箱的两种模式必须明说 */
const PRESET_WARNINGS = {
    auto: '⚠️ 不启用沙箱，每次工具调用先由模型预审（额外消耗 token）',
    'danger-full-access': '⚠️ 不启用沙箱，也不再逐次审批',
};
const PERMISSION_SPEC = {
    command: 'permission',
    options: [{ name: 'default', kind: 'flag' }],
};
export function presetLabel(id, entry) {
    const label = PRESET_LABELS[id] ?? entry?.name ?? id;
    return label === id ? id : `${label} (${id})`;
}
export function permissionCommand({ manager }) {
    return {
        name: 'permission',
        group: '模型与权限',
        description: '查看或切换权限预设',
        usage: [
            '### 📖 /permission 用法',
            '',
            '`/permission` 查看当前与默认权限预设',
            '`/permission <预设>` 只改当前权限预设',
            '`/permission <预设> --default` 同时改默认权限预设',
            '`/permission s:<会话>` 查看指定会话的权限预设',
            '`/permission s:<会话> <预设> [--default]` 改指定会话的权限预设，带 `--default` 时同时改默认',
            '`auto` 只改当前，不能设为默认',
        ].join('\n'),
        handler: async (cmdCtx) => {
            const input = splitSettingsInput(cmdCtx.raw ?? '');
            let parsed;
            try {
                parsed = parseArgs(input.rest, PERMISSION_SPEC);
            }
            catch (err) {
                if (err instanceof ArgError)
                    return err.message;
                throw err;
            }
            const entries = manager.listPermissionPresets();
            if (entries.length === 0) {
                return '⚠️ 当前部署没有权限预设';
            }
            const labelOf = (id) => id ? presetLabel(id, entries.find((entry) => entry.id === id)) : '—';
            if (parsed.words.length === 0) {
                const opened = await openSettingsTarget(manager, input.target, '读取权限预设');
                if (!opened.ok)
                    return opened.text;
                const view = manager.getPermissionSettings(opened.sessionId);
                const lines = [
                    '### 🛡️ 权限预设',
                    '',
                    `**当前**: ${labelOf(view.current)}`,
                    `**默认**: ${labelOf(view.default)}`,
                    '',
                ];
                for (const entry of entries) {
                    const label = presetLabel(entry.id, entry);
                    const suffix = entry.id === view.current ? ' ✅' : entry.id === 'auto' ? ' · EXP' : '';
                    lines.push(commandLinkRaw(`/permission ${input.prefix}${entry.id}`, `/permission ${label}${suffix}`));
                }
                return lines.join('\n');
            }
            if (parsed.words.length > 1) {
                return '⚠️ 用法: /permission [s:<会话>] <预设> [--default]';
            }
            const target = parsed.words[0];
            const writeDefault = parsed.options.default === true;
            const opened = await openSettingsTarget(manager, input.target, '修改权限预设');
            if (!opened.ok)
                return opened.text;
            const options = {
                writeDefault,
                ...(opened.sessionId === undefined ? {} : { sessionId: opened.sessionId }),
            };
            const outcome = await manager.setPermissionPreset(target, options);
            if (!outcome.ok) {
                switch (outcome.reason) {
                    case 'unknown-preset':
                        return `⚠️ 未知权限预设: ${target}`;
                    case 'not-defaultable':
                        return `❌ ${labelOf(target)} 不能设为默认权限预设`;
                    default:
                        return `❌ 权限切换失败: ${outcome.message ?? '未知错误'}`;
                }
            }
            const view = outcome.view ?? manager.getPermissionSettings(opened.sessionId);
            const label = labelOf(target);
            const currentChanged = outcome.unchanged !== true;
            const defaultChanged = outcome.defaultChanged === true;
            const lines = [];
            if (currentChanged) {
                lines.push(`✅ 权限已设置: ${label}`);
                // 风险提示只跟当前生效的权限走，不随默认值展示
                const warning = PRESET_WARNINGS[target];
                if (warning)
                    lines.push(warning);
            }
            if (defaultChanged) {
                lines.push(`✅ 默认权限已切换: ${label}`);
            }
            if (lines.length === 0) {
                lines.push(`✅ 已是当前权限预设: ${label}`);
            }
            // auto 只作用于一个会话：回执要说清楚范围，别让人当成新的默认值
            if (view.hasSession && outcome.sessionOnly) {
                lines.push('> 💡 仅对当前会话有效，不改默认权限预设');
            }
            if (outcome.defaultError !== undefined) {
                lines.push(`⚠️ 默认权限没写成: ${outcome.defaultError}`);
            }
            if (!writeDefault && target !== 'auto' && target !== view.default) {
                lines.push('', defaultActionLink(`/permission ${input.prefix}${target} --default`));
            }
            return lines.join('\n');
        },
    };
}
//# sourceMappingURL=permission.js.map