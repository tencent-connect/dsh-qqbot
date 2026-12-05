/**
 * 绑定状态存储 —— 全插件唯一的绑定轮询器（引用计数）。
 *
 * 旧行为：useBindState 以 hook 形态被复制到每个展示位（设置栏目 / 主面板 /
 * 侧栏），最坏同时跑 2-3 份轮询器，且 HMR 窗口期各表面相位可能互相矛盾。
 * 现在：轮询器是模块级单例，首个订阅者启动、最后一个退订停止并清空缓存；
 * 全部表面经同一快照渲染，重挂载从加载态重新读取，不复用旧账号或二维码。
 *
 * 状态机语义自 useBindState 原样平移（404 双语义 / sawRoute / recheck
 * 快速收敛窗口 / 相位节拍），修改须对照 store.test.ts 的行为锚点。
 * 本模块不依赖 react：组件经 useSyncExternalStore 订阅（见 bind-page.ts）。
 */
import { rpcCall, RpcError } from './rpc.ts';
import { BIND_METHODS, BIND_RPC_ENDPOINT } from '../shared/rpc-protocol.ts';
import type { BindStateWire } from '../shared/bind-protocol.ts';

/** 轮询快照（getBindSnapshot 在两次 publish 之间返回同一引用） */
export interface BindSnapshot {
  readonly state: BindStateWire | null;
  readonly gone: boolean;
  readonly error: string | null;
  /** 浏览器报告本机断网：状态点据此立即显示异常，不等 SDK 心跳超时 */
  readonly offline: boolean;
}

/** 活跃轮询间隔（毫秒） / 失败退避 / saving 快轮询 / bound 稳定态降频 */
const ACTIVE_POLL_MS = 2000;
const RETRY_POLL_MS = 3000;
const SAVING_POLL_MS = 500;
/**
 * bound 且网关在线时的降频间隔。状态点是否可信取决于它能多快反映掉线：
 * SDK 的僵尸检测本身要等心跳无应答，这里再叠一个轮询间隔；这是个本地 RPC，
 * 取 10 秒既比原来的 30 秒及时，又比 2 秒节拍省得多。
 */
const BOUND_POLL_MS = 10_000;
/** 网关连接中 / 重连中 / 离线时的节拍：尽快反映恢复 */
const CONNECTION_POLL_MS = 2000;
/** recheck 后的快速收敛窗口：解绑等动作改变的是服务端状态（经 HMR
 * 异步生效），窗口期内强制快轮询直到相位真正变化 */
const URGENT_WINDOW_MS = 15_000;

const listeners = new Set<() => void>();

/** 浏览器是否报告本机断网；没有 navigator（测试 / 非浏览器环境）时视为在线 */
function browserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

let offline = browserOffline();
let snapshot: BindSnapshot = { state: null, gone: false, error: null, offline };

// 轮询器内部状态（仅 listeners 非空时有意义）
let running = false;
let restartAfterFlight = false;
let sawRoute = false;
let urgentUntil = 0;
let generation = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
/** 在途请求的取消器：最后退订 / recheck 废弃请求时 abort，请求落地后清空 */
let controller: AbortController | undefined;

/** 语义相等（wire 各相位字段少，直接逐字段；相等时保留旧引用以稳定快照） */
function sameWire(a: BindStateWire | null, b: BindStateWire | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (a.phase !== b.phase) return false;
  switch (a.phase) {
    case 'waiting': {
      const other = b as Extract<BindStateWire, { phase: 'waiting' }>;
      return a.url === other.url && a.qrSvg === other.qrSvg && a.issuedAt === other.issuedAt;
    }
    case 'failed': {
      const other = b as Extract<BindStateWire, { phase: 'failed' }>;
      return a.reason === other.reason;
    }
    case 'bound': {
      const other = b as Extract<BindStateWire, { phase: 'bound' }>;
      // 连接详情由服务端按固定键序构造，序列化比较即可；延迟每次心跳都会变，变了就要刷新展示
      return a.appId === other.appId && JSON.stringify(a.connection) === JSON.stringify(other.connection);
    }
    default:
      return true;
  }
}

function publish(next: BindStateWire | null, gone: boolean, error: string | null): void {
  const state = sameWire(snapshot.state, next) ? snapshot.state : next;
  if (state === snapshot.state && gone === snapshot.gone && error === snapshot.error && offline === snapshot.offline) return;
  snapshot = { state, gone, error, offline };
  for (const listener of listeners) listener();
}

function intervalFor(state: BindStateWire | null | undefined): number {
  // 旧服务端不带 connection：按在线处理
  const connection = state?.phase === 'bound' ? state.connection?.state : undefined;
  const base = state?.phase === 'saving' ? SAVING_POLL_MS
    : state?.phase === 'bound'
      // 在线时降频；连接中/重连中/离线时快轮询，让状态点及时跟上
      ? (connection === undefined || connection === 'connected' ? BOUND_POLL_MS : CONNECTION_POLL_MS)
      : ACTIVE_POLL_MS;
  return Date.now() < urgentUntil ? Math.min(base, ACTIVE_POLL_MS) : base;
}

function schedule(ms: number): void {
  if (timer !== undefined) clearTimeout(timer);
  timer = setTimeout(() => { void tick(); }, ms);
}

function pageVisible(): boolean {
  return typeof document === 'undefined' || !document.hidden;
}

/** 页面重新可见时立即拉一次：隐藏期间不请求，快照可能已落后一个节拍 */
function onVisibilityChange(): void {
  if (!pageVisible() || listeners.size === 0 || running) return;
  if (timer !== undefined) {
    clearTimeout(timer);
    timer = undefined;
  }
  void tick();
}

let visibilityWatched = false;
function watchVisibility(): void {
  if (visibilityWatched || typeof document === 'undefined') return;
  visibilityWatched = true;
  document.addEventListener('visibilitychange', onVisibilityChange);
}

let networkWatched = false;

/** 断网立即发布；恢复则重置节拍并立即拉一次 */
function onNetworkChange(): void {
  const next = browserOffline();
  if (next === offline) return;
  offline = next;
  if (!next) {
    recheckBindState();
    return;
  }
  publish(snapshot.state, snapshot.gone, snapshot.error);
}

/** 与轮询器同生命周期：首个订阅者挂监听，最后一个退订摘掉 */
function watchNetwork(): void {
  if (networkWatched || typeof globalThis.addEventListener !== 'function') return;
  networkWatched = true;
  globalThis.addEventListener('online', onNetworkChange);
  globalThis.addEventListener('offline', onNetworkChange);
}

function unwatchNetwork(): void {
  if (!networkWatched || typeof globalThis.removeEventListener !== 'function') return;
  networkWatched = false;
  globalThis.removeEventListener('online', onNetworkChange);
  globalThis.removeEventListener('offline', onNetworkChange);
}

async function tick(): Promise<void> {
  if (running || listeners.size === 0) return;
  running = true;
  // 事件之外再对齐一次：后台加载等场景可能收不到事件
  offline = browserOffline();
  const myGeneration = generation;
  const alive = (): boolean => myGeneration === generation && listeners.size > 0;
  try {
    // 页面隐藏时跳过请求，按当前相位节拍重排（避免 hidden 下 2s 空转）
    if (!pageVisible()) {
      schedule(Math.max(intervalFor(snapshot.state), ACTIVE_POLL_MS));
      return;
    }
    const request = new AbortController();
    controller = request;
    const body = await rpcCall<BindStateWire>(BIND_RPC_ENDPOINT, BIND_METHODS.state, {}, 10_000, request.signal);
    if (!alive()) return;
    sawRoute = true;
    publish(body, false, null);
    schedule(intervalFor(body));
    return;
  } catch (cause) {
    if (alive()) {
      const message = cause instanceof Error ? cause.message : '无法获取绑定状态';
      // gone 双语义：从未拿到过端点 = 插件未启用（终态）；
      // 曾经拿到过 = HMR 重载窗口期，保留最后快照等待恢复
      const routeMissing = cause instanceof RpcError && cause.gone;
      publish(snapshot.state, snapshot.gone || (!sawRoute && routeMissing), message);
    }
  } finally {
    controller = undefined;
    running = false;
    // 在飞期间被 recheck/start 取代：接力启动新轮询链（否则链会断）
    if (restartAfterFlight && listeners.size > 0) {
      restartAfterFlight = false;
      void tick();
      return;
    }
  }
  if (alive()) schedule(RETRY_POLL_MS);
}

function startPoller(): void {
  sawRoute = false;
  urgentUntil = 0;
  restartAfterFlight = false;
  // 上一轮请求仍在飞：等它落地后由 finally 接力，避免双计时器
  if (running) {
    restartAfterFlight = true;
    return;
  }
  void tick();
}

function stopPoller(): void {
  generation += 1;
  if (timer !== undefined) {
    clearTimeout(timer);
    timer = undefined;
  }
  // 取消在途请求：否则下一次挂载的首读要等它落地（挂起时最长 10s）
  controller?.abort();
  restartAfterFlight = false;
  sawRoute = false;
  urgentUntil = 0;
  unwatchNetwork();
  publish(null, false, null);
}

/** 订阅绑定状态：首个订阅启动轮询器，最后一个退订停止。 */
export function subscribeBindStore(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    watchVisibility();
    watchNetwork();
    startPoller();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stopPoller();
  };
}

/** 当前快照（引用稳定，直到下一次 publish）。 */
export function getBindSnapshot(): BindSnapshot {
  return snapshot;
}

/**
 * 立即重置轮询节拍：废弃当前计时器，在飞请求作废，进入快速收敛窗口。
 * 解绑/保存凭据等动作后调用，让新相位尽快可见（bound 在线降频下尤其关键）。
 */
export function recheckBindState(): void {
  if (listeners.size === 0) return;
  generation += 1;
  urgentUntil = Date.now() + URGENT_WINDOW_MS;
  publish(snapshot.state, false, null);
  if (running) {
    // 废弃在途请求：abort 使其快速 reject，经 finally 接力立即发起新轮询
    controller?.abort();
    restartAfterFlight = true;
    return;
  }
  if (timer !== undefined) {
    clearTimeout(timer);
    timer = undefined;
  }
  void tick();
}
