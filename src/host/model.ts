/**
 * 宿主模型能力 — ModelPort 的实现，由宿主适配器作为同一对象的角色给出。
 *
 * 默认模型只有一处判定：宿主服务在就现读，缺失或读不出有效选择才回落插件默认；
 * 写默认值仍只找宿主服务，拿不到就如实报错。模型选择本身由宿主记录在会话里
 * （`model/selection`），插件不另存一份。
 */
import type { Context } from '@deepseek-ai/cordis';
import type {
  EffortOption,
  ModelEntry,
  ModelPort,
  ModelRoute,
  ModelSelection,
  ReasoningInfo,
} from '../features/model-port.ts';
import type { AdapterLogger } from '../features/host-port.ts';
import { errorMessage } from '../errors.ts';
import { optionalService } from './optional-service.ts';

const FALLBACK_DEFAULT_MODEL = { provider: 'deepseek-official', model: 'deepseek-v4-flash' } as const;

/** ctx.agentDefaultModel 的最小契约 */
interface AgentDefaultModelLike {
  currentSelection(): ModelSelection;
  saveSelection(selection: ModelSelection): Promise<void>;
}

/** ctx.llm 的最小契约（listProviders 同步，listModels / resolveModelInfo 异步） */
interface LlmServiceLike {
  listProviders(): readonly { id: string; name: string }[];
  listModels(providerId: string): Promise<readonly { id: string; name?: string }[]>;
  resolveModelInfo?(providerId: string, model: string, signal?: AbortSignal): Promise<{
    reasoning?: { efforts?: readonly EffortOption[]; defaultEffort?: string };
  }>;
}

export function createHostModelPort(ctx: Context, logger?: AdapterLogger): ModelPort {
  const llm = (): LlmServiceLike => {
    const service = optionalService<LlmServiceLike>(ctx, 'llm');
    if (service === undefined) throw new Error('llm service unavailable');
    return service;
  };
  const defaultSelection = (): ModelSelection => {
    const service = optionalService<AgentDefaultModelLike>(ctx, 'agentDefaultModel');
    if (service !== undefined) {
      try {
        const selection = service.currentSelection();
        if (selection?.provider && selection?.model) return selection;
      } catch (err) {
        logger?.warn?.(`host adapter: agentDefaultModel.currentSelection 失败，回落默认模型: ${errorMessage(err)}`);
      }
    }
    return {
      provider: FALLBACK_DEFAULT_MODEL.provider,
      model: FALLBACK_DEFAULT_MODEL.model,
    };
  };

  return {
    resolveDefault(): ModelRoute {
      const selection = defaultSelection();
      return { provider: selection.provider, model: selection.model };
    },
    defaultSelection,
    async saveDefaultSelection(selection: ModelSelection): Promise<void> {
      const service = optionalService<AgentDefaultModelLike>(ctx, 'agentDefaultModel');
      if (service === undefined) throw new Error('agentDefaultModel service unavailable');
      await service.saveSelection(selection);
    },
    /**
     * 模型支持的思考强度档位
     *
     * 宿主没挂 llm 服务、provider 不提供元数据、或模型本身不支持思考时返回
     * undefined——调用方据此显示「不支持」，而不是猜一组档位。
     */
    async reasoningInfo(route: ModelRoute): Promise<ReasoningInfo | undefined> {
      const service = llm();
      if (!service.resolveModelInfo) return undefined;
      try {
        const info = await service.resolveModelInfo(route.provider, route.model);
        const raw = info?.reasoning?.efforts;
        const efforts: EffortOption[] = [];
        if (Array.isArray(raw)) {
          for (const entry of raw) {
            if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
            efforts.push({
              id: entry.id,
              name: typeof entry.name === 'string' && entry.name ? entry.name : entry.id,
              ...(typeof entry.description === 'string' && entry.description
                ? { description: entry.description }
                : {}),
            });
          }
        }
        if (efforts.length === 0) return undefined;
        const defaultEffort = info?.reasoning?.defaultEffort;
        return {
          efforts,
          ...(typeof defaultEffort === 'string' && defaultEffort ? { defaultEffort } : {}),
        };
      } catch (err) {
        logger?.debug?.(`model: ${route.provider}/${route.model} 思考强度元数据获取失败: ${errorMessage(err)}`);
        return undefined;
      }
    },
    /**
     * 列出所有可用模型
     *
     * 走 ctx.llm 服务动态发现；单个 provider 失败只跳过该 provider。
     */
    async listModels(): Promise<ModelEntry[]> {
      const service = llm();
      const entries: ModelEntry[] = [];
      for (const provider of service.listProviders()) {
        const providerId = provider.id;
        try {
          const models = await service.listModels(providerId);
          for (const model of models) {
            entries.push({ provider: providerId, id: model.id, name: model.name });
          }
        } catch (err) {
          logger?.debug?.(`model: provider ${providerId} 模型列表获取失败: ${errorMessage(err)}`);
        }
      }
      return entries;
    },
    /**
     * 目标模型是否在宿主的模型目录里
     *
     * 与宿主切换模型前的校验同源（先看 provider 是否注册，再在它的 listModels
     * 里找 model）。目录读不出来时抛错，由调用方报「切换失败」。
     */
    async hasModel(provider: string, model: string): Promise<boolean> {
      const service = llm();
      const known = service.listProviders().some((entry) => entry.id === provider);
      if (!known) return false;
      const models = await service.listModels(provider);
      return models.some((entry) => entry.id === model);
    },
    listProviders(): string[] {
      return llm().listProviders().map((provider) => provider.id);
    },
  };
}
