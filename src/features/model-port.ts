/**
 * 模型端口 — 功能层对模型发现与思考强度的全部需求。
 *
 * 由模型层实现；功能层只认这里的类型与方法，不依赖具体解析实现。
 */
/** 思考强度档位（宿主 adapter 提供的元数据） */
export interface EffortOption {
  id: string;
  name: string;
  description?: string;
}

/** 模型路由 */
export interface ModelRoute {
  provider: string;
  model: string;
}

/** 模型信息条目 */
export interface ModelEntry {
  provider: string;
  id: string;
  name?: string;
}

/** 某模型的思考强度元数据（档位 + 模型默认值） */
export interface ReasoningInfo {
  efforts: EffortOption[];
  defaultEffort?: string;
}

export interface ModelPort {
  resolveDefault(): ModelRoute;
  listModels(): Promise<ModelEntry[]>;
  hasModel(provider: string, model: string): Promise<boolean>;
  listProviders(): string[];
  reasoningInfo(route: ModelRoute): Promise<ReasoningInfo | undefined>;
}
