import { SettingsReader } from "./settings-reader.js";
import { errorMessage } from "../features/shared/utils.js";
export class ModelResolver {
    settings;
    host;
    logger;
    constructor(host, logger) {
        this.host = host;
        this.logger = logger;
        this.settings = new SettingsReader();
    }
    /**
     * 模型支持的思考强度档位
     *
     * 宿主没挂 llm 服务、provider 不提供元数据、或模型本身不支持思考时返回
     * undefined——调用方据此显示「不支持」，而不是猜一组档位。
     */
    async reasoningInfo(route) {
        try {
            const info = await this.host.modelReasoning(route.provider, route.model);
            const raw = info?.efforts;
            const efforts = [];
            if (Array.isArray(raw)) {
                for (const entry of raw) {
                    if (!entry || typeof entry.id !== 'string' || !entry.id)
                        continue;
                    efforts.push({
                        id: entry.id,
                        name: typeof entry.name === 'string' && entry.name ? entry.name : entry.id,
                        ...(typeof entry.description === 'string' && entry.description
                            ? { description: entry.description }
                            : {}),
                    });
                }
            }
            if (efforts.length === 0)
                return undefined;
            const defaultEffort = info?.defaultEffort;
            return {
                efforts,
                ...(typeof defaultEffort === 'string' && defaultEffort ? { defaultEffort } : {}),
            };
        }
        catch (err) {
            this.logger?.debug(`ModelResolver: ${route.provider}/${route.model} 思考强度元数据获取失败: ${errorMessage(err)}`);
            return undefined;
        }
    }
    /**
     * 解析默认模型路由（新建会话一律用它）
     *
     * 优先级：settings.yaml（只读） > 宿主部署默认模型选择（HostPort.defaultModelSelection）。
     * 最终兜底 deepseek-official/deepseek-v4-flash，确保 {{model}} 变量始终有值。
     */
    resolveDefault() {
        const fromSettings = this.settings.readDefaultRoute();
        if (fromSettings)
            return fromSettings;
        const selection = this.host.defaultModelSelection();
        if (selection?.provider && selection?.model) {
            return { provider: selection.provider, model: selection.model };
        }
        return { provider: 'deepseek-official', model: 'deepseek-v4-flash' };
    }
    /**
     * 列出所有可用模型
     *
     * 走 HostPort 的模型目录；单个 provider 失败只跳过该 provider。
     */
    async listModels() {
        const entries = [];
        for (const provider of this.host.listModelProviders()) {
            const providerId = provider.id;
            try {
                const models = await this.host.listProviderModels(providerId);
                for (const model of models) {
                    entries.push({
                        provider: providerId,
                        id: model.id,
                        ...(typeof model.name === 'string' && model.name ? { name: model.name } : {}),
                    });
                }
            }
            catch (err) {
                // 单个 provider 失败，跳过
                this.logger?.debug(`ModelResolver: provider ${providerId} 模型列表获取失败: ${errorMessage(err)}`);
            }
        }
        return entries;
    }
    /**
     * 目标模型是否在宿主的模型目录里
     *
     * 与宿主切换模型前的校验同源（先看 provider 是否注册，再在它的模型列表
     * 里找 model）。有会话和没会话都先过这一关，避免把拼错的模型写进会话或部署
     * 默认值。目录读不出来时抛错，由调用方报「切换失败」。
     */
    async hasModel(provider, model) {
        const providers = this.host.listModelProviders();
        const known = providers.some((entry) => entry.id === provider);
        if (!known)
            return false;
        const models = await this.host.listProviderModels(provider);
        return models.some((entry) => entry.id === model);
    }
    /**
     * 列出可用 provider 名称
     */
    listProviders() {
        return this.host.listModelProviders().map((provider) => provider.id);
    }
}
//# sourceMappingURL=model-resolver.js.map