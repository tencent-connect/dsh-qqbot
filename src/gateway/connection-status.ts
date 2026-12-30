/**
 * 网关连接状态持有者 —— 以 SDK 的 connectionState 为准，补上设置页要展示的上下文。
 *
 * SDK 自己维护状态机。一次重连失败的事件不同：socket 断开是「error → disconnected」，
 * 连接建立阶段失败（取不到令牌 / 网关地址、握手失败）只有 error。
 * 插件只做两件事：get() 直读 SDK 现值；记录重连次数与断连原因。
 *
 * bind 端点在 bot 创建之前注册，attach 之前按 connecting 展示。
 */
import type { QQBot } from '@tencent-connect/qqbot-nodejs';
import { GatewayCloseCode } from '@tencent-connect/qqbot-nodejs/protocol';
import type { BotConnectionInfo, BotConnectionState } from '../shared/bind-protocol.ts';

/** 原因文案上限：SDK 的错误信息可能带整段 HTTP 响应 */
const REASON_MAX_LENGTH = 200;

/** error 之后紧跟的 close 属于同一次失败（相隔毫秒级），窗口内的 disconnected 不重复计数 */
const ERROR_CLOSE_WINDOW_MS = 2_000;

export interface ConnectionStatus {
  /** 当前连接详情；attach 之前为 connecting */
  get(): BotConnectionInfo;
  /** 绑定 SDK 实例并订阅其连接/断连事件（bot.start() 之前调用一次） */
  attach(bot: QQBot): void;
  /** bot.start() 被拒绝：SDK 此时已置为 disconnected，但不会发 disconnected 事件，原因由这里补 */
  recordStartFailure(error: unknown): void;
}

/** SDK 的 idle 只出现在未启动或 stop() 之后，对设置页而言等同离线 */
function toWireState(state: QQBot['connectionState']): BotConnectionState {
  return state === 'idle' ? 'disconnected' : state;
}

function clip(text: string): string {
  return text.length > REASON_MAX_LENGTH ? `${text.slice(0, REASON_MAX_LENGTH)}…` : text;
}

/** 把断连事件转成用户可读的原因文案（跟在状态词后面，不用协议术语） */
export function describeDisconnect(code: number, reason: string): string {
  switch (code) {
    case GatewayCloseCode.DISALLOWED_INTENTS:
      return '机器人已被封禁，请到 QQ 开放平台确认账号状态';
    case GatewayCloseCode.INSUFFICIENT_INTENTS:
      return '机器人尚未上线，目前只能在沙箱环境使用，请到 QQ 开放平台发布上线';
    case GatewayCloseCode.AUTH_FAILED:
      return '登录凭证未通过平台验证';
    case GatewayCloseCode.RATE_LIMITED:
      return '连接过于频繁，约 1 分钟后自动重试';
    case GatewayCloseCode.SESSION_TIMEOUT:
      // 平台要求重连与 SDK 本地心跳超时都用这个码
      return '正在重新连接';
    case GatewayCloseCode.INVALID_SESSION:
    case GatewayCloseCode.SEQ_OUT_OF_RANGE:
      return '会话已过期，需要重新建立连接';
    default:
      break;
  }
  if (code >= GatewayCloseCode.SERVER_ERROR_START && code <= GatewayCloseCode.SERVER_ERROR_END) {
    return `平台服务暂时异常（错误码 ${code}）`;
  }
  // reason 是 WebSocket 的 close reason；SDK 内部的关闭原因只进日志，不进事件
  return reason === '' ? '连接已断开' : `连接已断开：${clip(reason)}`;
}

/** 平台换取访问令牌的接口在 AppID / AppSecret 不正确时返回的业务错误码 */
const INVALID_CREDENTIALS_CODE = 100016;

const INVALID_CREDENTIALS_REASON = 'AppID 或 AppSecret 不正确';

/**
 * 判断失败是否因为凭据无效（启动失败，或重连时重新取令牌被拒）。
 * SDK 把响应体原样拼进消息（Failed to get access_token: {"code":100016,...}），只能解析消息。
 */
export function isInvalidCredentials(message: string): boolean {
  const code = /"code"\s*:\s*(-?\d+)/.exec(message)?.[1];
  return code === String(INVALID_CREDENTIALS_CODE) || message.includes('invalid appid or secret');
}

export function createConnectionStatus(): ConnectionStatus {
  let bot: QQBot | undefined;
  let view: BotConnectionInfo = { state: 'connecting', since: Date.now() };
  /** 自上次在线以来的重连次数：一次 disconnected 或一次连接建立阶段的 error，各算一次 */
  let attempts = 0;
  /** 刚按 error 计数的时刻（0 = 无），用于与随后的 close 合并 */
  let failedAttemptAt = 0;
  /** 掉线时的心跳时间，用来识别 SDK 重连后沿用的旧 ping */
  let staleHeartbeatAt: number | undefined;
  /** 凭据被平台拒绝：原因固定，不被后续断连改写 */
  let credentialsRejected = false;
  /** 终态原因已由 disconnected 给出（封禁 / 仅限沙箱），随后的 start() 拒绝不再覆盖 */
  let terminalReported = false;

  const enter = (state: BotConnectionState): void => {
    if (state === view.state) return;
    if (state === 'connected' || view.state === 'connected' || view.state === 'disconnected') {
      // 开新的一段：连上、从在线掉线、从终态重启
      if (view.state === 'connected' && state !== 'connected') staleHeartbeatAt = bot?.lastHeartbeatAt;
      attempts = 0;
      failedAttemptAt = 0;
      credentialsRejected = false;
      terminalReported = false;
      view = { state, since: Date.now() };
      return;
    }
    // connecting ⇄ resuming：同一段异常，保留起点、原因与次数
    view = { ...view, state };
  };

  return {
    get() {
      if (bot !== undefined) {
        // 直读兜底：订阅之前的迁移、或事件尚未送达时，以 SDK 现值为准
        enter(toWireState(bot.connectionState));
      }
      const ping = bot?.ping;
      const heartbeatAt = bot?.lastHeartbeatAt;
      // 只在本次连接收到过 ACK 时展示延迟（SDK 用 -1 表示没有，重连后还会沿用旧值）
      const pingIsFresh = heartbeatAt !== undefined && heartbeatAt !== staleHeartbeatAt && ping !== undefined && ping >= 0;
      return view.state === 'connected' && pingIsFresh ? { ...view, ping } : { ...view };
    },

    attach(instance) {
      bot = instance;
      instance.on('connection', (state) => { enter(toWireState(state)); });
      instance.on('error', (error: unknown) => {
        // 在线时的 error 是掉线前奏，由随后的 disconnected 计数；终态后不再重连，也不计
        if (view.state === 'connected' || view.state === 'disconnected') return;
        attempts += 1;
        failedAttemptAt = Date.now();
        // 运行中凭据失效（如 AppSecret 被重置）只有 error、没有 disconnected
        const message = error instanceof Error ? error.message : String(error);
        if (isInvalidCredentials(message)) credentialsRejected = true;
        view = {
          ...view,
          attempts,
          ...(credentialsRejected
            ? { reason: INVALID_CREDENTIALS_REASON, action: 'rebind' as const }
            : view.reason === undefined && message !== ''
              // 启动阶段首次取 token 失败时没有 disconnected 事件；留下原因，别只剩一句「重连中」
              ? { reason: clip(message) }
              : {}),
        };
      });
      instance.on('disconnected', (event) => {
        if (view.state === 'connected') return;
        if (!event.willReconnect) terminalReported = true;
        const followsError = failedAttemptAt !== 0 && Date.now() - failedAttemptAt < ERROR_CLOSE_WINDOW_MS;
        failedAttemptAt = 0;
        if (!followsError) attempts += 1;
        view = { ...view, attempts, reason: credentialsRejected ? view.reason : describeDisconnect(event.code, event.reason) };
      });
    },

    recordStartFailure(error) {
      // 致命关闭码：SDK 先发带原因的 disconnected，随后才让 start() 拒绝
      if (terminalReported) return;
      const message = error instanceof Error ? error.message : String(error);
      if (isInvalidCredentials(message)) {
        credentialsRejected = true;
        view = { ...view, state: 'disconnected', reason: INVALID_CREDENTIALS_REASON, action: 'rebind' };
        return;
      }
      view = { ...view, state: 'disconnected', reason: clip(`启动失败：${message}`) };
    },
  };
}

