/**
 * 模型路由层类型定义
 */

/** 模型路由 */
export interface ModelRoute {
  provider: string;
  model: string;
  /**
   * 推理强度（宿主适配器定义的取值，如 high）。未设置时使用该模型的默认强度。
   */
  reasoningEffort?: string;
}

/** 某个模型可选的推理强度 */
export interface ReasoningEffortEntry {
  id: string;
  name: string;
}

/** 模型的推理强度信息；模型不支持调节时 efforts 为空数组 */
export interface ReasoningEffortInfo {
  efforts: ReasoningEffortEntry[];
  /** 未指定时使用的默认强度 */
  defaultEffort?: string;
}

/** 模型信息条目 */
/** 模型信息条目 */
export interface ModelEntry {
  provider: string;
  /** 提供方的显示名称；宿主未给出时缺省，展示时回退为 provider id */
  providerName?: string;
  id: string;
  name?: string;
}
