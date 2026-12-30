/**
 * 连接状态持有者 —— 以 SDK 1.1.0 的事件顺序为准：
 * 迁移时先更新 connectionState 再发 `connection`；断连时随后再发带原因的 `disconnected`；
 * 连接建立阶段就失败的重连只发 `error`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QQBot } from '@tencent-connect/qqbot-nodejs';
import { createConnectionStatus, describeDisconnect, isInvalidCredentials } from './connection-status.ts';

type SdkState = QQBot['connectionState'];
type Handler = (...args: never[]) => unknown;

/** 模拟 SDK 的可观察面：connectionState / ping / on，以及与 SDK 一致的事件派发顺序 */
function fakeBot() {
  let state: SdkState = 'idle';
  let ping = -1;
  /** 与 SDK 的 QQBot 一致：lastHeartbeatAt 在收到 ACK 时更新，只在 start() 时清空（重连不清） */
  let heartbeatAt: number | undefined;
  const handlers = new Map<string, Set<Handler>>();
  const emit = (event: string, ...args: unknown[]): void => {
    for (const handler of handlers.get(event) ?? []) handler(...(args as never[]));
  };
  return {
    bot: {
      get connectionState() { return state; },
      get ping() { return ping; },
      get lastHeartbeatAt() { return heartbeatAt; },
      on(event: string, handler: Handler) {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event)!.add(handler);
      },
    } as unknown as QQBot,
    /** 与 SDK 的 setConnectionState 一致：先更新状态，再发 connection(state, previous) */
    transition(next: SdkState) {
      const previous = state;
      state = next;
      emit('connection', next, previous);
    },
    /** 与 SDK 的 onDisconnected 一致：先按 willReconnect 迁移状态，再发 disconnected */
    disconnect(event: { code: number; reason: string; willReconnect: boolean }) {
      this.transition(event.willReconnect ? 'connecting' : 'disconnected');
      emit('disconnected', event);
    },
    /** 与 SDK 的 onError 一致：连接建立阶段失败只发 error，不发 disconnected、状态不变 */
    error(message: string) { emit('error', new Error(message)); },
    /** 只派发 disconnected 事件、不迁移状态：模拟事件晚于状态读取到达 */
    lateDisconnect(event: { code: number; reason: string; willReconnect: boolean }) {
      emit('disconnected', event);
    },
    /** 绕过事件的内部迁移：验证 get() 以 SDK 现值为准 */
    silentTransition(next: SdkState) { state = next; },
    setPing(next: number) { ping = next; heartbeatAt = Date.now(); },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('connection status', () => {
  it('reports connecting before the bot is attached', () => {
    expect(createConnectionStatus().get()).toEqual({ state: 'connecting', since: 1_000_000 });
  });

  it('startup: idle → connecting keeps the holder start time as the origin', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    vi.setSystemTime(1_000_500);
    status.attach(sdk.bot);
    // attach 与 start() 之间没有可被轮询插入的间隙；即使读到 idle 也按离线兜底，start() 后立即回到连接中
    sdk.transition('connecting');
    expect(status.get()).toEqual({ state: 'connecting', since: 1_000_000 });
  });

  it('startup token fetch failure surfaces the reason while the SDK retries', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    status.attach(sdk.bot);
    sdk.transition('connecting');
    sdk.error('Network error getting access_token: This operation was aborted');
    expect(status.get()).toEqual({
      state: 'connecting', since: 1_000_000, attempts: 1,
      reason: 'Network error getting access_token: This operation was aborted',
    });
  });

  it('a recoverable drop counts the attempt, records the reason and hides the stale ping', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    status.attach(sdk.bot);
    sdk.transition('connecting');
    sdk.setPing(30);
    sdk.transition('connected');
    expect(status.get()).toEqual({ state: 'connected', since: 1_000_000, ping: 30 });

    vi.setSystemTime(1_060_000);
    sdk.disconnect({ code: 1000, reason: '', willReconnect: true });
    expect(status.get()).toEqual({ state: 'connecting', since: 1_060_000, attempts: 1, reason: '连接已断开' });

    // 连接中 ⇄ 重连中是同一段异常：起点、原因、次数都保留
    vi.setSystemTime(1_060_500);
    sdk.transition('resuming');
    expect(status.get()).toEqual({ state: 'resuming', since: 1_060_000, attempts: 1, reason: '连接已断开' });

    // RESUME 被拒、退回重新 IDENTIFY
    sdk.transition('connecting');
    expect(status.get()).toEqual({ state: 'connecting', since: 1_060_000, attempts: 1, reason: '连接已断开' });

    vi.setSystemTime(1_090_000);
    sdk.disconnect({ code: 4008, reason: '', willReconnect: true });
    expect(status.get()).toEqual({ state: 'connecting', since: 1_060_000, attempts: 2, reason: '连接过于频繁，约 1 分钟后自动重试' });
  });

  it('recovering opens a fresh segment: counters and reason reset, the stale ping stays hidden', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    status.attach(sdk.bot);
    sdk.transition('connected');
    sdk.setPing(30);
    expect(status.get()).toEqual({ state: 'connected', since: 1_000_000, ping: 30 });
    sdk.disconnect({ code: 1000, reason: '', willReconnect: true });

    vi.setSystemTime(1_120_000);
    sdk.transition('resuming');
    sdk.transition('connected');
    // SDK 重连后不清 ping：此刻仍是上一条连接的 30ms，不能当成当前延迟展示
    expect(sdk.bot.ping).toBe(30);
    expect(status.get()).toEqual({ state: 'connected', since: 1_120_000 });

    // 本次连接的第一个 ACK 到达后才展示
    sdk.setPing(18);
    expect(status.get()).toEqual({ state: 'connected', since: 1_120_000, ping: 18 });
  });

  it('giving up keeps the outage origin and says why', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    status.attach(sdk.bot);
    sdk.transition('connecting');
    sdk.transition('connected');

    vi.setSystemTime(1_800_000);
    sdk.disconnect({ code: 4008, reason: '', willReconnect: true });
    expect(status.get()).toEqual({ state: 'connecting', since: 1_800_000, attempts: 1, reason: '连接过于频繁，约 1 分钟后自动重试' });

    vi.setSystemTime(2_000_000);
    sdk.disconnect({ code: 4915, reason: '', willReconnect: false });
    expect(status.get()).toEqual({
      state: 'disconnected',
      since: 1_800_000,
      attempts: 2,
      reason: '机器人已被封禁，请到 QQ 开放平台确认账号状态',
    });

    // 与 SDK 的顺序一致：致命关闭 → disconnected 事件 → gateway.start() 拒绝 → bot.start() 拒绝。
    // 后到的「启动失败」不得盖掉更具体的封禁原因
    status.recordStartFailure(new Error('Gateway closed (4915): banned'));
    expect(status.get()).toEqual({
      state: 'disconnected',
      since: 1_800_000,
      attempts: 2,
      reason: '机器人已被封禁，请到 QQ 开放平台确认账号状态',
    });

    // 从终态重新开始（下一次 start()）：开新的一段，终态标记复位
    sdk.transition('connecting');
    expect(status.get()).toEqual({ state: 'connecting', since: 2_000_000 });
    sdk.transition('disconnected');
    status.recordStartFailure(new Error('Network error getting access_token: timeout'));
    expect(status.get().reason).toBe('启动失败：Network error getting access_token: timeout');
  });

  it('reads the SDK value even when a transition was not observed through the event', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    status.attach(sdk.bot);
    sdk.silentTransition('connected');
    expect(status.get().state).toBe('connected');
  });

  it('a disconnected event arriving after recovery does not pollute the online state', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    status.attach(sdk.bot);
    sdk.silentTransition('connected');
    expect(status.get().state).toBe('connected');
    sdk.lateDisconnect({ code: 1000, reason: '', willReconnect: true });
    expect(status.get()).toEqual({ state: 'connected', since: 1_000_000 });
  });

  it('a network outage keeps counting: attempts that fail before a socket exists only emit error', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    status.attach(sdk.bot);
    sdk.transition('connecting');
    sdk.transition('connected');

    vi.setSystemTime(1_800_000);
    sdk.disconnect({ code: 1000, reason: '', willReconnect: true });
    expect(status.get()).toEqual({ state: 'connecting', since: 1_800_000, attempts: 1, reason: '连接已断开' });

    // 断网期间：取不到访问令牌 / 网关地址，每次重连失败只有一个 error 事件
    for (const [offset, attempt] of [[2_000, 2], [5_000, 3], [15_000, 4], [75_000, 5]] as const) {
      vi.setSystemTime(1_800_000 + offset);
      sdk.error(`Network error getting access_token: getaddrinfo ENOTFOUND example.com`);
      expect(status.get()).toEqual({
        state: 'connecting', since: 1_800_000, attempts: attempt, reason: '连接已断开',
      });
    }

    // 网络恢复：连上后开新的一段，次数清零
    vi.setSystemTime(1_900_000);
    sdk.transition('connected');
    expect(status.get()).toEqual({ state: 'connected', since: 1_900_000 });
  });

  it('an error immediately followed by a close is one failed attempt, not two', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    status.attach(sdk.bot);
    sdk.transition('connecting');
    sdk.transition('connected');
    sdk.disconnect({ code: 1000, reason: '', willReconnect: true });

    // 与 SDK 的顺序一致：ws error → onError(error) → close → handleClose → disconnected
    sdk.error('Unexpected server response: 502');
    expect(status.get().attempts).toBe(2);
    sdk.disconnect({ code: 1006, reason: 'socket hang up', willReconnect: true });
    expect(status.get()).toEqual({
      state: 'connecting', since: 1_000_000, attempts: 2, reason: '连接已断开：socket hang up',
    });

    // 没有 error 前奏的断开（如平台限流关闭）照常再计一次
    vi.setSystemTime(1_005_000);
    sdk.disconnect({ code: 4008, reason: 'rate limited (4008)', willReconnect: true });
    expect(status.get()).toEqual({
      state: 'connecting', since: 1_000_000, attempts: 3, reason: '连接过于频繁，约 1 分钟后自动重试',
    });
  });

  it('an error that arrives long before the close is not merged into it', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    status.attach(sdk.bot);
    sdk.transition('connecting');
    sdk.transition('connected');
    sdk.disconnect({ code: 1000, reason: '', willReconnect: true });

    sdk.error('Network error getting access_token: timeout');
    expect(status.get().attempts).toBe(2);
    // 下一次尝试：socket 建立后过了很久才被服务端关闭，与上面的 error 不是同一次失败
    vi.setSystemTime(1_070_000);
    sdk.disconnect({ code: 4009, reason: 'server requested reconnect', willReconnect: true });
    expect(status.get().attempts).toBe(3);
  });

  it('errors outside an outage do not count', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    status.attach(sdk.bot);
    sdk.transition('connecting');
    sdk.transition('connected');

    // 在线期间的 error 是掉线的前奏：随后的 disconnected 才计第一次
    sdk.error('read ECONNRESET');
    expect(status.get()).toEqual({ state: 'connected', since: 1_000_000 });
    sdk.disconnect({ code: 1000, reason: '', willReconnect: true });
    expect(status.get().attempts).toBe(1);

    // 放弃重连之后（终态）的 error 不再是重连尝试
    sdk.disconnect({ code: 4915, reason: 'banned', willReconnect: false });
    expect(status.get().attempts).toBe(2);
    sdk.error('cleanup failed');
    expect(status.get().attempts).toBe(2);
  });

  it('a rejected start() lands on disconnected with the failure reason, clipped to one line', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    status.attach(sdk.bot);
    sdk.transition('connecting');
    // SDK：启动失败时置为 disconnected 并抛错，不发 disconnected 事件
    sdk.transition('disconnected');
    status.recordStartFailure(new Error(`token fetch failed: ${'x'.repeat(500)}`));
    const info = status.get();
    expect(info.state).toBe('disconnected');
    expect(info.reason).toMatch(/^启动失败：token fetch failed/);
    expect(info.reason).toHaveLength(201);
    expect(info.attempts).toBeUndefined();
    expect(info.action).toBeUndefined();
  });

  it('credentials rejected while running (secret reset) offer to unbind and bind again', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    status.attach(sdk.bot);
    sdk.transition('connecting');
    sdk.transition('connected');

    // 运行中 AppSecret 被重置：连接被平台踢掉 → 重连时重新取令牌被拒，只有 error、没有 disconnected
    vi.setSystemTime(1_800_000);
    sdk.disconnect({ code: 4004, reason: '', willReconnect: true });
    expect(status.get()).toEqual({ state: 'connecting', since: 1_800_000, attempts: 1, reason: '登录凭证未通过平台验证' });
    sdk.error('Failed to get access_token: {"code":100016,"message":"invalid appid or secret"}');
    expect(status.get()).toEqual({
      state: 'connecting', since: 1_800_000, attempts: 2, reason: 'AppID 或 AppSecret 不正确', action: 'rebind',
    });

    // SDK 仍在按退避重试：次数继续涨，原因固定，不被后续断连改写
    vi.setSystemTime(1_860_000);
    sdk.error('Failed to get access_token: {"code":100016,"message":"invalid appid or secret"}');
    expect(status.get()).toEqual({
      state: 'connecting', since: 1_800_000, attempts: 3, reason: 'AppID 或 AppSecret 不正确', action: 'rebind',
    });
    // 之后某次尝试拿到了 socket 又被断开（与上一次 error 相隔超过合并窗口）：次数照涨，原因仍固定
    vi.setSystemTime(1_960_000);
    sdk.disconnect({ code: 1000, reason: '', willReconnect: true });
    expect(status.get()).toEqual({
      state: 'connecting', since: 1_800_000, attempts: 4, reason: 'AppID 或 AppSecret 不正确', action: 'rebind',
    });

    // 换了新凭据重新启动：开新的一段，引导随之消失
    vi.setSystemTime(2_000_000);
    sdk.transition('connected');
    expect(status.get()).toEqual({ state: 'connected', since: 2_000_000 });
  });

  it('a rejected start() caused by invalid credentials asks the user to unbind and bind again', () => {
    const sdk = fakeBot();
    const status = createConnectionStatus();
    status.attach(sdk.bot);
    sdk.transition('connecting');
    sdk.transition('disconnected');
    // SDK 把平台响应体原样拼进消息，没有结构化的错误码
    status.recordStartFailure(new Error('Failed to get access_token: {"code":100016,"message":"invalid appid or secret"}'));
    expect(status.get()).toEqual({
      state: 'disconnected',
      since: 1_000_000,
      reason: 'AppID 或 AppSecret 不正确',
      action: 'rebind',
    });

    // 换了新凭据重新启动：开新的一段，引导随之消失
    sdk.transition('connecting');
    expect(status.get()).toEqual({ state: 'connecting', since: 1_000_000 });
  });
});

describe('isInvalidCredentials', () => {
  it.each([
    ['Failed to get access_token: {"code":100016,"message":"invalid appid or secret"}', true],
    ['Failed to get access_token: {"message":"invalid appid or secret","code":100016}', true],
    ['Failed to get access_token: {"message": "invalid appid or secret"}', true],
    ['Failed to get access_token: {"code":100017,"message":"other error"}', false],
    ['Failed to get access_token: {"code":1000160,"message":"x"}', false],
    ['Token fetch failed: HTTP 500', false],
    ['Network error getting access_token: timeout', false],
    ['', false],
  ])('classifies %s as invalid credentials: %s', (message, expected) => {
    expect(isInvalidCredentials(message)).toBe(expected);
  });
});

describe('describeDisconnect', () => {
  // reason 列是 WebSocket 的 close reason：这些关闭码通常不带原因，
  // SDK 内部的描述串（banned / rate limited / …）不会出现在事件里
  it.each([
    [4915, '', '机器人已被封禁，请到 QQ 开放平台确认账号状态'],
    [4914, '', '机器人尚未上线，目前只能在沙箱环境使用，请到 QQ 开放平台发布上线'],
    [4004, '', '登录凭证未通过平台验证'],
    [4008, '', '连接过于频繁，约 1 分钟后自动重试'],
    [4009, '', '正在重新连接'],
    [4006, '', '会话已过期，需要重新建立连接'],
    [4007, '', '会话已过期，需要重新建立连接'],
    [4905, '', '平台服务暂时异常（错误码 4905）'],
    [1006, '', '连接已断开'],
    [1006, 'network dropped', '连接已断开：network dropped'],
  ])('maps close %s (%s) to a user-facing reason', (code, reason, expected) => {
    expect(describeDisconnect(code, reason)).toBe(expected);
  });
});
