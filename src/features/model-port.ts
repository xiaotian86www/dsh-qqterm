/**
 * 模型端口 — 功能层对模型发现、默认选择与思考强度的全部需求。
 *
 * 由宿主适配层实现（HostPort 继承本端口），功能层只认这里的类型与方法，
 * 不依赖具体解析实现或宿主模型服务。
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

/** 一次模型选择：路由与思考强度 */
export interface ModelSelection extends ModelRoute {
  reasoningEffort?: string;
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
  /** 部署默认选择（含思考强度）；宿主服务缺失或读不出有效选择时由适配层回落插件默认 */
  defaultSelection(): ModelSelection;
  /** 写部署默认选择（没有活跃会话时 /model、/reasoning 用它） */
  saveDefaultSelection(selection: ModelSelection): Promise<void>;
  listModels(): Promise<ModelEntry[]>;
  hasModel(provider: string, model: string): Promise<boolean>;
  listProviders(): string[];
  reasoningInfo(route: ModelRoute): Promise<ReasoningInfo | undefined>;
}
