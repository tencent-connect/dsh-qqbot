/**
 * 跨插件主动投递服务。
 *
 * dsh 的 IM 插件各自为政：dsh-im 通过 `ctx.provide('dshIm', …)` 把
 * `send(botId, targetId, text)` 一类的能力交给别的插件；本插件此前把
 * `QQBot` 实例和会话表封在 `bootstrapGateway()` 里，第三方插件（例如定时
 * 任务 `dsh-im-cron`）拿不到机器人也就发不出主动消息（#24）。
 *
 * 这里把「会话 → QQ 地址」和「主动发送」两件事单独包成服务，由
 * `ctx.provide('qqbot', …)` 注册。有意只做只读查询 + 发送：不暴露 bot
 * 实例、不提供入站钩子，那些仍留待上游讨论。
 */
import type { ChatScope } from '../types.ts';

/** 一条 QQ 投递地址：私聊的 `user_openid` 或群聊的 `group_openid`。 */
export interface QQBotDeliveryTarget {
  scope: ChatScope;
  targetId: string;
}

/** 供其他 cordis 插件使用的只读 + 发送服务。 */
export interface QQBotDeliveryService {
  /** 服务契约版本；字段有不兼容变化时递增。 */
  contractVersion: 1;
  /** 本机器人 AppID：同一 profile 接多个机器人时用于区分目标。 */
  botId: string;
  /** 会话 → 投递地址；不是本插件的会话、或尚未绑定时返回 null。 */
  describe(sessionId: string): QQBotDeliveryTarget | null;
  /** 主动发送（不带 msgId，不占用被动回复窗口）。 */
  send(target: QQBotDeliveryTarget, text: string): Promise<void>;
}

/** 由网关注入的实现细节——bot、会话表和发送函数都留在 bootstrap 里。 */
export interface QQBotDeliveryDeps {
  appId: string;
  /** 只读反查；返回 undefined 表示不认识这个会话。 */
  addressOf(sessionId: string): QQBotDeliveryTarget | undefined;
  /** 实际发送入口（`sendResolvedMarkdown` 不带 msgId 即主动消息）。 */
  sendMarkdown(target: QQBotDeliveryTarget, text: string): Promise<unknown>;
}

const SCOPES: ReadonlySet<string> = new Set(['c2c', 'group']);

/**
 * 目标在边界处校验。返回值只带 `scope` / `targetId`，调用方即使传进带
 * `msgId` 的旧回复目标，也不会把被动回复窗口带进主动发送。
 */
function assertTarget(target: QQBotDeliveryTarget): QQBotDeliveryTarget {
  if (target === null || typeof target !== 'object' || Array.isArray(target)) {
    throw new TypeError('qqbot: target must be an object');
  }
  const { scope, targetId } = target as Partial<QQBotDeliveryTarget>;
  if (typeof scope !== 'string' || !SCOPES.has(scope)) {
    throw new TypeError('qqbot: target.scope must be "c2c" or "group"');
  }
  if (typeof targetId !== 'string' || targetId === '') {
    throw new TypeError('qqbot: target.targetId must be a non-empty string');
  }
  return { scope: scope as ChatScope, targetId };
}

/** 组装服务对象；调用方通常只把结果交给 `ctx.provide`。 */
export function createQQBotService(deps: QQBotDeliveryDeps): QQBotDeliveryService {
  const service: QQBotDeliveryService = {
    contractVersion: 1,
    botId: deps.appId,
    describe(sessionId: string) {
      if (typeof sessionId !== 'string' || sessionId === '') return null;
      try {
        const address = deps.addressOf(sessionId);
        return address === undefined || address === null ? null : assertTarget(address);
      } catch {
        // 反查是尽力而为：会话已归档、prefs 损坏都不该把调用方打崩。
        return null;
      }
    },
    async send(target: QQBotDeliveryTarget, text: string) {
      const address = assertTarget(target);
      if (typeof text !== 'string' || text === '') {
        throw new TypeError('qqbot: text must be a non-empty string');
      }
      await deps.sendMarkdown(address, text);
    },
  };
  return Object.freeze(service);
}