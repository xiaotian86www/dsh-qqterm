/**
 * 模型路由层类型定义
 */
import type { EffortOption } from '../shared/effort.ts';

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

export type { EffortOption } from '../shared/effort.ts';

/** 某模型的思考强度元数据（档位 + 模型默认值） */
export interface ReasoningInfo {
  efforts: EffortOption[];
  defaultEffort?: string;
}
