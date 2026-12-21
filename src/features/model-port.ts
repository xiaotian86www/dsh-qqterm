export interface EffortOption {
  id: string;
  name: string;
  description?: string;
}

export interface ModelRoute {
  provider: string;
  model: string;
}

export interface ModelSelection extends ModelRoute {
  reasoningEffort?: string;
}

export interface ModelEntry {
  provider: string;
  id: string;
  name?: string;
}

export interface ReasoningInfo {
  efforts: EffortOption[];
  defaultEffort?: string;
}

export interface ModelPort {
  resolveDefault(): ModelRoute;
  /** 部署默认选择（含思考强度）；宿主服务缺失或读不出有效选择时由适配层回落插件默认 */
  defaultSelection(): ModelSelection;
  /** 写部署默认选择（/model、/reasoning 带 --default 或无会话时的落点） */
  saveDefaultSelection(selection: ModelSelection): Promise<void>;
  listModels(): Promise<ModelEntry[]>;
  hasModel(provider: string, model: string): Promise<boolean>;
  listProviders(): string[];
  reasoningInfo(route: ModelRoute): Promise<ReasoningInfo | undefined>;
}
