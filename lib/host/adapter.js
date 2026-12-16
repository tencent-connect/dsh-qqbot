var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
/** 插件创建的工作区显示名；仅在该 cwd 尚无工作区时生效（幂等 create 不改既有 title） */
const WORKSPACE_TITLE = 'QQBot';
/**
 * 取出可用的持久化服务；形态不匹配返回 undefined。
 *
 * 宿主服务是版本漂移点，必须探测方法是否存在再调用：直接调用缺失的方法会抛
 * `TypeError`，与「后端故障」混在一起，让调用方误以为求证过了。
 */
function statCapablePersistence(ctx) {
    const persistence = safeGet(ctx, 'sessionPersistence');
    return typeof persistence?.stat === 'function' ? persistence : undefined;
}
/** 取 `list` 能力；形态不匹配返回 undefined */
function listCapablePersistence(ctx) {
    const persistence = safeGet(ctx, 'sessionPersistence');
    return typeof persistence?.list === 'function' ? persistence : undefined;
}
/**
 * 把 `list()` 的一项投影成摘要。
 *
 * 兼容两种宿主形态：0.5.5 的 `{ header }` 快照，以及 0.5.2 直接返回的 header。
 * 取不出 id 的条目丢弃——没有 id 就没有可绑定目标。
 */
function toSessionSummary(entry) {
    const wrapper = entry;
    const header = (wrapper?.header ?? entry);
    const id = header?.id;
    if (typeof id !== 'string' || id === '')
        return undefined;
    return {
        id,
        ...(header?.cwd !== undefined ? { cwd: header.cwd } : {}),
        ...(header?.createdAt !== undefined ? { createdAt: header.createdAt } : {}),
        ...(header?.origin === 'subagent' ? { origin: 'subagent' } : {}),
    };
}
/** 取出可用的 workspaceRegistry；形态不匹配返回 undefined（dsh-workspace 未挂载时无侧边栏） */
function workspaceRegistry(ctx) {
    const registry = safeGet(ctx, 'workspaceRegistry');
    return typeof registry?.create === 'function' ? registry : undefined;
}
/**
 * 取出可判定/恢复归档的 registry。
 *
 * 与 {@link workspaceRegistry} 分开取：归档只读 `archivedSessionIds` getter，
 * 不依赖建工作区用的 `create`。两个能力都可能缺失（headless、宿主演进），
 * 缺哪个就在对应方法里降级，绝不抛出。
 */
function archiveRegistry(ctx) {
    const registry = safeGet(ctx, 'workspaceRegistry');
    if (registry === undefined)
        return undefined;
    return Array.isArray(registry.archivedSessionIds) || typeof registry.unarchiveSession === 'function'
        ? registry
        : undefined;
}
/** 取出 agentPresets 的 serviceFor 实例方法（绑定到服务实例）；缺失返回 undefined */
function presetsServiceFor(ctx) {
    const presets = safeGet(ctx, 'agentPresets');
    return typeof presets?.serviceFor === 'function' ? presets.serviceFor.bind(presets) : undefined;
}
/** 模块级函数的动态 import 结果缓存（spec 变量路径绕开本地依赖类型检查） */
const moduleCache = new Map();
/**
 * `buildForkSeed` 的候选入口，按优先级排列。
 *
 * 包根对 0.2.x 与 0.3.0+ 宿主都可用；`./fork` 子路径仅旧宿主导出，
 * 0.3.0 起引用它会抛 ERR_PACKAGE_PATH_NOT_EXPORTED，只作回退。
 */
const FORK_SEED_MODULES = ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session/fork'];
/**
 * 从模块命名空间取 `buildForkSeed`；未导出或形态不符返回 undefined。
 *
 * 读取也兜异常：部分模块命名空间（如测试桩）对缺失导出的属性访问会抛，
 * 这里统一按「该入口不提供」处理，交给下一个候选入口。
 */
function forkSeedFnOf(mod) {
    try {
        const fn = mod?.buildForkSeed;
        return typeof fn === 'function' ? fn : undefined;
    }
    catch {
        return undefined;
    }
}
async function importModule(spec, logger) {
    if (moduleCache.has(spec))
        return moduleCache.get(spec);
    let mod;
    try {
        mod = (await import(__rewriteRelativeImportExtension(spec)));
    }
    catch {
        mod = undefined;
        logger?.warn(`host adapter: module not resolvable: ${spec}`);
    }
    moduleCache.set(spec, mod);
    return mod;
}
export function createHostAdapter(ctx, logger) {
    const capabilities = [];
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
            if (typeof session.snapshotEvents === 'function')
                return session.snapshotEvents();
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
                    if (found)
                        return found;
                }
                catch { /* 宿主实现差异，走模块函数 */ }
            }
            // 旧宿主的模块函数回退。该包在 0.3.0 起已不存在（改名 dsh-agent-preset-registry，
            // 不再导出模块级 serviceForAgent），新宿主上解析不到即返回 undefined
            const mod = await importModule('@deepseek-ai/dsh-agent-presets', logger);
            const fn = mod?.serviceForAgent;
            if (typeof fn !== 'function')
                return undefined;
            try {
                return fn(ctx, agent, name);
            }
            catch {
                return undefined;
            }
        },
        globalService(name) {
            return safeGet(ctx, name);
        },
        async sessionHeader(sessionId) {
            const persistence = statCapablePersistence(ctx);
            if (!persistence)
                return undefined;
            try {
                return (await persistence.stat(sessionId))?.header;
            }
            catch {
                return undefined; // 读不到 preset 不该阻断会话打开，回落到当前 effective preset
            }
        },
        async sessionExists(sessionId) {
            const persistence = statCapablePersistence(ctx);
            if (!persistence)
                return undefined;
            return (await persistence.stat(sessionId)) !== undefined;
        },
        isSessionArchived(sessionId) {
            const registry = archiveRegistry(ctx);
            if (registry === undefined)
                return false;
            // 每次现读：归档是宿主 UI 随时可写的状态，缓存会让判定滞后一个回合
            const archived = registry.archivedSessionIds;
            return Array.isArray(archived) && archived.includes(sessionId);
        },
        async unarchiveSession(sessionId) {
            const registry = archiveRegistry(ctx);
            if (typeof registry?.unarchiveSession !== 'function')
                return false;
            try {
                await registry.unarchiveSession(sessionId);
                return true;
            }
            catch (err) {
                // 恢复失败只影响"自动救回"，不影响提示用户；绝不上抛
                logger?.warn?.(`host adapter: unarchive failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
                return false;
            }
        },
        async listSessions() {
            const persistence = listCapablePersistence(ctx);
            if (!persistence)
                return undefined;
            const entries = await persistence.list();
            const summaries = [];
            for (const entry of entries ?? []) {
                const summary = toSessionSummary(entry);
                if (summary)
                    summaries.push(summary);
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
            }
            catch (err) {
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
                if (fn === undefined)
                    continue;
                try {
                    return fn(events, boundary);
                }
                catch {
                    return undefined;
                }
            }
            return undefined;
        },
    };
}
/** ctx.get 的非抛出版本 */
function safeGet(ctx, name) {
    try {
        return ctx.get(name);
    }
    catch {
        return undefined;
    }
}
/** 测试辅助：清空模块缓存 */
export function _resetAdapterCache() {
    moduleCache.clear();
}
//# sourceMappingURL=adapter.js.map