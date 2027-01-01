import { ArgError, parseArgs } from "./args.js";
import { commandLinkRaw } from "../format/inline.js";
import { effortLabel } from "../format/effort-label.js";
import { defaultActionLink } from "./receipt.js";
import { openSettingsTarget, splitSettingsInput } from "./settings-session.js";
const UNSUPPORTED_REASON = '⚠️ 当前模型不支持思考强度';
/** 恢复模型默认的参数：不是 adapter 档位，等价于「不指定 effort」 */
const MODEL_DEFAULT = 'default';
const REASONING_SPEC = {
    command: 'reasoning',
    options: [{ name: 'default', kind: 'flag' }],
};
export function reasoningCommand({ manager }) {
    return {
        name: ['reasoning', 'think'],
        group: '模型与权限',
        description: '查看或切换思考强度',
        usage: [
            '### 📖 /reasoning 用法',
            '',
            '`/reasoning` 查看当前与默认思考强度',
            '`/reasoning <档位>` 只改当前思考强度',
            '`/reasoning default` 当前恢复模型默认档位',
            '`/reasoning <档位|default> --default` 同时改默认思考强度',
            '`/reasoning s:<会话>` 查看指定会话的思考强度',
            '`/reasoning s:<会话> <档位|default> [--default]` 改指定会话的思考强度，带 `--default` 时同时改默认',
        ].join('\n'),
        handler: async (cmdCtx) => {
            const input = splitSettingsInput(cmdCtx.raw ?? '');
            let parsed;
            try {
                parsed = parseArgs(input.rest, REASONING_SPEC);
            }
            catch (err) {
                if (err instanceof ArgError)
                    return err.message;
                throw err;
            }
            if (parsed.words.length === 0) {
                const opened = await openSettingsTarget(manager, input.target, '读取思考强度');
                if (!opened.ok)
                    return opened.text;
                const view = await manager.getEffortSettings(opened.sessionId);
                if (!view.options || view.options.length === 0) {
                    return UNSUPPORTED_REASON;
                }
                const currentLabel = view.current ? optionLabel(view.current) : '—';
                const lines = [
                    '### 🧠 思考强度',
                    '',
                    `**当前**: ${currentLabel}`,
                    `**默认**: ${view.default ? optionLabel(view.default) : '—'}`,
                    '',
                    commandLinkRaw(`/reasoning ${input.prefix}${MODEL_DEFAULT}`, `/reasoning 默认（跟随模型）${view.currentDefaulted ? ' ✅' : ''}`),
                ];
                for (const option of view.options) {
                    // 跟随模型时选中的仍是「默认」，不再给具体档位打 ✅
                    const isCurrent = !view.currentDefaulted && view.current?.id === option.id;
                    lines.push(commandLinkRaw(`/reasoning ${input.prefix}${option.id}`, `/reasoning ${optionLabel(option)}${isCurrent ? ' ✅' : ''}`));
                }
                return lines.join('\n');
            }
            if (parsed.words.length > 1) {
                return '⚠️ 用法: /reasoning [s:<会话>] <档位|default> [--default]';
            }
            const arg = parsed.words[0].toLowerCase();
            const isDefault = arg === MODEL_DEFAULT;
            const writeDefault = parsed.options.default === true;
            const opened = await openSettingsTarget(manager, input.target, '修改思考强度');
            if (!opened.ok)
                return opened.text;
            const writeOptions = {
                writeDefault,
                ...(opened.sessionId === undefined ? {} : { sessionId: opened.sessionId }),
            };
            const outcome = await manager.selectEffort(isDefault ? undefined : arg, writeOptions);
            if (!outcome.ok) {
                if (outcome.reason === 'unsupported')
                    return UNSUPPORTED_REASON;
                if (outcome.reason === 'unknown-effort')
                    return `⚠️ 不支持的档位: \`${arg}\``;
                if (outcome.reason === 'default-unsupported') {
                    const target = outcome.options?.find((option) => option.id === arg);
                    return `❌ 默认模型不支持思考强度: ${target ? optionLabel(target) : '模型默认'}`;
                }
                return `❌ 思考强度切换失败${outcome.message ? `: ${outcome.message}` : ''}`;
            }
            const view = outcome.view ?? await manager.getEffortSettings(opened.sessionId);
            const options = outcome.options ?? view.options;
            const label = options?.find((option) => option.id === outcome.effort);
            const display = isDefault ? '模型默认' : (label ? optionLabel(label) : outcome.effort ?? arg);
            const currentChanged = outcome.unchanged !== true;
            const defaultChanged = outcome.defaultChanged === true;
            const lines = [];
            if (currentChanged) {
                lines.push(`✅ 思考强度已设置: ${display}`);
            }
            if (defaultChanged) {
                lines.push(`✅ 默认思考强度已切换: ${display}`);
            }
            if (lines.length === 0) {
                lines.push(`✅ 已是当前思考强度: ${display}`);
            }
            if (outcome.defaultError !== undefined) {
                lines.push(`⚠️ 默认思考强度没写成: ${outcome.defaultError}`);
            }
            if (!writeDefault) {
                const defaultDiffers = isDefault ? !view.defaultDefaulted : view.default?.id !== arg;
                if (defaultDiffers) {
                    lines.push('', defaultActionLink(`/reasoning ${input.prefix}${arg} --default`));
                }
            }
            return lines.join('\n');
        },
    };
}
function optionLabel(option) {
    const label = effortLabel(option);
    return label === option.id ? option.id : `${label} (${option.id})`;
}
//# sourceMappingURL=reasoning.js.map