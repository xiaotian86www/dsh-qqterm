import { ArgError, parseArgs } from "./args.js";
import { ownerOnlyAuth } from "./auth.js";
import { getScopePeer, sendMarkdownChunked } from "../shared/index.js";
import { commandLinkRaw } from "../shared/inline.js";
import { effortLabel } from "../model/effort-label.js";
const MODEL_SPEC = {
    command: 'model',
    options: [{ name: 'default', kind: 'flag' }],
};
export function modelCommand({ manager, config, logger }) {
    return {
        name: 'model',
        // 管理类指令：私聊可用，但仅限绑定用户（与 /preset 同构）
        scope: 'all',
        authorized: ownerOnlyAuth(config, logger),
        description: '查看或切换模型',
        usage: [
            '### 📖 /model 用法',
            '',
            '`/model` 查看当前与默认模型',
            '`/model <provider/model>` 只改当前模型',
            '`/model <provider/model> --default` 同时改默认模型',
        ].join('\n'),
        handler: async (cmdCtx) => {
            const { scope, peerId } = getScopePeer(cmdCtx);
            let parsed;
            try {
                parsed = parseArgs(cmdCtx.command?.raw ?? '', MODEL_SPEC);
            }
            catch (err) {
                if (err instanceof ArgError)
                    return err.message;
                throw err;
            }
            const models = await manager.listAvailableModels();
            const view = manager.getModelSettings(scope, peerId);
            // 无参数：当前 + 默认两行，再接可点击的模型列表
            if (parsed.words.length === 0) {
                const lines = [
                    '### 🤖 模型配置',
                    '',
                    `**当前模型**: ${modelDisplay(view.current, models)}`,
                    `**默认模型**: ${modelDisplay(view.default, models)}`,
                ];
                // 思考强度是模型配置的一部分：有档位才显示，免得给不支持思考的模型挂一行噪声
                const effort = await manager.getEffortSettings(scope, peerId);
                if (effort.current) {
                    lines.push(`**思考强度**: ${effortLabel(effort.current)}`);
                }
                if (models.length > 0) {
                    lines.push('', '**可用模型**');
                    // 参考 /sessions：按 provider 分组，组标题承担 provider，行内只留短名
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
                            // 列表链接只改当前值；要改默认值得再加 --default
                            const isCurrent = view.current.provider === m.provider && view.current.model === m.id;
                            const suffix = isCurrent ? ' ✅' : '';
                            lines.push(commandLinkRaw(`/model ${m.provider}/${m.id}`, `/model ${shortModelName(m.id, m.name)}${suffix}`));
                        }
                    }
                }
                lines.push('', '手动指定: `/model provider/model`');
                await sendMarkdownChunked(cmdCtx, lines.join('\n'), config.textChunkLimit);
                return { kind: 'noop' };
            }
            if (parsed.words.length > 1) {
                return '⚠️ 用法: /model provider/model [--default]';
            }
            const arg = parsed.words[0];
            let provider;
            let model;
            if (arg.includes('/')) {
                const parts = arg.split('/');
                provider = parts[0] ?? '';
                model = parts.slice(1).join('/');
            }
            else {
                // 仅指定 model 名，provider 从当前路由继承
                provider = view.current.provider;
                model = arg;
            }
            if (!provider || !model)
                return '⚠️ 用法: /model provider/model [--default]';
            const writeDefault = parsed.options.default === true;
            const outcome = await manager.setModelOverride(scope, peerId, { provider, model }, { writeDefault });
            if (outcome.reason === 'unknown-model') {
                return `⚠️ 未知模型: \`${provider}/${model}\``;
            }
            if (outcome.reason === 'failed') {
                return `❌ 模型切换失败: ${outcome.message ?? '未知错误'}`;
            }
            const target = `${provider}/${model}`;
            const sameRoute = (route) => route.provider === provider && route.model === model;
            const currentChanged = !sameRoute(view.current);
            const defaultChanged = outcome.defaultChanged === true;
            const lines = [];
            if (currentChanged) {
                lines.push(`✅ ${view.hasSession ? '模型已切换' : '模型已设置'}: ${target}`);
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
            // 只改了当前值时，给一条能直接补写默认值的链接
            if (!writeDefault && !sameRoute(view.default)) {
                lines.push('', commandLinkRaw(`/model ${target} --default`, '设为默认'));
            }
            return lines.join('\n');
        },
    };
}
/** 列表内展示名：provider 已由分组标题给出，这里只留别名或 id */
function shortModelName(id, name) {
    const alias = name?.trim();
    return alias && alias !== id ? alias : id;
}
/** 当前/默认模型的展示：列表里有别名就用别名，匹配不到时退回完整路由 */
function modelDisplay(route, models) {
    const matched = models.find((m) => m.provider === route.provider && m.id === route.model);
    return matched
        ? `${shortModelName(route.model, matched.name)} · ${route.provider}`
        : `${route.provider}/${route.model}`;
}
//# sourceMappingURL=model.js.map