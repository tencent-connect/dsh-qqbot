/**
 * 会话管理层类型定义
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ChatScope, ReplyTarget } from '../types.ts';

/** AgentSetup hook 类型 */
export type AgentSetup = (agentCtx: Context) => Promise<void> | void;

/** dsh SessionEvent 简化类型（用于统计 token 用量 / 导出） */
export interface SessionEventLike {
  type: string;
  seq?: number;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  message?: {
    content?: Array<{ type: string; text?: string }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** dsh Agent 简化接口 */
export interface DshAgent {
  readonly id: string;
  readonly ctx: Context;
  /** 当前生命周期状态（用于判断是否正在生成） */
  readonly status: 'idle' | 'running';
  /** 底层 session（fork 时作为 source；snapshotEvents 用于统计/导出） */
  readonly session: {
    readonly id: string;
    snapshotEvents(): readonly SessionEventLike[];
  };
  cancel(cause: { kind: string }): void;
  /** 排队一个独立回合并唤醒 driver（宿主 `next-turn` 边界） */
  followup(message: unknown): void;
  /** 向最近的下一步补充输入并唤醒 driver（宿主 `next-step` 边界，插话语义） */
  steer(message: unknown): void;
  whenIdle(): Promise<void>;
  /** 运行一个非 turn 维护任务（compact 等需要 idle 时串行执行的操作） */
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /**
   * 模型选择（宿主提供）。`select` 把选择写进会话记录；宿主读取模型时会话记录
   * 优先于创建/恢复时传入的 agentOptions。宿主 0.2.x 与 0.3.0 上该成员都存在，
   * 此处标为可选只是对更老宿主的防御。
   */
  readonly model?: {
    select(selection: ModelSelectionLike): void;
    /** 会话当前记录的模型选择；没有记录时回退为创建/恢复时传入的默认值 */
    current?(): ModelSelectionLike | undefined;
  };
}

/** 模型选择的最小形态（与 `ModelRoute` 同构，单独声明避免类型层循环引用） */
export interface ModelSelectionLike {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

/**
 * `/model` 切换的结果：偏好总已保存，区别在于新模型是否已对当前会话生效。
 * - in-place：已在当前会话上原地切换，对下一次模型请求生效
 * - fork：降级重建了会话，新会话已记录新模型（进行中的那一轮被中止）
 * - unrecorded：会话已重建或仍在，但新模型未能写进会话记录，接下来可能仍用旧模型
 * - reset：当前会话已释放，下一条消息重建并使用新模型
 * - deferred：当前没有活跃会话，下一条消息建立会话时使用新模型
 */
export type ModelSwitchOutcome =
  | { kind: 'in-place' }
  | { kind: 'fork' }
  | { kind: 'unrecorded' }
  | { kind: 'reset' }
  | { kind: 'deferred' };

/** compactNow 返回结果的精简视图（只取展示所需字段） */
export interface CompactionResultLike {
  shadowedSeqs: readonly number[];
  shadowedTokenCount: number;
}

/** ctx.compaction 服务的最小接口（compactNow 依赖，可选注入） */
export interface CompactionServiceLike {
  compactNow(
    agent: unknown,
    signal: AbortSignal,
    sourceCommandId?: string,
  ): Promise<CompactionResultLike | null>;
}

/** 取消归档结果 */
export type UnarchiveOutcome =
  /** 确实从归档里恢复了 */
  | 'ok'
  /** 本来就没归档（无需处理） */
  | 'not-archived'
  /** 还没有任何会话（直接发消息即可） */
  | 'no-session'
  /** 宿主未提供该能力，或恢复调用失败 */
  | 'failed';

/** compact 操作结果 */
export interface CompactOutcome {
  ok: boolean;
  reason?: 'no-session' | 'busy' | 'unavailable' | 'archived' | 'in-use' | 'failed';
  shadowed?: number;
  tokens?: number;
  message?: string;
}

/** preset 切换结果 */
export interface PresetSwitchOutcome {
  ok: boolean;
  reason?: 'unavailable' | 'unknown-preset' | 'broken' | 'failed';
  presetId?: string;
  message?: string;
}

export interface DshAgentHandle {
  agent: DshAgent;
  dispose(): Promise<void>;
}

export interface DshAgentRegistry {
  /** 获取进程内已存活的 agent */
  get(sessionId: string): DshAgent | undefined;
  /** 从持久化存储恢复 session */
  resume(options: {
    resumeSessionId: string;
    agentOptions?: { provider?: string; model?: string };
    setup?: AgentSetup;
  }): Promise<DshAgentHandle>;
  /** 创建全新 session */
  create(options: {
    sessionId: string;
    meta?: { cwd?: string; isSeeded?: boolean; parentSession?: string; agentPreset?: string };
    seed?: readonly unknown[];
    /** 继承前缀长度（seeded fork 用，对齐宿官方 commands.fork） */
    inheritedEventCount?: number;
    agentOptions?: { provider?: string; model?: string };
    setup?: AgentSetup;
  }): Promise<DshAgentHandle>;
}

/** agent-presets 服务接口（可选，部署中可能没有） */
export interface AgentPresetsLike {
  readonly defaultId: string;
  resolve(id?: string): Promise<{ id: string; broken?: string }>;
  mount(agentCtx: Context, id?: string): Promise<unknown>;
  /** 列出所有可用 preset */
  list(): Promise<Array<{ id: string; name?: string; description?: string; broken?: string }>>;
}

/** 可用 preset 条目（/preset 命令展示用） */
export interface PresetEntry {
  id: string;
  name?: string;
  description?: string;
}

/** preset 组合结果 */
export interface PresetComposition {
  agentPreset?: string;
  setup?: AgentSetup;
}

/** 单个会话记录 */
export interface SessionRecord {
  sessionKey: string;
  sessionId: string;
  agent: DshAgent;
  handle: DshAgentHandle;
  replyTarget: ReplyTarget;
  scope: ChatScope;
  peerId: string;
  senderId: string;
  lastActivity: number;
  agentPreset?: string;
}

/** 会话状态信息（/status 用） */
export interface SessionStatus {
  active: boolean;
  sessionId?: string;
  provider?: string;
  model?: string;
  preset?: string;
  lastActivity?: number;
  messageCount?: number;
}

/** token 用量统计（/cost 用） */
export interface TokenUsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** /switch 候选会话条目（宿主持久化层顶层会话的投影） */
export interface SwitchTarget {
  sessionId: string;
  cwd?: string;
  createdAt?: number;
  /** 对话标题（宿主投影快照；拿不到时留空，命令层退回目录名/短 id） */
  title?: string;
}

/** /switch 切换桥接目标的结果 */
export type SwitchResult =
  | { ok: true; previous: string; target: string; unchanged?: boolean; title?: string }
  | { ok: false; reason: 'busy' | 'not-found' | 'archived' | 'in-use' | 'unavailable' | 'failed'; message?: string };
