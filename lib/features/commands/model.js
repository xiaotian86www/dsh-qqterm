import { ArgError, parseArgs } from "./args.js";
import { commandLinkRaw } from "../format/inline.js";
import { effortLabel } from "../format/effort-label.js";
import { defaultActionLink } from "./receipt.js";
import { openSettingsTarget, splitSettingsInput } from "./settings-session.js";
const MODEL_SPEC = {
    command: 'model',
    options: [{ name: 'default', kind: 'flag' }],
};
export function modelCommand({ manager }) {
    return {
        name: 'model',
        group: '模型与权限',
        description: '查看或切换模型',
        usage: [
            '### 📖 /model 用法',
            '',
            '`/model` 查看当前与默认模型',
            '`/model <provider/model>` 只改当前模型',
            '`/model <provider/model> --default` 同时改默认模型',
            '`/model s:<会话>` 查看指定会话的模型',
            '`/model s:<会话> <provider/model> [--default]` 改指定会话的模型，带 `--default` 时同时改默认',
        ].join('\n'),
        handler: async (cmdCtx) => {
            const input = splitSettingsInput(cmdCtx.raw ?? '');
            let parsed;
            try {
                parsed = parseArgs(input.rest, MODEL_SPEC);
            }
            catch (err) {
                if (err instanceof ArgError)
                    return err.message;
                throw err;
            }
            if (parsed.words.length === 0) {
                const opened = await openSettingsTarget(manager, input.target, '读取模型配置');
                if (!opened.ok)
                    return opened.text;
                const models = await manager.listAvailableModels();
                const view = manager.getModelSettings(opened.sessionId);
                const lines = [
                    '### 🤖 模型配置',
                    '',
                    `**当前模型**: ${modelDisplay(view.current, models)}`,
                    `**默认模型**: ${modelDisplay(view.default, models)}`,
                ];
                // 思考强度是模型配置的一部分：有档位才显示，免得给不支持思考的模型挂一行噪声
                const effort = await manager.getEffortSettings(opened.sessionId);
                if (effort.current) {
                    lines.push(`**思考强度**: ${effortLabel(effort.current)}`);
                }
                if (models.length > 0) {
                    lines.push('', '**可用模型**');
                    const grouped = new Map();
                    for (const m of models) {
                        const bucket = grouped.get(m.provider);
                        if (bucket)
                            bucket.push(m);
                        else
                            grouped.set(m.provider, [m]);
                    }
                    for (const [provider, entries] of grouped) {
                        lines.push('', `**${provider}**`);
                        for (const m of entries) {
                            const isCurrent = view.current.provider === m.provider && view.current.model === m.id;
                            const suffix = isCurrent ? ' ✅' : '';
                            lines.push(commandLinkRaw(`/model ${input.prefix}${m.provider}/${m.id}`, `/model ${shortModelName(m.id, m.name)}${suffix}`));
                        }
                    }
                }
                lines.push('', `手动指定: \`/model ${input.prefix}provider/model\``);
                return lines.join('\n');
            }
            if (parsed.words.length > 1) {
                return '⚠️ 用法: /model [s:<会话>] provider/model [--default]';
            }
            const arg = parsed.words[0];
            let provider = '';
            let model;
            if (arg.includes('/')) {
                const parts = arg.split('/');
                provider = parts[0] ?? '';
                model = parts.slice(1).join('/');
                if (!provider || !model)
                    return '⚠️ 用法: /model [s:<会话>] provider/model [--default]';
            }
            else {
                // 仅指定 model 名：空 provider 表示由 manager 继承当前路由
                model = arg;
            }
            if (!model)
                return '⚠️ 用法: /model [s:<会话>] provider/model [--default]';
            const writeDefault = parsed.options.default === true;
            const opened = await openSettingsTarget(manager, input.target, '修改模型');
            if (!opened.ok)
                return opened.text;
            const options = {
                writeDefault,
                ...(opened.sessionId === undefined ? {} : { sessionId: opened.sessionId }),
            };
            const outcome = await manager.setModelOverride({ provider, model }, options);
            if (outcome.reason === 'unknown-model') {
                return `⚠️ 未知模型: \`${outcome.provider}/${outcome.model}\``;
            }
            if (outcome.reason === 'failed') {
                return `❌ 模型切换失败: ${outcome.message ?? '未知错误'}`;
            }
            const view = outcome.view ?? manager.getModelSettings(opened.sessionId);
            const target = `${outcome.provider}/${outcome.model}`;
            const sameRoute = (route) => route.provider === outcome.provider && route.model === outcome.model;
            const currentChanged = outcome.unchanged !== true;
            const defaultChanged = outcome.defaultChanged === true;
            const lines = [];
            if (currentChanged) {
                lines.push(`✅ 模型已设置: ${target}`);
            }
            if (defaultChanged) {
                lines.push(`✅ 默认模型已切换: ${target}`);
            }
            if (lines.length === 0) {
                lines.push(`✅ 已是当前模型: ${target}`);
            }
            if (outcome.effortReset) {
                lines.push('⚠️ 原思考强度不被新模型支持，已重置');
            }
            if (outcome.defaultError !== undefined) {
                lines.push(`⚠️ 默认模型没写成: ${outcome.defaultError}`);
            }
            if (!writeDefault && !sameRoute(view.default)) {
                lines.push('', defaultActionLink(`/model ${input.prefix}${target} --default`));
            }
            return lines.join('\n');
        },
    };
}
function shortModelName(id, name) {
    const alias = name?.trim();
    return alias && alias !== id ? alias : id;
}
function modelDisplay(route, models) {
    const matched = models.find((m) => m.provider === route.provider && m.id === route.model);
    return matched
        ? `${shortModelName(route.model, matched.name)} · ${route.provider}`
        : `${route.provider}/${route.model}`;
}
//# sourceMappingURL=model.js.map