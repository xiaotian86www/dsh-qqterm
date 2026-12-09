import { ArgError, parseArgs } from "./args.js";
import { ownerOnlyAuth } from "./auth.js";
import { getScopePeer, sendMarkdownChunked } from "../shared/index.js";
import { commandLinkRaw } from "../shared/inline.js";
import { effortLabel } from "../model/effort-label.js";
/** 不支持思考强度时的原因（只报原因，不给下一步） */
const UNSUPPORTED_REASON = '⚠️ 当前模型不支持思考强度';
/** 恢复模型默认的参数：不是 adapter 档位，等价于「不指定 effort」 */
const MODEL_DEFAULT = 'default';
const REASONING_SPEC = {
    command: 'reasoning',
    options: [{ name: 'default', kind: 'flag' }],
};
export function reasoningCommand({ manager, config, logger }) {
    return {
        name: ['reasoning', 'think'],
        scope: 'all',
        // 管理类指令：与 /model 同一权限面
        authorized: ownerOnlyAuth(config, logger),
        description: '查看或切换思考强度',
        usage: [
            '### 📖 /reasoning 用法',
            '',
            '`/reasoning` 查看当前与默认思考强度',
            '`/reasoning <档位>` 只改当前思考强度',
            '`/reasoning default` 当前恢复模型默认档位',
            '`/reasoning <档位|default> --default` 同时改默认思考强度',
        ].join('\n'),
        handler: async (cmdCtx) => {
            const { scope, peerId } = getScopePeer(cmdCtx);
            let parsed;
            try {
                parsed = parseArgs(cmdCtx.command?.raw ?? '', REASONING_SPEC);
            }
            catch (err) {
                if (err instanceof ArgError)
                    return err.message;
                throw err;
            }
            const view = await manager.getEffortSettings(scope, peerId);
            // 无参数：当前/默认两行 + 可点击的档位
            if (parsed.words.length === 0) {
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
                    // 「默认」不是 adapter 档位，而是「不指定 effort、交给模型默认」——与 Web 的 Default 同义
                    commandLinkRaw(`/reasoning ${MODEL_DEFAULT}`, `/reasoning 默认（跟随模型）${view.currentDefaulted ? ' ✅' : ''}`),
                ];
                for (const option of view.options) {
                    // 跟随模型时选中的仍是「默认」，不再给具体档位打 ✅
                    const isCurrent = !view.currentDefaulted && view.current?.id === option.id;
                    lines.push(commandLinkRaw(`/reasoning ${option.id}`, `/reasoning ${optionLabel(option)}${isCurrent ? ' ✅' : ''}`));
                }
                await sendMarkdownChunked(cmdCtx, lines.join('\n'), config.textChunkLimit);
                return { kind: 'noop' };
            }
            if (parsed.words.length > 1) {
                return '⚠️ 用法: /reasoning <档位|default> [--default]';
            }
            const arg = parsed.words[0].toLowerCase();
            const isDefault = arg === MODEL_DEFAULT;
            const target = isDefault ? undefined : view.options?.find((option) => option.id === arg);
            if (!isDefault && !target) {
                return `⚠️ 不支持的档位: \`${arg}\``;
            }
            const writeDefault = parsed.options.default === true;
            const outcome = await manager.selectEffort(scope, peerId, isDefault ? undefined : arg, { writeDefault });
            if (!outcome.ok) {
                if (outcome.reason === 'unsupported')
                    return UNSUPPORTED_REASON;
                if (outcome.reason === 'unknown-effort')
                    return `⚠️ 不支持的档位: \`${arg}\``;
                if (outcome.reason === 'default-unsupported') {
                    return `❌ 默认模型不支持思考强度: ${target ? optionLabel(target) : '模型默认'}`;
                }
                return `❌ 思考强度切换失败${outcome.message ? `: ${outcome.message}` : ''}`;
            }
            const label = view.options?.find((option) => option.id === outcome.effort);
            const display = isDefault ? '模型默认' : (label ? optionLabel(label) : outcome.effort ?? arg);
            const currentChanged = isDefault ? !view.currentDefaulted : view.current?.id !== arg;
            const defaultChanged = outcome.defaultChanged === true;
            const lines = [];
            if (currentChanged) {
                lines.push(`✅ ${view.hasSession ? '思考强度已切换' : '思考强度已设置'}: ${display}`);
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
            // 只改了当前值时，给一条能直接补写默认值的链接
            if (!writeDefault) {
                const defaultDiffers = isDefault ? !view.defaultDefaulted : view.default?.id !== arg;
                if (defaultDiffers) {
                    lines.push('', commandLinkRaw(`/reasoning ${arg} --default`, '设为默认'));
                }
            }
            return lines.join('\n');
        },
    };
}
/** 档位在按钮/文案里的展示名：`高 (high)`，未知 id 直接用 id */
function optionLabel(option) {
    const label = effortLabel(option);
    return label === option.id ? option.id : `${label} (${option.id})`;
}
//# sourceMappingURL=reasoning.js.map