/**
 * interaction 事件分类与分发（纯函数，便于单测）。
 *
 * QQ 只有一个 interaction 入口，事件类型见平台文档 INTERACTION_CREATE：
 * - 11 消息按钮：按 button_data 的顶层 `t` 判别字段，路由到问答/审批通道；
 * - 12 单聊快捷菜单：没有 button_data，只需回应（暂无业务处理，由调用方记录）；
 * - 其他类型（消息反馈、清空会话、授权等）：平台不要求回应。
 *
 * 流程分两步：`handleInteractionEvent` 先判定是否需要回应并立即回应，再用
 * `dispatchInteraction` 处理。仅 11/12 需要调用 PUT /interactions/{id}
 * 回应，否则客户端一直 loading 直到超时。
 */
import type { InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import { decodeButtonData } from '../features/button-utils.ts';
import type { Logger } from '../types.ts';

/** 平台 INTERACTION_CREATE 的互动类型（仅列出需要回应的两类） */
export const INTERACTION_TYPE = {
  /** 消息按钮回调 */
  BUTTON: 11,
  /** 单聊快捷菜单回调 */
  MENU: 12,
} as const;

/** 回应接口的 code 取值 */
export const INTERACTION_ACK_CODE = {
  /** 成功 */
  OK: 0,
} as const;

/** 需要回应的互动类别；null 表示平台不要求回应 */
export type InteractionKind = 'button' | 'menu';

/** 接收分发结果的最小接口（由 SessionManager 实现） */
export interface InteractionDispatchTarget {
  questionChannel?: { handleInteraction(event: InteractionEvent): boolean };
  approvalChannel?: { handleInteraction(event: InteractionEvent): boolean };
}

export interface InteractionDispatchResult {
  /** 是否有处理方消费了该事件；过期/他题/无法识别的点击为 false */
  handled: boolean;
  /** 处理方抛出的异常（由调用方记录） */
  error?: unknown;
}

/**
 * 判定互动类别：按钮、快捷菜单，或无需回应（null）。
 *
 * 事件缺少 `type`（旧版载荷）时按按钮处理，保持原有行为。
 */
export function classifyInteraction(event: InteractionEvent): InteractionKind | null {
  const type = event.type ?? event.data?.type;
  if (type === INTERACTION_TYPE.MENU) return 'menu';
  if (type !== undefined && type !== INTERACTION_TYPE.BUTTON) return null;
  return 'button';
}

/**
 * 分发按钮点击：按 button_data 路由到问答/审批通道，命中返回 handled=true。
 *
 * 非按钮事件不处理。处理方抛错时带出 error 而不向外抛：此时事件已经回应，
 * 异常只需记录。
 */
export function dispatchInteraction(event: InteractionEvent, target: InteractionDispatchTarget): InteractionDispatchResult {
  if (classifyInteraction(event) !== 'button') return { handled: false };
  const raw = event.data?.resolved?.button_data;
  const button = raw ? decodeButtonData(raw) : null;
  if (!button) return { handled: false };
  try {
    if (button.t === 'question') return { handled: target.questionChannel?.handleInteraction(event) ?? false };
    if (button.t === 'approval') return { handled: target.approvalChannel?.handleInteraction(event) ?? false };
  } catch (error) {
    return { handled: false, error };
  }
  return { handled: false };
}

/** 回应接口的最小抽象（由 bootstrap 用 bot.acknowledgeInteraction 实现） */
export type InteractionAck = (interactionId: string, code: number) => Promise<void>;

export interface InteractionHandlerDeps {
  ack: InteractionAck;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  target: InteractionDispatchTarget;
  /**
   * 问答/审批都未命中时的兜底（快捷按钮 t:'quick'）。
   * 返回 true 表示事件已被消费，避免调用方再判一次 ACK 码。
   */
  fallthrough?: (event: InteractionEvent) => boolean;
}

/**
 * 互动事件处理流程：先回应，再处理。
 *
 * 平台要求在有效时间内回应，否则客户端一直 loading，所以回应只依赖事件类别、
 * 不依赖处理结果；处理逻辑的耗时与异常都发生在回应之后。回应失败只记日志，
 * 不影响后续处理（客户端最多转圈到超时）。无需回应的类型直接返回。
 */
export async function handleInteractionEvent(event: InteractionEvent, deps: InteractionHandlerDeps): Promise<void> {
  const { ack, logger, target, fallthrough } = deps;
  const kind = classifyInteraction(event);
  if (kind === null) return;

  try {
    await ack(event.id, INTERACTION_ACK_CODE.OK);
  } catch (err) {
    logger.warn(`im-qqbot: interaction ack failed id=${event.id} kind=${kind}: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (kind === 'menu') {
    // 快捷菜单回调没有 button_data，只带平台侧配置的 feature_id；暂无业务处理，留一条排障线索
    logger.info(`im-qqbot: menu interaction received (not handled) feature=${event.data?.resolved?.feature_id ?? ''}`);
    return;
  }
  const result = dispatchInteraction(event, target);
  if (!result.handled && result.error === undefined) fallthrough?.(event);
  if (result.error) {
    logger.error(`im-qqbot: interaction handler failed id=${event.id}: ${formatError(result.error)}`);
  }
}

/** 异常优先输出堆栈，非异常值转字符串 */
function formatError(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}
