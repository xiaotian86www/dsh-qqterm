import { ArgError, parseArgs } from "./args.js";
import { commandLinkRaw } from "../format/inline.js";
import { defaultActionLink } from "./receipt.js";
/** 宿主权限预设的中文名（宿主只给 id，Web 端的文案在客户端 locale 里） */
const PRESET_LABELS = {
    'read-only': '仅可查看',
    'workspace-write': '工作区内修改',
    'danger-full-access': '完全权限',
    auto: '自动审查',
};
/** 预设的风险提示：不启用沙箱的两种模式必须明说 */
const PRESET_WARNINGS = {
    auto: '⚠️ 不启用沙箱，每次工具调用先由模型预审（额外消耗 token）',
    'danger-full-access': '⚠️ 不启用沙箱，也不再逐次审批',
};
const PERMISSION_SPEC = {
    command: 'permission',
    options: [{ name: 'default', kind: 'flag' }],
};
/** 展示用标签：中文名 (id)；未知预设按 id 展示（/status 的权限行同用） */
export function presetLabel(id, entry) {
    const label = PRESET_LABELS[id] ?? entry?.name ?? id;
    return label === id ? id : `${label} (${id})`;
}
export function permissionCommand({ manager }) {
    return {
        name: 'permission',
        group: '模型与权限',
        // 管理类指令：只允许唯一绑定用户
        description: '查看或切换权限预设',
        menu: {
            label: '权限预设',
            order: 4,
            items: [
                { label: '查看权限' },
                { label: '仅可查看', args: 'read-only' },
                { label: '工作区内修改', args: 'workspace-write' },
                { label: '完全权限', args: 'danger-full-access' },
                { label: '自动审查', args: 'auto' },
            ],
        },
        usage: [
            '### 📖 /permission 用法',
            '',
            '`/permission` 查看当前与默认权限预设',
            '`/permission <预设>` 只改当前权限预设',
            '`/permission <预设> --default` 同时改默认权限预设',
            '`auto` 只改当前，不能设为默认',
        ].join('\n'),
        handler: async (cmdCtx) => {
            let parsed;
            try {
                parsed = parseArgs(cmdCtx.raw ?? '', PERMISSION_SPEC);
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
            // 无参数：当前 + 默认两行，再接可点击切换的预设
            if (parsed.words.length === 0) {
                const view = manager.getPermissionSettings();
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
                    lines.push(commandLinkRaw(`/permission ${entry.id}`, `/permission ${label}${suffix}`));
                }
                return lines.join('\n');
            }
            if (parsed.words.length > 1) {
                return '⚠️ 用法: /permission <预设> [--default]';
            }
            const target = parsed.words[0];
            const writeDefault = parsed.options.default === true;
            const outcome = await manager.setPermissionPreset(target, { writeDefault });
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
            // 切换后视图随结果带回：不再在命令里先读一遍当前/默认
            const view = outcome.view ?? manager.getPermissionSettings();
            const label = labelOf(target);
            const currentChanged = outcome.unchanged !== true;
            const defaultChanged = outcome.defaultChanged === true;
            const lines = [];
            if (currentChanged) {
                lines.push(`✅ ${view.hasSession ? '权限已切换' : '权限已设置'}: ${label}`);
                // 风险提示只说明即将生效的权限，不跟默认值一起展示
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
            // auto 只作用于一个会话：回执要说清楚它管到哪儿，别让人当成新的默认值
            if (view.hasSession && outcome.sessionOnly) {
                lines.push('> 💡 仅对当前会话有效，不改默认权限预设');
            }
            if (outcome.defaultError !== undefined) {
                lines.push(`⚠️ 默认权限没写成: ${outcome.defaultError}`);
            }
            // 只改了当前值、且这个预设可以设为默认时，给一条补写默认值的链接
            if (!writeDefault && target !== 'auto' && target !== view.default) {
                lines.push('', defaultActionLink(`/permission ${target} --default`));
            }
            return lines.join('\n');
        },
    };
}
//# sourceMappingURL=permission.js.map