/**
 * 宿主 API 适配层 — 收口所有版本漂移点，一次探测按需复用。
 *
 * 宿主新旧版本 API 形态不同（本插件踩过的漂移：events → snapshotEvents、
 * presets.serviceFor 实例方法 → serviceForAgent 模块函数、
 * ./fork 子路径导出 → 包根导出）。
 * 调用方只依赖本模块的稳定签名，不再直接假设宿主形态。
 */
import type { Context } from '@deepseek-ai/cordis';

/** 日志最小接口 */
export interface AdapterLogger {
  info(msg: string): void;
  warn(msg: string): void;
  debug?(msg: string): void;
}

export interface HostAdapter {
  /** 会话事件读取：新宿主 snapshotEvents()，旧宿主 events getter */
  sessionEvents(session: { snapshotEvents?: () => readonly unknown[]; events?: readonly unknown[] }): readonly unknown[];
  /** preset 作用域服务解析：旧宿主实例方法 / 新宿主模块函数 */
  serviceFor(agent: { ctx: unknown }, name: string): Promise<unknown | undefined>;
  /** 全局服务读取（未注册返回 undefined，不抛） */
  globalService(name: string): unknown | undefined;
  /** 官方 fork seed 构造；旧宿主无导出时返回 undefined */
  buildForkSeed(events: readonly unknown[], boundary: number): Promise<readonly unknown[] | undefined>;
  /** 会话 header 读取（取 agentPreset 等）；会话不存在、服务缺失或读取失败返回 undefined */
  sessionHeader(sessionId: string): Promise<SessionHeaderLike | undefined>;
  /**
   * 枚举持久化层里的会话摘要（/switch 候选列表）。
   *
   * `undefined` = 没有枚举手段（宿主未注册 sessionPersistence，或其形态不含
   * `list`）；空数组 = 有能力但一个会话都没有。后端真故障照常抛出，由调用方
   * 决定降级——把「列举失败」静默成「没有会话」会让用户以为会话丢了。
   */
  listSessions(): Promise<SessionSummaryLike[] | undefined>;
  /**
   * 会话是否存在于持久化层。
   *
   * `undefined` = 没有求证手段（宿主未注册 sessionPersistence，或其形态不含
   * `stat`）。调用方不得把它当成「不存在」——那正是重建已存在会话、撞出重复
   * id 的根因。后端真故障时照常抛出。
   */
  sessionExists(sessionId: string): Promise<boolean | undefined>;
  /**
   * 将会话挂载到其 cwd 对应的工作区（侧边栏可见性）。
   *
   * 全部 fail-soft：workspaceRegistry 未挂载（如 headless profile）→ debug；
   * create/attach 失败或宿主接口演进（无 attachSession）→ warn，绝不抛出。
   * `attachSession` 幂等，创建与恢复路径都可安全调用；升级后老会话自动补挂。
   */
  attachSessionToWorkspace(sessionId: string, cwd: string): Promise<void>;
  /**
   * 会话是否被宿主归档。
   *
   * 归档会话在 `agent/pre-step` 就被 archived-session-gate 拒绝：turn 以
   * `blocked` 收场，且本轮消息被丢弃。同步只读 workspaceRegistry 的归档集合，
   * 每次现读（归档是宿主 UI 随时可写的状态）；无 registry 视为未归档。
   */
  isSessionArchived(sessionId: string): boolean;
  /**
   * 把会话从宿主的归档集合恢复。
   *
   * @returns 宿主提供并成功执行返回 true；能力缺失或执行失败返回 false
   *（调用方据此提示用户手动取消归档，绝不把失败当成已恢复）。
   */
  unarchiveSession(sessionId: string): Promise<boolean>;
  /** 探测结果摘要（启动契约检查用） */
  readonly capabilities: string[];
}

/** 会话 header 的最小结构（只读插件关心的字段；`agentPreset` 在 header 顶层） */
export interface SessionHeaderLike {
  id?: string;
  /** Unix epoch 毫秒 */
  createdAt?: number;
  cwd?: string;
  /** 'subagent' = 子代理会话（不可作为桥接目标） */
  origin?: 'subagent';
  agentPreset?: string;
}

/** 会话摘要（`listSessions` 的投影；只暴露选择桥接目标所需的字段） */
export interface SessionSummaryLike {
  id: string;
  cwd?: string;
  createdAt?: number;
  origin?: 'subagent';
}

/** 工作区实体最小契约（对齐 dsh-workspace Workspace） */
export interface WorkspaceLike {
  readonly path?: string;
  attachSession(sessionId: string): Promise<void>;
}

/** workspaceRegistry 服务最小契约（对齐 dsh-workspace WorkspaceRegistry） */
export interface WorkspaceRegistryLike {
  /** 获取目录对应的现有工作区；不存在时创建（幂等；路径须已存在且为目录） */
  create(path: string, title?: string): Promise<WorkspaceLike>;
  /** 全局归档会话 id（getter；缺失表示当前宿主无法判定归档） */
  readonly archivedSessionIds?: readonly string[];
  /** 把会话从归档集合恢复；缺失表示宿主未提供该能力 */
  unarchiveSession?: (sessionId: string) => Promise<void>;
}

/** 插件创建的工作区显示名；仅在该 cwd 尚无工作区时生效（幂等 create 不改既有 title） */
const WORKSPACE_TITLE = 'QQBot';

/**
 * 持久化服务的最小只读契约。
 *
 * 只用 `stat`（存在性判定）与 `list`（候选枚举）：`stat` 不读事件日志、不取写
 * 所有权，且**会话不存在时返回 `undefined` 而非抛错**，正好是存在性判定需要的
 * 语义。不用 `open`（会争写所有权）。
 *
 * `list` 的返回形状在 0.5.2 → 0.5.5 之间漂移过：0.5.2 直接给 `SessionHeader[]`，
 * 0.5.5 给 `{ header, revision }` 快照数组。两形态都认（见 toSessionSummary）。
 */
interface SessionPersistenceLike {
  stat(id: string): Promise<{ header?: SessionHeaderLike } | undefined>;
  list?(): Promise<readonly unknown[]>;
}

/** 可取 `list` 的持久化服务形态（方法存在性先探测，缺失时绝不调用） */
interface ListCapablePersistence {
  list(): Promise<readonly unknown[]>;
}

/**
 * 取出可用的持久化服务；形态不匹配返回 undefined。
 *
 * 宿主服务是版本漂移点，必须探测方法是否存在再调用：直接调用缺失的方法会抛
 * `TypeError`，与「后端故障」混在一起，让调用方误以为求证过了。
 */
function statCapablePersistence(ctx: Context): SessionPersistenceLike | undefined {
  const persistence = safeGet(ctx, 'sessionPersistence') as SessionPersistenceLike | undefined;
  return typeof persistence?.stat === 'function' ? persistence : undefined;
}

/** 取 `list` 能力；形态不匹配返回 undefined */
function listCapablePersistence(ctx: Context): ListCapablePersistence | undefined {
  const persistence = safeGet(ctx, 'sessionPersistence') as SessionPersistenceLike | undefined;
  return typeof persistence?.list === 'function' ? (persistence as ListCapablePersistence) : undefined;
}

/**
 * 把 `list()` 的一项投影成摘要。
 *
 * 兼容两种宿主形态：0.5.5 的 `{ header }` 快照，以及 0.5.2 直接返回的 header。
 * 取不出 id 的条目丢弃——没有 id 就没有可绑定目标。
 */
function toSessionSummary(entry: unknown): SessionSummaryLike | undefined {
  const wrapper = entry as { header?: SessionHeaderLike } | undefined;
  const header = (wrapper?.header ?? (entry as SessionHeaderLike | undefined));
  const id = header?.id;
  if (typeof id !== 'string' || id === '') return undefined;
  return {
    id,
    ...(header?.cwd !== undefined ? { cwd: header.cwd } : {}),
    ...(header?.createdAt !== undefined ? { createdAt: header.createdAt } : {}),
    ...(header?.origin === 'subagent' ? { origin: 'subagent' as const } : {}),
  };
}

/** 取出可用的 workspaceRegistry；形态不匹配返回 undefined（dsh-workspace 未挂载时无侧边栏） */
function workspaceRegistry(ctx: Context): WorkspaceRegistryLike | undefined {
  const registry = safeGet(ctx, 'workspaceRegistry') as WorkspaceRegistryLike | undefined;
  return typeof registry?.create === 'function' ? registry : undefined;
}

/**
 * 取出可判定/恢复归档的 registry。
 *
 * 与 {@link workspaceRegistry} 分开取：归档只读 `archivedSessionIds` getter，
 * 不依赖建工作区用的 `create`。两个能力都可能缺失（headless、宿主演进），
 * 缺哪个就在对应方法里降级，绝不抛出。
 */
function archiveRegistry(ctx: Context): WorkspaceRegistryLike | undefined {
  const registry = safeGet(ctx, 'workspaceRegistry') as WorkspaceRegistryLike | undefined;
  if (registry === undefined) return undefined;
  return Array.isArray(registry.archivedSessionIds) || typeof registry.unarchiveSession === 'function'
    ? registry
    : undefined;
}

/** 取出 agentPresets 的 serviceFor 实例方法（绑定到服务实例）；缺失返回 undefined */
function presetsServiceFor(ctx: Context): ((agent: unknown, name: string) => unknown) | undefined {
  const presets = safeGet(ctx, 'agentPresets') as
    | { serviceFor?: (agent: unknown, name: string) => unknown }
    | undefined;
  return typeof presets?.serviceFor === 'function' ? presets.serviceFor.bind(presets) : undefined;
}

/** 模块级函数的动态 import 结果缓存（spec 变量路径绕开本地依赖类型检查） */
const moduleCache = new Map<string, Record<string, unknown> | undefined>();

/**
 * `buildForkSeed` 的候选入口，按优先级排列。
 *
 * 包根对 0.2.x 与 0.3.0+ 宿主都可用；`./fork` 子路径仅旧宿主导出，
 * 0.3.0 起引用它会抛 ERR_PACKAGE_PATH_NOT_EXPORTED，只作回退。
 */
const FORK_SEED_MODULES = ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session/fork'] as const;

/** 宿主 `buildForkSeed` 的最小签名（两个入口一致） */
type BuildForkSeedFn = (events: readonly unknown[], boundary: number) => readonly unknown[];

/**
 * 从模块命名空间取 `buildForkSeed`；未导出或形态不符返回 undefined。
 *
 * 读取也兜异常：部分模块命名空间（如测试桩）对缺失导出的属性访问会抛，
 * 这里统一按「该入口不提供」处理，交给下一个候选入口。
 */
function forkSeedFnOf(mod: Record<string, unknown> | undefined): BuildForkSeedFn | undefined {
  try {
    const fn = mod?.buildForkSeed;
    return typeof fn === 'function' ? (fn as BuildForkSeedFn) : undefined;
  } catch {
    return undefined;
  }
}

async function importModule(spec: string, logger?: AdapterLogger): Promise<Record<string, unknown> | undefined> {
  if (moduleCache.has(spec)) return moduleCache.get(spec);
  let mod: Record<string, unknown> | undefined;
  try {
    mod = (await import(spec)) as Record<string, unknown>;
  } catch {
    mod = undefined;
    logger?.warn(`host adapter: module not resolvable: ${spec}`);
  }
  moduleCache.set(spec, mod);
  return mod;
}

export function createHostAdapter(ctx: Context, logger?: AdapterLogger): HostAdapter {
  const capabilities: string[] = [];

  // events 读取路径只有运行时才能确定，sessionEvents 内自适应
  capabilities.push('sessionEvents(s自适应)');

  // 可能在插件启动后才注册，sessionExists/sessionHeader 内每次重新探测；此处仅记录启动时形态
  capabilities.push(statCapablePersistence(ctx)
    ? 'sessionPersistence.stat(可用)'
    : 'sessionPersistence.stat(不可用，会话存在性判定降级)');
  capabilities.push(listCapablePersistence(ctx)
    ? 'sessionPersistence.list(可用)'
    : 'sessionPersistence.list(不可用，/switch 候选枚举降级)');
  capabilities.push(workspaceRegistry(ctx)
    ? 'workspaceRegistry.create(可用)'
    : 'workspaceRegistry.create(不可用，侧边栏工作区归属降级)');
  capabilities.push(archiveRegistry(ctx)?.archivedSessionIds !== undefined
    ? 'workspaceRegistry.archivedSessionIds(可用)'
    : 'workspaceRegistry.archivedSessionIds(不可用，无法判定会话归档)');
  capabilities.push(typeof archiveRegistry(ctx)?.unarchiveSession === 'function'
    ? 'workspaceRegistry.unarchiveSession(可用)'
    : 'workspaceRegistry.unarchiveSession(不可用，归档只能提示用户手动取消)');

  // agentPresets 可能晚于本插件注册：serviceFor 内每次现取；此处仅记录启动时形态
  capabilities.push(presetsServiceFor(ctx)
    ? 'serviceFor(presets实例方法)'
    : 'serviceFor(serviceForAgent动态)');

  return {
    capabilities,

    sessionEvents(session) {
      if (typeof session.snapshotEvents === 'function') return session.snapshotEvents();
      const legacy = session.events;
      return Array.isArray(legacy) ? legacy : [];
    },

    async serviceFor(agent, name) {
      // 0.2.x 与 0.3.0+ 宿主的 agentPresets 都提供实例方法；每次现取，
      // 避免服务晚于本插件注册时被启动时的一次探测永久漏掉
      const instance = presetsServiceFor(ctx);
      if (instance) {
        try {
          const found = instance(agent, name);
          if (found) return found;
        } catch { /* 宿主实现差异，走模块函数 */ }
      }
      // 旧宿主的模块函数回退。该包在 0.3.0 起已不存在（改名 dsh-agent-preset-registry，
      // 不再导出模块级 serviceForAgent），新宿主上解析不到即返回 undefined
      const mod = await importModule('@deepseek-ai/dsh-agent-presets', logger);
      const fn = mod?.serviceForAgent as
        | ((ctx: unknown, agent: { ctx: unknown }, name: string) => unknown)
        | undefined;
      if (typeof fn !== 'function') return undefined;
      try {
        return fn(ctx, agent, name);
      } catch {
        return undefined;
      }
    },

    globalService(name) {
      return safeGet(ctx, name);
    },

    async sessionHeader(sessionId) {
      const persistence = statCapablePersistence(ctx);
      if (!persistence) return undefined;
      try {
        return (await persistence.stat(sessionId))?.header;
      } catch {
        return undefined; // 读不到 preset 不该阻断会话打开，回落到当前 effective preset
      }
    },

    async sessionExists(sessionId) {
      const persistence = statCapablePersistence(ctx);
      if (!persistence) return undefined;
      return (await persistence.stat(sessionId)) !== undefined;
    },

isSessionArchived(sessionId) {
      const registry = archiveRegistry(ctx);
      if (registry === undefined) return false;
      // 每次现读：归档是宿主 UI 随时可写的状态，缓存会让判定滞后一个回合
      const archived = registry.archivedSessionIds;
      return Array.isArray(archived) && archived.includes(sessionId);
    },

    async unarchiveSession(sessionId) {
      const registry = archiveRegistry(ctx);
      if (typeof registry?.unarchiveSession !== 'function') return false;
      try {
        await registry.unarchiveSession(sessionId);
        return true;
      } catch (err) {
        // 恢复失败只影响"自动救回"，不影响提示用户；绝不上抛
        logger?.warn?.(`host adapter: unarchive failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },

    async listSessions() {
      const persistence = listCapablePersistence(ctx);
      if (!persistence) return undefined;
      const entries = await persistence.list();
      const summaries: SessionSummaryLike[] = [];
      for (const entry of entries ?? []) {
        const summary = toSessionSummary(entry);
        if (summary) summaries.push(summary);
      }
      return summaries;
    },

    async attachSessionToWorkspace(sessionId, cwd) {
      const registry = workspaceRegistry(ctx);
      if (!registry) {
        // 未挂载 dsh-workspace（如 headless profile）→ 无侧边栏，属预期降级
        logger?.debug?.(`host adapter: workspaceRegistry 未挂载，跳过会话 ${sessionId} 的工作区归属`);
        return;
      }
      try {
        const workspace = await registry.create(cwd, WORKSPACE_TITLE);
        if (!workspace || typeof workspace.attachSession !== 'function') {
          // 宿主接口演进：返回对象不含 attachSession → warn 避免静默失效
          logger?.warn?.(`host adapter: workspaceRegistry.create 返回了无 attachSession 的对象，跳过会话 ${sessionId}`);
          return;
        }
        await workspace.attachSession(sessionId);
        logger?.debug?.(`host adapter: attached session ${sessionId} to workspace ${workspace.path ?? cwd}`);
      } catch (err) {
        // 仅影响侧边栏展示，绝不打断消息处理；但属异常（cwd 不匹配/目录缺失等），warn 留痕
        logger?.warn?.(`host adapter: workspace attach failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    async buildForkSeed(events, boundary) {
      // 宿主 0.3.0 起移除 ./fork 子路径（ERR_PACKAGE_PATH_NOT_EXPORTED），buildForkSeed
      // 只从包根导出；更早的宿主两处都有。先包根后子路径，命中即返回
      for (const spec of FORK_SEED_MODULES) {
        const mod = await importModule(spec, logger);
        const fn = forkSeedFnOf(mod);
        if (fn === undefined) continue;
        try {
          return fn(events, boundary);
        } catch {
          return undefined;
        }
      }
      return undefined;
    },
  };
}

/** ctx.get 的非抛出版本 */
function safeGet(ctx: Context, name: string): unknown {
  try {
    return ctx.get(name) as unknown;
  } catch {
    return undefined;
  }
}

/** 测试辅助：清空模块缓存 */
export function _resetAdapterCache(): void {
  moduleCache.clear();
}
