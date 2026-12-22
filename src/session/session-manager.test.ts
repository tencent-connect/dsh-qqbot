/**
 * SessionManager.getOrCreate 会话 id 迁移/铸造路径的回归用例
 *
 * - E1：resume 失败只在确认「会话不存在」时才首次创建，其余故障 warn 后向上抛
 * - E2：0.5.x 确定性 id 不进入新建路径；同 key 并发 getOrCreate 合并为一次
 * - E3 连带：prefs 损坏导致映射丢失时必须留下可见日志
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { ConfigSchema, type ImQQBotConfig } from '../config.ts';
import type { Logger, ReplyTarget } from '../types.ts';
import type { DshAgent, DshAgentHandle, DshAgentRegistry } from './types.ts';
import type { ModelSelectionLike } from './types.ts';
import type { ModelRoute } from '../model/types.ts';

const env = vi.hoisted(() => ({ home: '' }));

vi.mock('../shared/dirs.ts', () => ({
  get PLUGIN_HOME() { return env.home; },
  resolveAgentCwd: (cwd: string | undefined) => cwd || `${env.home}/workspace`,
}));

const { SessionManager } = await import('./session-manager.ts');
const { PrefsStore } = await import('../model/prefs-store.ts');
const { legacyDerivedSessionId } = await import('./session-id.ts');

const APP_ID = 'app1';
const PEER = 'user1';
const KEY = `qqbot:${APP_ID}:c2c:${PEER}`;
const LEGACY_ID = legacyDerivedSessionId(KEY);
const MINTED = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REPLY: ReplyTarget = { scope: 'c2c', targetId: PEER, msgId: 'm1' };

/** agents.resume 对不存在会话的报错 */
const notFound = (id: string): Error =>
  Object.assign(new Error(`session "${id}" not found`), { name: 'SessionPersistenceNotFoundError' });
/** 非「不存在」类失败：日志损坏 / 后端 IO / 同 id 未释放等 */
const corrupt = (id: string): Error => new Error(`EIO: corrupt session log for "${id}"`);

/** 宿主写句柄被占用（SessionAlreadyOwnedError 的形态） */
const owned = (id: string): Error => Object.assign(
  new Error(`session "${id}" is already owned by an active write handle`),
  { name: 'SessionAlreadyOwnedError' },
);

/**
 * 宿主 persistence 替身。
 *
 * 签名对齐宿主 `SessionPersistence.stat`：会话不存在返回 `undefined`（不抛），
 * 存在则返回快照。替身必须跟真实契约一致——此前替身带了宿主根本没有的
 * `load()`，用例全绿但线上直接 TypeError。
 */
function persistenceCtx(stat: (id: string) => Promise<{ header?: { agentPreset?: string } } | undefined>): Context {
  return {
    get: (name: string) => (name === 'sessionPersistence' ? { stat } : undefined),
    on: vi.fn(),
  } as unknown as Context;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeAgent(id: string): DshAgent {
  return {
    id,
    ctx: {} as Context,
    status: 'idle',
    session: { id, snapshotEvents: () => [] },
    cancel: vi.fn(),
    followup: vi.fn(),
    steer: vi.fn(),
    whenIdle: vi.fn(async () => {}),
    runMaintenance: vi.fn(async (task: (signal: AbortSignal) => Promise<unknown>) => task(new AbortController().signal)),
    model: { select: vi.fn(), current: vi.fn(() => undefined) },
  } as unknown as DshAgent;
}

function fakeHandle(id: string): DshAgentHandle {
  return { agent: fakeAgent(id), dispose: vi.fn(async () => {}) };
}

type ResumeImpl = (options: { resumeSessionId: string }) => Promise<DshAgentHandle>;

function createRegistry(resumeImpl: ResumeImpl) {
  const handles: DshAgentHandle[] = [];
  const registry = {
    get: vi.fn(() => undefined),
    resume: vi.fn(resumeImpl),
    create: vi.fn(async (options: { sessionId: string }) => {
      const handle = fakeHandle(options.sessionId);
      handles.push(handle);
      return handle;
    }),
  };
  return { registry, handles };
}

function createLogger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
}

/** 所有日志调用参数拼接（断言某错误是否被记录） */
function allLogText(logger: Logger): string {
  return (['info', 'warn', 'error', 'debug'] as const)
    .flatMap((level) => vi.mocked(logger[level]).mock.calls.flat())
    .map(String)
    .join('\n');
}

const managers: Array<InstanceType<typeof SessionManager>> = [];

/** 无任何宿主服务的 ctx（无 sessionPersistence，存在性无法求证） */
function emptyCtx(): Context {
  return { get: () => undefined, on: vi.fn() } as unknown as Context;
}

/** 默认替身：磁盘上没有任何会话（stat 一律 undefined） */
function absentCtx(): Context {
  return persistenceCtx(async () => undefined);
}

/** 替身：指定 id 的会话在盘上 */
function onDiskCtx(...ids: string[]): Context {
  return persistenceCtx(async (id) => (ids.includes(id) ? { header: {} } : undefined));
}

function createManagerWithCtx(
  registry: Pick<DshAgentRegistry, 'get' | 'resume' | 'create'>,
  ctx: Context,
  logger: Logger = createLogger(),
  sessionIdleTimeout = 0,
) {
  const config = ConfigSchema({
    appId: APP_ID,
    appSecret: 'secret',
    provider: 'p',
    model: 'm',
    cwd: join(env.home, 'workspace'),
    sessionIdleTimeout,
  } as ImQQBotConfig);
  const manager = new SessionManager(ctx, registry as DshAgentRegistry, config, logger);
  managers.push(manager);
  return manager;
}

function createManager(registry: Pick<DshAgentRegistry, 'get' | 'resume' | 'create'>, logger: Logger = createLogger()) {
  return createManagerWithCtx(registry, absentCtx(), logger);
}

/** 模拟重启后读盘：prefs 中记录的 sessionId */
function persistedId(): string | undefined {
  return new PrefsStore().getSessionId(KEY);
}

function createdIds(registry: { create: { mock: { calls: Array<[{ sessionId: string }]> } } }): string[] {
  return registry.create.mock.calls.map(([options]) => String(options.sessionId));
}

beforeEach(() => {
  env.home = mkdtempSync(join(tmpdir(), 'im-qqbot-session-'));
  mkdirSync(join(env.home, 'workspace'), { recursive: true });
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.disposeAll()));
  rmSync(env.home, { recursive: true, force: true });
});

describe('deliveryAddress', () => {
  it('内存里没有会话时，只按 prefs 返回 QQ 地址，不唤醒 agent', () => {
    const sessionId = 'session-live';
    new PrefsStore().setSessionId(KEY, sessionId);
    const { registry } = createRegistry(async () => { throw new Error('should not resume'); });

    const address = createManager(registry).deliveryAddress(sessionId);

    expect(address).toEqual({ scope: 'c2c', targetId: PEER });
    expect(registry.resume).not.toHaveBeenCalled();
    expect(registry.create).not.toHaveBeenCalled();
    expect(registry.get).not.toHaveBeenCalled();
  });

  it('未知 session 返回 undefined', () => {
    const { registry } = createRegistry(async () => { throw new Error('should not resume'); });

    expect(createManager(registry).deliveryAddress('session-dead')).toBeUndefined();
    expect(registry.resume).not.toHaveBeenCalled();
    expect(registry.create).not.toHaveBeenCalled();
  });

  it('对端已经换成另一条活会话时，不为旧 id 返回地址', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManager(registry);
    const live = await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    new PrefsStore().setSessionId(KEY, 'session-old');

    expect(manager.deliveryAddress('session-old')).toBeUndefined();
    expect(manager.deliveryAddress(live.sessionId)).toEqual(REPLY);
  });
});

describe('getOrCreate — 对照组（迁移主路径行为正确）', () => {
  it('全新用户：legacy 不存在 → 铸造 session- 前缀 id 创建并落盘', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });

    const record = await createManager(registry).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(registry.resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: LEGACY_ID }));
    expect(record.sessionId).toMatch(MINTED);
    expect(createdIds(registry)).toEqual([record.sessionId]);
    expect(persistedId()).toBe(record.sessionId);
  });

  it('0.5.x 老用户：legacy 会话 resume 成功 → 沿用并落盘，不创建', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));

    const record = await createManager(registry).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(record.sessionId).toBe(LEGACY_ID);
    expect(registry.create).not.toHaveBeenCalled();
    expect(persistedId()).toBe(LEGACY_ID);
  });

  it('prefs 已记录：resume 该 id 成功 → 不再探测 legacy', async () => {
    new PrefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));

    const record = await createManager(registry).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(record.sessionId).toBe('session-current');
    expect(registry.resume).toHaveBeenCalledTimes(1);
    expect(registry.create).not.toHaveBeenCalled();
  });

  it('session 当初的 preset 锁定：优先 header.agentPreset，而非当前 effective preset', async () => {
    const prefs = new PrefsStore();
    prefs.setSessionId(KEY, 'session-current');
    prefs.setPreset(KEY, 'current-preset'); // 当前 effective 已被 /preset 换过
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const presets = {
      resolve: vi.fn(async (id?: string) => ({ id: id ?? 'default' })),
      mount: vi.fn(async () => {}),
      list: vi.fn(async () => []),
    };
    const ctx = {
      get: (name: string) => {
        if (name === 'sessionPersistence') {
          return { stat: async (id: string) => (id === 'session-current' ? { header: { agentPreset: 'locked-preset' } } : undefined) };
        }
        return name === 'agentPresets' ? presets : undefined;
      },
      on: vi.fn(),
    } as unknown as Context;

    const record = await createManagerWithCtx(registry, ctx).getOrCreate('c2c', PEER, PEER, REPLY);

    // 此前 header 读取一直失败（调用了宿主没有的 load），preset 锁定语义实际失效
    expect(presets.resolve).toHaveBeenCalledWith('locked-preset');
    expect(record.agentPreset).toBe('locked-preset');
  });
});

describe('getOrCreate — E1 resume 失败按会话是否存在分流', () => {
  it('E1-1 会话在盘上但 resume 失败 → 不创建，错误记录后向上抛', async () => {
    new PrefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw corrupt(resumeSessionId); });
    const logger = createLogger();
    // 宿主自身（agent-loop restoreOrCreateConfigured）只在确认磁盘不存在时才 create
    const manager = createManagerWithCtx(registry, onDiskCtx('session-current'), logger);

    await expect(manager.getOrCreate('c2c', PEER, PEER, REPLY)).rejects.toThrow(/EIO/);

    expect(registry.create).not.toHaveBeenCalled();
    expect(persistedId()).toBe('session-current'); // 映射不被改写，故障恢复后仍指向原会话
    expect(allLogText(logger)).toContain('EIO');
  });

  it('E1-2 0.5.x 老会话在盘上但 resume 遇瞬时错误 → 不弃用，故障恢复后仍能恢复', async () => {
    const first = createRegistry(async ({ resumeSessionId }) => { throw corrupt(resumeSessionId); });

    await expect(
      createManagerWithCtx(first.registry, onDiskCtx(LEGACY_ID)).getOrCreate('c2c', PEER, PEER, REPLY),
    ).rejects.toThrow(/EIO/);
    expect(first.registry.create).not.toHaveBeenCalled();
    expect(persistedId()).toBeUndefined();

    // 重启：瞬时故障已恢复，legacy 会话正常 resume
    const second = createRegistry(async ({ resumeSessionId }) => {
      if (resumeSessionId === LEGACY_ID) return fakeHandle(resumeSessionId);
      throw notFound(resumeSessionId);
    });
    const record = await createManager(second.registry).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(record.sessionId).toBe(LEGACY_ID); // 老会话历史仍可恢复
    expect(persistedId()).toBe(LEGACY_ID);
  });

  it('E1-3 存在性求证本身失败（持久化后端故障）→ 按存在处理，不重建', async () => {
    new PrefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const logger = createLogger();
    const flaky = persistenceCtx(async () => { throw new Error('EIO: persistence backend unavailable'); });

    await expect(
      createManagerWithCtx(registry, flaky, logger).getOrCreate('c2c', PEER, PEER, REPLY),
    ).rejects.toThrow(/not found/); // 向上抛原 resume 错误，而非求证错误
    expect(registry.create).not.toHaveBeenCalled();
    expect(allLogText(logger)).toContain('existence unknown');
  });

  it('E1-4 确认磁盘无此会话 → 即使 resume 报的是 IO 错误也允许首次创建', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw corrupt(resumeSessionId); });

    const record = await createManager(registry).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(record.sessionId).toMatch(MINTED);
    expect(createdIds(registry)).toEqual([record.sessionId]);
  });

  it('E1-5 宿主无 sessionPersistence.stat → 无求证手段，按 resume 结果创建并留痕', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const logger = createLogger();

    const record = await createManagerWithCtx(registry, emptyCtx(), logger).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(record.sessionId).toMatch(MINTED);
    expect(createdIds(registry)).toEqual([record.sessionId]);
    expect(allLogText(logger)).toContain('host lacks sessionPersistence.stat');
  });

  it('E1-6 宿主 persistence 形态不含 stat → 不卡住全新会话的创建', async () => {
    // 回归：此前按不存在的 load() 求证，TypeError 被当成「后端故障」→ 拒绝创建，
    // 全新用户的第一条消息直接收到「处理消息时出现异常」
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const legacyShape = {
      get: (name: string) => (name === 'sessionPersistence' ? { open: async () => ({}) } : undefined),
      on: vi.fn(),
    } as unknown as Context;

    const record = await createManagerWithCtx(registry, legacyShape).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(record.sessionId).toMatch(MINTED);
    expect(createdIds(registry)).toEqual([record.sessionId]);
  });
});

describe('getOrCreate — E2 确定性 id 不进入新建路径', () => {
  it('E2-1 resume(legacy) 期间 /new 写入新 id → 采用 prefs 最新 id 新建，内存与 prefs 一致', async () => {
    const pending = deferred<DshAgentHandle>();
    const { registry } = createRegistry(() => pending.promise);
    const manager = createManager(registry);

    const creating = manager.getOrCreate('c2c', PEER, PEER, REPLY);
    await vi.waitFor(() => expect(registry.resume).toHaveBeenCalled());
    await manager.remove('c2c', PEER); // /new：同步把 prefs 写为新铸 id
    pending.reject(notFound(LEGACY_ID));
    const record = await creating;

    expect(record.sessionId).toMatch(MINTED);
    expect(record.sessionId).not.toBe(LEGACY_ID);
    expect(createdIds(registry)).toEqual([record.sessionId]);
    expect(persistedId()).toBe(record.sessionId); // 重启后仍是同一会话
  });

  it('E2-2 /compact 拉起与普通消息并发 getOrCreate → singleflight 合并为一次 resume/create，无 agent 泄漏', async () => {
    const resumes: Array<Deferred<DshAgentHandle>> = [];
    const { registry, handles } = createRegistry(() => {
      const d = deferred<DshAgentHandle>();
      resumes.push(d);
      return d.promise;
    });
    const manager = createManager(registry);

    // /compact 走 slashCommand（在 concurrencyGuard 之前），与普通消息不串行
    const compacting = manager.compact('c2c', PEER, { senderId: PEER, replyTarget: REPLY });
    const messaging = manager.getOrCreate('c2c', PEER, PEER, REPLY);
    await vi.waitFor(() => expect(resumes).toHaveLength(1));
    for (const d of resumes) d.reject(notFound(LEGACY_ID));
    const [, record] = await Promise.all([compacting, messaging]);

    expect(resumes).toHaveLength(1);
    expect(createdIds(registry)).toEqual([record.sessionId]);
    expect(record.sessionId).toMatch(MINTED);
    expect(handles).toHaveLength(1); // 不再产生无人回收的多余 agent
    expect(manager.getSessionRecord('c2c', PEER)?.handle).toBe(handles[0]);
  });

  it('E2-3 singleflight 失败时两个调用方都收到同一错误，且不残留在途记录', async () => {
    new PrefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw corrupt(resumeSessionId); });
    // 会话在盘上 → resume 失败不重建，整次调用以失败告终
    const manager = createManagerWithCtx(registry, onDiskCtx('session-current'));

    const first = manager.getOrCreate('c2c', PEER, PEER, REPLY);
    const second = manager.getOrCreate('c2c', PEER, PEER, REPLY);

    await expect(first).rejects.toThrow(/EIO/);
    await expect(second).rejects.toThrow(/EIO/);
    expect(registry.resume).toHaveBeenCalledTimes(1);

    // 在途记录已清理：下一次调用重新发起 resume
    await expect(manager.getOrCreate('c2c', PEER, PEER, REPLY)).rejects.toThrow(/EIO/);
    expect(registry.resume).toHaveBeenCalledTimes(2);
  });
});

describe('getOrCreate — E3 连带（prefs 损坏导致映射丢失）', () => {
  it('E3-4 prefs 文件损坏 → 回落 legacy 探测，且映射丢失留下可见日志', async () => {
    writeFileSync(join(env.home, 'model-prefs.json'), `{"overrides":{},"sessionIds":{"${KEY}":"session-cur`, 'utf8');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const logger = createLogger();

    const record = await createManager(registry, logger).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(registry.resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: LEGACY_ID }));
    expect(record.sessionId).toBe(LEGACY_ID);
    expect(allLogText(logger)).toMatch(/model-prefs\.json/); // 不再静默
  });
});

describe('getOrCreate — 会话创建/恢复后挂载到对应工作区', () => {
  /** 带 workspaceRegistry 的 ctx（sessionPersistence 缺省为「磁盘无会话」） */
  function workspaceCtx(workspaceRegistry: unknown): Context {
    return {
      get: (name: string) => {
        if (name === 'sessionPersistence') return { stat: async () => undefined };
        if (name === 'workspaceRegistry') return workspaceRegistry;
        return undefined;
      },
      on: vi.fn(),
    } as unknown as Context;
  }

  it('创建会话后用 workspaceDir() 挂载（cwd 与 meta.cwd 同源，避免 attachSession 校验失败）', async () => {
    const ws = { path: join(env.home, 'workspace'), attachSession: vi.fn().mockResolvedValue(undefined) };
    const workspaceRegistry = { create: vi.fn().mockResolvedValue(ws) };
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManagerWithCtx(registry, workspaceCtx(workspaceRegistry));

    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    // attach 是 fire-and-forget，等待其落到工作区
    await vi.waitFor(() => expect(ws.attachSession).toHaveBeenCalledWith(record.sessionId));
    // 关键回归：cwd 必须等于 meta.cwd（resolveAgentCwd(config.cwd)），而非 process.cwd()
    expect(workspaceRegistry.create).toHaveBeenCalledWith(join(env.home, 'workspace'), 'QQBot');
  });

  it('恢复会话时同样挂载（升级后老会话在下一次创建记录时补挂）', async () => {
    new PrefsStore().setSessionId(KEY, 'session-current');
    const ws = { path: join(env.home, 'workspace'), attachSession: vi.fn().mockResolvedValue(undefined) };
    const workspaceRegistry = { create: vi.fn().mockResolvedValue(ws) };
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, workspaceCtx(workspaceRegistry));

    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    expect(record.sessionId).toBe('session-current');
    await vi.waitFor(() => expect(ws.attachSession).toHaveBeenCalledWith('session-current'));
    expect(workspaceRegistry.create).toHaveBeenCalledWith(join(env.home, 'workspace'), 'QQBot');
  });

  it('换模型：宿主支持时在原会话上原地切换，不新建会话', async () => {
    const ws = { path: join(env.home, 'workspace'), attachSession: vi.fn().mockResolvedValue(undefined) };
    const workspaceRegistry = { create: vi.fn().mockResolvedValue(ws) };
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManagerWithCtx(registry, workspaceCtx(workspaceRegistry));

    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    const sessionId = record.sessionId;

    const outcome = await manager.setModelOverride('c2c', PEER, { provider: 'p2', model: 'm2' });

    expect(outcome).toEqual({ kind: 'in-place' });
    // 会话 id 不变：桌面端侧边栏里仍是同一个会话，其模型显示随会话记录更新
    expect(record.sessionId).toBe(sessionId);
    expect(record.agent.model?.select).toHaveBeenCalledWith({ provider: 'p2', model: 'm2' });
    expect(registry.create).toHaveBeenCalledTimes(1);
    expect(ws.attachSession).toHaveBeenCalledTimes(1);
  });

  /** 让 create 产出的 agent 不带 model.select，模拟不支持原地切换的老宿主 */
  function withoutModelSelect(registry: ReturnType<typeof createRegistry>['registry']): void {
    registry.create.mockImplementation(async (options: { sessionId: string }) => {
      const handle = fakeHandle(options.sessionId);
      delete (handle.agent as unknown as { model?: unknown }).model;
      return handle;
    });
  }

  /** 已有一轮完成的对话：fork 需要找到 turn/end 才会重建，否则降级为 dispose
   *（事件形态对齐宿主 SessionEventMap：真实 buildForkSeed 会读 data.turn） */
  function withCompletedTurn(record: { agent: DshAgent }): void {
    (record.agent.session as unknown as { snapshotEvents: () => unknown[] }).snapshotEvents = () => [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
  }

  it('老宿主没有 model.select：降级为 fork 重建，子会话同样挂载（否则落到侧边栏「未分组」）', async () => {
    const ws = { path: join(env.home, 'workspace'), attachSession: vi.fn().mockResolvedValue(undefined) };
    const workspaceRegistry = { create: vi.fn().mockResolvedValue(ws) };
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    withoutModelSelect(registry);
    const manager = createManagerWithCtx(registry, workspaceCtx(workspaceRegistry));

    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    const parentId = record.sessionId;
    withCompletedTurn(record);

    const outcome = await manager.setModelOverride('c2c', PEER, { provider: 'p2', model: 'm2' });

    expect(record.sessionId).not.toBe(parentId);
    expect(createdIds(registry)).toContain(record.sessionId);
    await vi.waitFor(() => expect(ws.attachSession).toHaveBeenCalledWith(record.sessionId));
    // 老宿主的子会话同样没有 model.select：新模型未能写进会话记录，调用方需据此如实回复
    expect(outcome).toEqual({ kind: 'unrecorded' });
    expect(workspaceRegistry.create).toHaveBeenCalledWith(join(env.home, 'workspace'), 'QQBot');
  });

  it('原地切换写入失败：同样降级为 fork 重建', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManager(registry);
    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    const parentId = record.sessionId;
    withCompletedTurn(record);
    // 只有原会话的 select 失败；fork 出的子会话继承父会话的旧模型记录，必须由新会话自己写入
    vi.mocked(record.agent.model!.select).mockImplementation(() => { throw new Error('boom'); });

    const outcome = await manager.setModelOverride('c2c', PEER, { provider: 'p2', model: 'm2' });

    expect(outcome).toEqual({ kind: 'fork' });
    expect(record.sessionId).not.toBe(parentId);
    expect(createdIds(registry)).toContain(record.sessionId);
    expect(record.agent.model?.select).toHaveBeenCalledTimes(1);
    expect(record.agent.model?.select).toHaveBeenCalledWith({ provider: 'p2', model: 'm2' });
  });

  it('降级 fork 时没有已完成的轮次：释放当前会话，下一条消息重建', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    withoutModelSelect(registry);
    const manager = createManagerWithCtx(registry, workspaceCtx({ create: vi.fn().mockResolvedValue({ path: join(env.home, 'workspace'), attachSession: vi.fn() }) }));
    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    const oldAgent = record.agent;

    const outcome = await manager.setModelOverride('c2c', PEER, { provider: 'p2', model: 'm2' });

    expect(outcome).toEqual({ kind: 'reset' });
    expect(oldAgent.cancel).toHaveBeenCalled();
    await expect(manager.getOrCreate('c2c', PEER, PEER, REPLY)).resolves.not.toBe(record);
  });
});

describe('QQ prompt 注册生命周期（per-agent 安装 / 释放 / live 复用重装）', () => {
  /**
   * 带 systemPrompt 替身的 agent：section/context 注册进 Map，disposer 从 Map 删除，
   * 用于观察 QQ prompt sections/contexts 的安装与释放。
   */
  function promptAgent(id: string, opts: { failSection?: boolean } = {}) {
    const sections = new Map<string, { name: string }>();
    const contexts = new Map<string, { name: string }>();
    const service = {
      section: (s: { name: string }) => {
        if (opts.failSection) throw new Error('boom: section registration rejected');
        sections.set(s.name, s);
        return () => { sections.delete(s.name); };
      },
      context: (c: { name: string }) => {
        contexts.set(c.name, c);
        return () => { contexts.delete(c.name); };
      },
    };
    const agent = {
      ...fakeAgent(id),
      ctx: { get: (name: string) => (name === 'systemPrompt' ? service : undefined) },
    } as unknown as DshAgent;
    return { agent, sections, contexts };
  }

  /** registry：create 产出带 prompt 替身的 agent，并让后续 get() 能复用它（live 路径） */
  function promptRegistry(opts: { failSection?: boolean } = {}) {
    let live: DshAgent | undefined;
    const created: Array<{ agent: DshAgent; sections: Map<string, unknown>; contexts: Map<string, unknown> }> = [];
    const registry = {
      get: vi.fn(() => live),
      resume: vi.fn(async ({ resumeSessionId }: { resumeSessionId: string }) => { throw notFound(resumeSessionId); }),
      create: vi.fn(async (options: { sessionId: string }) => {
        const { agent, sections, contexts } = promptAgent(options.sessionId, opts);
        created.push({ agent, sections, contexts });
        live = agent;
        return { agent, dispose: vi.fn(async () => {}) } as DshAgentHandle;
      }),
    };
    return { registry, created };
  }

  it('会话建立即注册 4 个 section + 2 个 context；remove() 全部释放', async () => {
    const { registry, created } = promptRegistry();
    const manager = createManager(registry);

    await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    expect(created).toHaveLength(1);
    expect([...created[0].sections.keys()].sort()).toEqual(['qqbot:extra', 'qqbot:persona', 'qqbot:rules']);
    expect([...created[0].contexts.keys()].sort()).toEqual(['qqbot:background', 'qqbot:turn-meta']);

    await manager.remove('c2c', PEER);
    expect(created[0].sections.size).toBe(0);
    expect(created[0].contexts.size).toBe(0);
  });

  it('extra section 惰性读取 config：改 directPrompt 即时生效，无需重装', async () => {
    const { registry, created } = promptRegistry();
    const config = ConfigSchema({
      appId: APP_ID, appSecret: 'secret', provider: 'p', model: 'm',
      cwd: join(env.home, 'workspace'), sessionIdleTimeout: 0,
      groupPrompt: 'OLD_GROUP', directPrompt: 'OLD_DIRECT',
    } as ImQQBotConfig);
    const manager = new SessionManager(absentCtx(), registry as unknown as DshAgentRegistry, config, createLogger());
    managers.push(manager);

    await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    const extra = created[0].sections.get('qqbot:extra') as { text: () => string };
    expect(extra.text()).toBe('OLD_DIRECT'); // c2c 会话读 directPrompt

    config.directPrompt = 'NEW_DIRECT'; // 热更新配置（Schema 代理可写）
    expect(extra.text()).toBe('NEW_DIRECT');
  });

  it('live 复用：释放后的 agent 再次被 get() 命中时重新安装 prompt（WeakSet 实现下会永久丢失）', async () => {
    const { registry, created } = promptRegistry();
    const manager = createManager(registry);

    // 第一次建立：create 产出 agent A 并注册 prompt
    await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    const agent = created[0].agent;

    // 回收（releasePrompt 释放注册，但 registry 中 agent A 仍存活——宿主未必同步销毁）
    await manager.remove('c2c', PEER);
    expect(created[0].sections.size).toBe(0);

    // 第二次 getOrCreate：prefs 指向 remove 时铸造的新 id，registry.get 命中 A → live 复用
    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    expect(record.agent).toBe(agent);
    expect(registry.create).toHaveBeenCalledTimes(1); // 未重建 agent，纯复用
    // 关键回归：prompt 必须重新注册，而不是因"已安装"标记被跳过
    expect(created[0].sections.size).toBe(3);
    expect(created[0].contexts.size).toBe(2);
  });

  it('disposeAll 同样释放 prompt 注册项', async () => {
    const { registry, created } = promptRegistry();
    const manager = createManager(registry);
    await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    await manager.disposeAll();
    expect(created[0].sections.size).toBe(0);
    expect(created[0].contexts.size).toBe(0);
  });

  it('注册失败 fail-soft：会话仍可用，warn 留痕，下次同 agent 重试', async () => {
    const { registry, created } = promptRegistry({ failSection: true });
    const logger = createLogger();
    const manager = createManagerWithCtx(registry, absentCtx(), logger);

    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    expect(record.agent).toBeDefined(); // 安装失败不阻断会话建立
    expect(allLogText(logger)).toContain('qq prompt install failed');

    // 失败不入表：同 agent 再次触发安装时重试（此处模拟再次 remove→复用）
    expect(manager.remove('c2c', PEER)).resolves.toBeUndefined();
    expect(created[0].sections.size).toBe(0);
  });
});

describe('recordModelOverride（#150）', () => {
  const OVERRIDE = { provider: 'p2', model: 'm2' };
  const noSession = async ({ resumeSessionId }: { resumeSessionId: string }): Promise<DshAgentHandle> => {
    throw notFound(resumeSessionId);
  };

  it('没有 /model 偏好时不往会话记录里写模型', async () => {
    const { registry } = createRegistry(noSession);
    const record = await createManager(registry).getOrCreate('c2c', PEER, PEER, REPLY);
    expect(record.agent.model?.select).not.toHaveBeenCalled();
  });

  it('新建会话：/model 偏好写进会话记录', async () => {
    const { registry } = createRegistry(noSession);
    const manager = createManager(registry);
    // 先在没有活跃会话时保存偏好，之后再打开会话
    expect(await manager.setModelOverride('c2c', PEER, OVERRIDE)).toEqual({ kind: 'deferred' });

    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    // 真实宿主下 current() 此时返回的是 agentOptions 回退值而非会话记录，不能据此跳过写入
    expect(record.agent.model?.select).toHaveBeenCalledTimes(1);
    expect(record.agent.model?.select).toHaveBeenCalledWith(OVERRIDE);
  });

  it('插件重启后恢复已有会话：重新把 /model 偏好写进会话记录', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    // 上一次运行留下的状态：对话有 /model 偏好，且会话 id 已落盘
    await createManager(registry).setModelOverride('c2c', PEER, OVERRIDE);
    new PrefsStore().setSessionId(KEY, 'session-current');

    const record = await createManager(registry).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(registry.create).not.toHaveBeenCalled();
    expect(record.agent.model?.select).toHaveBeenCalledWith(OVERRIDE);
  });

  /** 恢复一个「已记录模型选择」的会话：resume 产出的 agent 的 current() 返回该记录 */
  async function resumeRecording(registry: ReturnType<typeof createRegistry>['registry'], recorded: ModelSelectionLike | undefined, route: ModelRoute) {
    registry.resume.mockImplementation(async ({ resumeSessionId }: { resumeSessionId: string }) => {
      const handle = fakeHandle(resumeSessionId);
      vi.mocked(handle.agent.model!.current!).mockReturnValue(recorded);
      return handle;
    });
    await createManager(registry).setModelOverride('c2c', PEER, route);
    new PrefsStore().setSessionId(KEY, 'session-current');
    const record = await createManager(registry).getOrCreate('c2c', PEER, PEER, REPLY);
    return vi.mocked(record.agent.model!.select);
  }

  it('恢复会话时沿用会话记录里的推理强度，不把它重置为默认值', async () => {
    // 用户曾在桌面端把该会话的推理强度设为 high；/model 偏好只指定了模型
    const select = await resumeRecording(createRegistry(noSession).registry,
      { provider: 'p2', model: 'm2', reasoningEffort: 'high' }, OVERRIDE);

    expect(select).toHaveBeenCalledWith({ provider: 'p2', model: 'm2', reasoningEffort: 'high' });
  });

  it('偏好指定了推理强度，或会话记录的是另一个模型时，不沿用记录里的推理强度', async () => {
    const explicit = await resumeRecording(createRegistry(noSession).registry,
      { provider: 'p2', model: 'm2', reasoningEffort: 'high' }, { ...OVERRIDE, reasoningEffort: 'low' });
    expect(explicit).toHaveBeenCalledWith({ provider: 'p2', model: 'm2', reasoningEffort: 'low' });

    const otherModel = await resumeRecording(createRegistry(noSession).registry,
      { provider: 'p1', model: 'm1', reasoningEffort: 'high' }, OVERRIDE);
    expect(otherModel).toHaveBeenCalledWith(OVERRIDE);
  });

  it('写入失败不影响会话建立，只记一条告警', async () => {
    const { registry } = createRegistry(noSession);
    const logger = createLogger();
    const manager = createManager(registry, logger);
    manager.setModelOverride('c2c', PEER, OVERRIDE);
    registry.create.mockImplementationOnce(async (options: { sessionId: string }) => {
      const handle = fakeHandle(options.sessionId);
      vi.mocked(handle.agent.model!.select).mockImplementation(() => { throw new Error('boom'); });
      return handle;
    });

    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    expect(record.agent).toBeDefined();
    expect(allLogText(logger)).toContain('failed to record model override');
  });
});

describe('getOrCreate — 归档会话', () => {
  /** 带归档集合的 ctx；archived 用可变数组，模拟宿主 UI 随时归档/取消归档 */
  function archivedCtx(archived: string[]): Context {
    return {
      get: (name: string) => {
        if (name === 'sessionPersistence') return { stat: async () => ({ header: {} }) };
        if (name === 'workspaceRegistry') return { create: async () => ({}), archivedSessionIds: archived };
        return undefined;
      },
      on: vi.fn(),
    } as unknown as Context;
  }

  it('已归档：不 resume、不 create，抛 session-archived 交给入站层提示', async () => {
    // 归档门禁在 agent/pre-step 就拒绝，followup 不会跑出任何回合；
    // 与其让用户等一个永远不来的回复，不如在投递前就失败。
    const sessionId = 'session-archived';
    new PrefsStore().setSessionId(KEY, sessionId);
    const { registry } = createRegistry(async () => { throw new Error('should not resume'); });
    const manager = createManagerWithCtx(registry, archivedCtx([sessionId]));

    await expect(manager.getOrCreate('c2c', PEER, PEER, REPLY))
      .rejects.toMatchObject({ code: 'session-archived' });
    expect(registry.resume).not.toHaveBeenCalled();
    expect(registry.create).not.toHaveBeenCalled();
  });

  it('已开着的会话被归档后再发消息：同样拦在投递前', async () => {
    const archived: string[] = [];
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, archivedCtx(archived));

    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    archived.push(record.sessionId);

    await expect(manager.getOrCreate('c2c', PEER, PEER, REPLY))
      .rejects.toMatchObject({ code: 'session-archived' });
  });

  it('未归档时照常恢复（存档的是别的会话不影响）', async () => {
    new PrefsStore().setSessionId(KEY, 'session-live');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, archivedCtx(['session-other']));

    await expect(manager.getOrCreate('c2c', PEER, PEER, REPLY))
      .resolves.toMatchObject({ sessionId: 'session-live' });
  });
});

describe('shouldNotifyFailure — 失败提示去重', () => {
  it('同一原因在窗口内只提示一次，换了原因会重新提示', () => {
    const manager = createManager(createRegistry(async () => fakeHandle('s')).registry);

    expect(manager.shouldNotifyFailure('c2c', PEER, 'session-archived')).toBe(true);
    expect(manager.shouldNotifyFailure('c2c', PEER, 'session-archived')).toBe(false);
    expect(manager.shouldNotifyFailure('c2c', PEER, 'session-busy')).toBe(true);
  });

  it('窗口过后同一原因会再次提示', () => {
    const manager = createManager(createRegistry(async () => fakeHandle('s')).registry);
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      expect(manager.shouldNotifyFailure('c2c', PEER, 'other')).toBe(true);
      now.mockReturnValue(1_000_000 + 14_999);
      expect(manager.shouldNotifyFailure('c2c', PEER, 'other')).toBe(false);
      now.mockReturnValue(1_000_000 + 15_000);
      expect(manager.shouldNotifyFailure('c2c', PEER, 'other')).toBe(true);
    } finally {
      now.mockRestore();
    }
  });

  it('不同会话互不影响', () => {
    const manager = createManager(createRegistry(async () => fakeHandle('s')).registry);

    expect(manager.shouldNotifyFailure('c2c', PEER, 'other')).toBe(true);
    expect(manager.shouldNotifyFailure('group', 'another', 'other')).toBe(true);
  });
});

describe('unarchive — QQ 侧取消归档', () => {
  /** 带可写归档集合的 ctx；unarchiveSession 由用例决定是否提供 */
  function archiveCtx(
    archived: string[],
    unarchiveSession?: (id: string) => Promise<void>,
  ): Context {
    return {
      get: (name: string) => {
        if (name === 'sessionPersistence') return { stat: async () => ({ header: {} }) };
        if (name === 'workspaceRegistry') return { create: async () => ({}), archivedSessionIds: archived, unarchiveSession };
        return undefined;
      },
      on: vi.fn(),
    } as unknown as Context;
  }

  it('恢复成功后原会话可以继续用（不换 sessionId）', async () => {
    const sessionId = 'session-archived';
    new PrefsStore().setSessionId(KEY, sessionId);
    const archived = [sessionId];
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, archiveCtx(archived, async (id) => {
      const at = archived.indexOf(id);
      if (at >= 0) archived.splice(at, 1);
    }));

    await expect(manager.unarchive('c2c', PEER)).resolves.toBe('ok');
    expect(archived).toEqual([]);
    await expect(manager.getOrCreate('c2c', PEER, PEER, REPLY))
      .resolves.toMatchObject({ sessionId });
  });

  it('本来没归档 → not-archived，不调用宿主', async () => {
    new PrefsStore().setSessionId(KEY, 'session-live');
    const unarchiveSession = vi.fn();
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, archiveCtx([], unarchiveSession));

    await expect(manager.unarchive('c2c', PEER)).resolves.toBe('not-archived');
    expect(unarchiveSession).not.toHaveBeenCalled();
  });

  it('还没有会话 → no-session', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, archiveCtx([], vi.fn()));

    await expect(manager.unarchive('c2c', PEER)).resolves.toBe('no-session');
  });

  it('宿主恢复失败 → failed，归档状态原样保留', async () => {
    const sessionId = 'session-archived';
    new PrefsStore().setSessionId(KEY, sessionId);
    const archived = [sessionId];
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, archiveCtx(archived, async () => { throw new Error('EIO'); }));

    await expect(manager.unarchive('c2c', PEER)).resolves.toBe('failed');
    expect(archived).toContain(sessionId);
  });
});

describe('getOrCreate — 写句柄占用（SessionAlreadyOwnedError）', () => {
  it('瞬时占用：短暂重试后恢复成功', async () => {
    new PrefsStore().setSessionId(KEY, 'session-live');
    let calls = 0;
    const { registry } = createRegistry(async ({ resumeSessionId }) => {
      calls += 1;
      if (calls === 1) throw owned(resumeSessionId);
      return fakeHandle(resumeSessionId);
    });
    const manager = createManager(registry);

    await expect(manager.getOrCreate('c2c', PEER, PEER, REPLY))
      .resolves.toMatchObject({ sessionId: 'session-live' });
    expect(calls).toBe(2);
  });

  it('一直占用：重试用尽抛 session-busy，且不重建已存在的会话', async () => {
    // 会话确实在盘上（stat 命中），重建会产生同 id 双写；必须拒绝
    new PrefsStore().setSessionId(KEY, 'session-live');
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw owned(resumeSessionId); });
    const manager = createManager(registry);

    await expect(manager.getOrCreate('c2c', PEER, PEER, REPLY))
      .rejects.toMatchObject({ code: 'session-busy' });
    expect(registry.resume).toHaveBeenCalledTimes(4); // 首次 + 3 次重试
    expect(registry.create).not.toHaveBeenCalled();
  });

  it('占用期间 /compact 给出明确结果，不抛给命令层', async () => {
    new PrefsStore().setSessionId(KEY, 'session-live');
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw owned(resumeSessionId); });
    const manager = createManager(registry);

    await expect(manager.compact('c2c', PEER, { senderId: PEER, replyTarget: REPLY }))
      .resolves.toMatchObject({ ok: false, reason: 'in-use' });
  });

  it('/new 换成新会话后，不被旧会话的释放拖住', async () => {
    new PrefsStore().setSessionId(KEY, 'session-old');
    let releaseDispose!: () => void;
    const disposed = new Promise<void>((resolve) => { releaseDispose = resolve; });
    const oldHandle = { agent: fakeAgent('session-old'), dispose: vi.fn(() => disposed) };
    let calls = 0;
    const { registry } = createRegistry(async ({ resumeSessionId }) => {
      calls += 1;
      return calls === 1 ? oldHandle : fakeHandle(resumeSessionId);
    });
    const manager = createManager(registry);
    await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    // /new：prefs 换新 id、旧记录摘除，但写句柄还没释放完
    void manager.remove('c2c', PEER);
    await Promise.resolve();

    // 目标已是新会话：不该等旧句柄释放（否则用户的 /new 逃生口会被拖住）
    const outcome = await Promise.race([
      manager.getOrCreate('c2c', PEER, PEER, REPLY),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 500)),
    ]);
    expect(outcome).not.toBe('timeout');
    expect(outcome).toMatchObject({ sessionId: expect.not.stringMatching(/^session-old$/) });
    releaseDispose();
  });

  it('空闲回收释放句柄期间到达的消息会等待释放，不撞写句柄冲突', async () => {
    vi.useFakeTimers();
    try {
      new PrefsStore().setSessionId(KEY, 'session-live');
      let releaseDispose!: () => void;
      const disposed = new Promise<void>((resolve) => { releaseDispose = resolve; });
      let resumeCalls = 0;
      const firstHandle = { agent: fakeAgent('session-live'), dispose: vi.fn(() => disposed) };
      const { registry } = createRegistry(async ({ resumeSessionId }) => {
        resumeCalls += 1;
        return resumeCalls === 1 ? firstHandle : fakeHandle(resumeSessionId);
      });
      // 闲置超时 1ms：推进 60s 即触发 IdleEvictor 的检查周期
      const manager = createManagerWithCtx(registry, absentCtx(), createLogger(), 1);
      await manager.getOrCreate('c2c', PEER, PEER, REPLY);
      expect(resumeCalls).toBe(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(firstHandle.dispose).toHaveBeenCalledTimes(1);

      // 释放尚未完成：消息必须停在 releasing 上，不能立刻 resume
      const pending = manager.getOrCreate('c2c', PEER, PEER, REPLY);
      await Promise.resolve();
      await Promise.resolve();
      expect(resumeCalls).toBe(1);

      releaseDispose();
      await expect(pending).resolves.toMatchObject({ sessionId: 'session-live' });
      expect(resumeCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('warmupBoundSessions', () => {
  it('重启后按 prefs 恢复绑定，插件不用等入站就能拿到活 agent', async () => {
    new PrefsStore().setSessionId(KEY, 'session-live');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManager(registry);

    await manager.warmupBoundSessions();

    expect(registry.resume).toHaveBeenCalledTimes(1);
    expect(registry.create).not.toHaveBeenCalled();
    expect(manager.getSessionRecord('c2c', PEER)?.sessionId).toBe('session-live');
  });

  it('已有活 record 的绑定不重复恢复', async () => {
    new PrefsStore().setSessionId(KEY, 'session-live');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManager(registry);
    await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    await manager.warmupBoundSessions();

    expect(registry.resume).toHaveBeenCalledTimes(1);
  });

  it('只恢复本机器人的绑定', async () => {
    new PrefsStore().setSessionId(`qqbot:other:c2c:${PEER}`, 'session-other');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManager(registry);

    await manager.warmupBoundSessions();

    expect(registry.resume).not.toHaveBeenCalled();
    expect(registry.create).not.toHaveBeenCalled();
  });

  it('单个绑定恢复失败不影响其余', async () => {
    new PrefsStore().setSessionId('qqbot:app1:c2c:user-bad', 'session-bad');
    new PrefsStore().setSessionId('qqbot:app1:c2c:user-good', 'session-good');
    const { registry } = createRegistry(async ({ resumeSessionId }) => {
      if (resumeSessionId === 'session-bad') throw corrupt(resumeSessionId);
      return fakeHandle(resumeSessionId);
    });
    const logger = createLogger();
    const manager = createManagerWithCtx(registry, onDiskCtx('session-bad'), logger);

    await manager.warmupBoundSessions();

    expect(manager.getSessionRecord('c2c', 'user-good')?.sessionId).toBe('session-good');
    expect(manager.getSessionRecord('c2c', 'user-bad')).toBeUndefined();
    expect(allLogText(logger)).toContain('warmup: skip');
  });

  it('没有任何绑定时不动 agents 注册表', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));

    await createManager(registry).warmupBoundSessions();

    expect(registry.resume).not.toHaveBeenCalled();
    expect(registry.create).not.toHaveBeenCalled();
  });
});
