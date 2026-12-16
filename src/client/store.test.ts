/**
 * 绑定状态存储的行为锚点 —— 引用计数轮询（多表面单一计时器）、
 * gone 双语义（首次端点缺失 = 插件未启用；HMR 窗口 = 保留快照）、
 * recheck 快速收敛窗口、在途请求取消。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBindSnapshot, recheckBindState, subscribeBindStore } from './store.ts';
import { BIND_METHODS, BIND_RPC_ENDPOINT, RPC_ERROR_CODES } from '../shared/rpc-protocol.ts';
import { RpcError, type RpcResultLike } from './rpc.ts';
import type { BotConnectionInfo } from '../shared/bind-protocol.ts';

// 断言失败也保证退订：store 是模块级单例，监听器泄漏会级联污染后续用例
const stops: Array<() => void> = [];
const track = (listener: () => void): (() => void) => {
  const stop = subscribeBindStore(listener);
  stops.push(stop);
  return stop;
};

/** rpcCall 的可控替身：按当前 implementation 应答 */
const rpc = vi.hoisted(() => ({ impl: null as null | ((signal?: AbortSignal) => Promise<RpcResultLike>) }));
vi.mock('./rpc.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./rpc.ts')>();
  return {
    ...actual,
    // 与真实 rpcCall 同语义：ok → 解包 value；!ok → 抛 RpcError
    rpcCall: vi.fn(async (_endpoint: string, _method: string, _payload: unknown, _timeout?: number, signal?: AbortSignal) => {
      const result = rpc.impl === null
        ? { ok: true as const, value: { phase: 'starting' as const } }
        : await rpc.impl(signal);
      if (!result.ok) {
        throw new RpcError(result.error?.code ?? 'qqbot/internal', result.error?.message ?? '请求失败');
      }
      return result.value;
    }),
  };
});
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: () => null, Input: () => null, Modal: () => null,
  Switch: () => null, SegmentedControl: () => null, DisclosureRow: () => null,
}));

const bound = { ok: true, value: { phase: 'bound' as const, appId: 'bot' } };
const notFound = (): Promise<RpcResultLike> =>
  Promise.reject(new RpcError(RPC_ERROR_CODES.routeMissing, '插件未启用或当前版本不支持端内配置', true));

afterEach(() => {
  while (stops.length > 0) stops.pop()!();
  rpc.impl = null;
  vi.clearAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('bind store', () => {
  it('shares one poller across subscribers and stops with the last unsubscribe', async () => {
    vi.useFakeTimers();
    rpc.impl = async () => bound;
    const { rpcCall } = await import('./rpc.ts');

    const first = track(() => {});
    const second = track(() => {});
    await vi.advanceTimersByTimeAsync(0);
    // 两个订阅者只有一个轮询器、一次调用
    expect(rpcCall).toHaveBeenCalledTimes(1);
    expect(rpcCall).toHaveBeenCalledWith(BIND_RPC_ENDPOINT, BIND_METHODS.state, {}, 10_000, expect.any(AbortSignal));

    first();
    await vi.advanceTimersByTimeAsync(10000);
    // bound 且在线（无 connection 字段）按 10s 降频：t=10s 一次
    expect(rpcCall).toHaveBeenCalledTimes(2);

    second();
    await vi.advanceTimersByTimeAsync(120000);
    // 最后一个退订后轮询器停止
    expect(rpcCall).toHaveBeenCalledTimes(2);
    expect(getBindSnapshot()).toEqual({ state: null, gone: false, error: null, offline: false });
  });

  it('clears the old account before remount and does not restore it on a failed first read', async () => {
    vi.useFakeTimers();
    rpc.impl = async () => bound;
    const stop = track(() => {});
    await vi.advanceTimersByTimeAsync(0);
    stop();
    expect(getBindSnapshot()).toEqual({ state: null, gone: false, error: null, offline: false });

    rpc.impl = async () => { throw new Error('network'); };
    track(() => {});
    expect(getBindSnapshot().state).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(getBindSnapshot()).toEqual({ state: null, gone: false, error: 'network', offline: false });

    rpc.impl = async () => ({ ok: true, value: { phase: 'bound', appId: 'new-bot' } });
    recheckBindState();
    await vi.advanceTimersByTimeAsync(0);
    expect(getBindSnapshot().state).toEqual({ phase: 'bound', appId: 'new-bot' });
  });

  it('ignores a late successful response after the last unsubscribe', async () => {
    vi.useFakeTimers();
    let resolve: ((result: RpcResultLike) => void) | undefined;
    rpc.impl = () => new Promise(done => { resolve = done; });
    const stop = track(() => {});
    stop();
    resolve!(bound);
    await vi.advanceTimersByTimeAsync(0);
    expect(getBindSnapshot()).toEqual({ state: null, gone: false, error: null, offline: false });

    rpc.impl = () => notFound();
    track(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(getBindSnapshot().gone).toBe(true);
    expect(getBindSnapshot().state).toBeNull();
  });

  it('treats a first missing endpoint as plugin-not-enabled and a later one as a reload window', async () => {
    vi.useFakeTimers();
    rpc.impl = () => notFound();

    track(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(getBindSnapshot().gone).toBe(true);

    // 端点恢复：recheck 立即重轮询并清除 gone
    rpc.impl = async () => bound;
    recheckBindState();
    await vi.advanceTimersByTimeAsync(0);
    expect(getBindSnapshot().gone).toBe(false);
    expect(getBindSnapshot().state).toEqual({ phase: 'bound', appId: 'bot' });

    // HMR 重载窗口期的端点缺失：保留最后快照，不回退到「插件未启用」终态
    rpc.impl = () => notFound();
    await vi.advanceTimersByTimeAsync(2000);
    const snapshot = getBindSnapshot();
    expect(snapshot.gone).toBe(false);
    expect(snapshot.state).toEqual({ phase: 'bound', appId: 'bot' });
  });

  it('collapses the bound-phase cadence into an urgent window after recheck', async () => {
    vi.useFakeTimers();
    rpc.impl = async () => bound;
    const { rpcCall } = await import('./rpc.ts');

    track(() => {});
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10000);
    expect(rpcCall).toHaveBeenCalledTimes(2);

    // 解绑等动作后 recheck：立即重轮询，收敛窗口内按 2s 快节拍
    recheckBindState();
    await vi.advanceTimersByTimeAsync(1000);
    expect(rpcCall).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(rpcCall).toHaveBeenCalledTimes(4);
  });

  it('polls quickly while the gateway is not online and slows down once online', async () => {
    vi.useFakeTimers();
    let connection: BotConnectionInfo = { state: 'connecting', since: 1 };
    rpc.impl = async () => ({ ok: true, value: { phase: 'bound' as const, appId: 'bot', connection } });
    const { rpcCall } = await import('./rpc.ts');
    const stop = track(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(getBindSnapshot().state).toMatchObject({ connection: { state: 'connecting' } });

    // 连接中按 2s 快节拍
    await vi.advanceTimersByTimeAsync(2000);
    expect(rpcCall).toHaveBeenCalledTimes(2);
    connection = { state: 'connecting', since: 1, attempts: 1, reason: '连接已断开' };
    await vi.advanceTimersByTimeAsync(2000);
    expect(getBindSnapshot().state).toMatchObject({ connection: { state: 'connecting', attempts: 1, reason: '连接已断开' } });

    // 放弃重连（离线）同样是快节拍，尽快反映恢复
    connection = { state: 'disconnected', since: 1, attempts: 2, reason: '机器人已被封禁，请到 QQ 开放平台确认账号状态' };
    await vi.advanceTimersByTimeAsync(2000);
    expect(rpcCall).toHaveBeenCalledTimes(4);

    // 恢复在线后降频到 10s
    connection = { state: 'connected', since: 5, ping: 20 };
    await vi.advanceTimersByTimeAsync(2000);
    expect(getBindSnapshot().state).toMatchObject({ connection: { state: 'connected', ping: 20 } });
    const online = vi.mocked(rpcCall).mock.calls.length;
    await vi.advanceTimersByTimeAsync(9000);
    expect(vi.mocked(rpcCall).mock.calls.length).toBe(online);
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.mocked(rpcCall).mock.calls.length).toBe(online + 1);
    stop();
  });

  it('republishes when only the latency changed so the displayed ping stays current', async () => {
    vi.useFakeTimers();
    let connection: BotConnectionInfo = { state: 'connected', since: 1, ping: 20 };
    rpc.impl = async () => ({ ok: true, value: { phase: 'bound' as const, appId: 'bot', connection } });
    let notified = 0;
    track(() => { notified += 1; });
    await vi.advanceTimersByTimeAsync(0);
    expect(notified).toBe(1);
    const before = getBindSnapshot().state;

    // 状态不变：两次轮询之间保持同一个快照引用
    await vi.advanceTimersByTimeAsync(10_000);
    expect(notified).toBe(1);
    expect(getBindSnapshot().state).toBe(before);

    connection = { ...connection, ping: 25 };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(notified).toBe(2);
    expect(getBindSnapshot().state).toMatchObject({ connection: { ping: 25 } });
  });

  it('refreshes immediately when the page becomes visible again', async () => {
    vi.useFakeTimers();
    const visibilityListeners: Array<() => void> = [];
    const documentStub = {
      hidden: true,
      addEventListener: (_type: string, listener: () => void) => { visibilityListeners.push(listener); },
    };
    vi.stubGlobal('document', documentStub);
    try {
      const connection: BotConnectionInfo = { state: 'connected', since: 1 };
      rpc.impl = async () => ({ ok: true, value: { phase: 'bound' as const, appId: 'bot', connection } });
      const { rpcCall } = await import('./rpc.ts');
      track(() => {});
      // 隐藏期间不请求，只按节拍重排
      await vi.advanceTimersByTimeAsync(0);
      expect(rpcCall).not.toHaveBeenCalled();

      // 切回可见：不等下一个 10s 节拍，立即拉一次
      documentStub.hidden = false;
      visibilityListeners[0]!();
      await vi.advanceTimersByTimeAsync(0);
      expect(rpcCall).toHaveBeenCalledTimes(1);
      expect(getBindSnapshot().state).toMatchObject({ connection: { state: 'connected' } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('flags the snapshot the moment the browser reports an outage, and refreshes on recovery', async () => {
    vi.useFakeTimers();
    const networkListeners = new Map<string, () => void>();
    const navigatorStub = { onLine: true };
    vi.stubGlobal('navigator', navigatorStub);
    vi.stubGlobal('addEventListener', (type: string, listener: () => void) => { networkListeners.set(type, listener); });
    vi.stubGlobal('removeEventListener', (type: string) => { networkListeners.delete(type); });
    try {
      const connection: BotConnectionInfo = { state: 'connected', since: 1 };
      rpc.impl = async () => ({ ok: true, value: { phase: 'bound' as const, appId: 'bot', connection } });
      const { rpcCall } = await import('./rpc.ts');
      let notified = 0;
      track(() => { notified += 1; });
      await vi.advanceTimersByTimeAsync(0);
      expect(getBindSnapshot().offline).toBe(false);
      expect(networkListeners.has('offline')).toBe(true);

      // 断网：SDK 仍报在线（心跳还没超时），快照立即标记，不发请求
      navigatorStub.onLine = false;
      const calls = vi.mocked(rpcCall).mock.calls.length;
      networkListeners.get('offline')!();
      expect(notified).toBe(2);
      expect(getBindSnapshot().offline).toBe(true);
      expect(getBindSnapshot().state).toMatchObject({ connection: { state: 'connected' } });
      expect(vi.mocked(rpcCall).mock.calls.length).toBe(calls);

      // 恢复：不等下一个 10s 节拍，立即拉一次
      navigatorStub.onLine = true;
      networkListeners.get('online')!();
      await vi.advanceTimersByTimeAsync(0);
      expect(getBindSnapshot().offline).toBe(false);
      expect(vi.mocked(rpcCall).mock.calls.length).toBe(calls + 1);

      // 最后一个退订：摘掉监听
      stops.pop()!();
      expect(networkListeners.size).toBe(0);
    } finally {
      while (stops.length > 0) stops.pop()!();
      vi.unstubAllGlobals();
    }
  });

  it('aligns the offline flag with the browser on every poll even without an event', async () => {
    vi.useFakeTimers();
    const navigatorStub = { onLine: true };
    vi.stubGlobal('navigator', navigatorStub);
    try {
      rpc.impl = async () => bound;
      track(() => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(getBindSnapshot().offline).toBe(false);

      navigatorStub.onLine = false;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(getBindSnapshot().offline).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('notifies subscribers on changes and keeps the snapshot identity between them', async () => {
    vi.useFakeTimers();
    let phase: 'starting' | 'bound' = 'starting';
    rpc.impl = async () => ({ ok: true, value: phase === 'starting' ? { phase: 'starting' } : { phase: 'bound', appId: 'bot' } });

    let notified = 0;
    track(() => { notified += 1; });
    await vi.advanceTimersByTimeAsync(0);
    expect(notified).toBe(1);
    const before = getBindSnapshot();
    await vi.advanceTimersByTimeAsync(2000);
    // 相同相位不重复通知，快照引用稳定
    expect(notified).toBe(1);
    expect(getBindSnapshot()).toBe(before);

    phase = 'bound';
    await vi.advanceTimersByTimeAsync(2000);
    expect(notified).toBe(2);
    expect(getBindSnapshot()).not.toBe(before);
    expect(getBindSnapshot().state).toEqual({ phase: 'bound', appId: 'bot' });
  });

  it('aborts the in-flight call on the last unsubscribe, so a remount reads immediately', async () => {
    vi.useFakeTimers();
    const { rpcCall } = await import('./rpc.ts');
    // 挂起型实现：仅当 store abort（signal 触发 rpcCall 内部 AbortError）时结束。
    // 替身直接观察 signal：abort 后以 AbortError reject，模拟真实通道取消。
    rpc.impl = (signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('请求已取消', 'AbortError')));
    });

    const first = track(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(rpcCall).toHaveBeenCalledTimes(1);

    // 最后退订：在途调用被取消（否则新挂载首读要等它落地，挂起时最长 10s）
    first();
    const second = track(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(rpcCall).toHaveBeenCalledTimes(2);
    // 被废弃调用的取消错误不得污染快照
    expect(getBindSnapshot().error).toBeNull();
    second();
  });

  it('aborts the in-flight call on recheck and starts the next poll immediately', async () => {
    vi.useFakeTimers();
    const { rpcCall } = await import('./rpc.ts');
    rpc.impl = (signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('请求已取消', 'AbortError')));
    });

    track(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(rpcCall).toHaveBeenCalledTimes(1);

    recheckBindState();
    await vi.advanceTimersByTimeAsync(0);
    // 旧调用废弃（快速 reject），新轮询立即发起而非等待
    expect(rpcCall).toHaveBeenCalledTimes(2);
    expect(getBindSnapshot().error).toBeNull();
  });
});
