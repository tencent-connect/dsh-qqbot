import { installQQPrompt } from "../prompt/install.js";
/**
 * SessionManager — 管理 QQ peer → dsh Agent 的映射和生命周期
 *
 * sessionKey 格式: `qqbot:${appId}:${kind}:${peerId}`
 *   - c2c:   peerId = senderId (用户 openid)
 *   - group: peerId = groupOpenid
 *
 * sessionKey → sessionId 的映射存于 prefs（`model-prefs.json`），新会话 id 由
 * `mintSessionId()` 铸造（`session-` + UUID，与宿主一致）。0.5.x 的 SHA-256 确定性
 * 派生 id 仅用于探测存量会话并迁移，不再用于新建——确定性 id 跨进程必然相同，
 * 两个进程各自新建会把同一 id 写入不同 project 目录。
 *
 * 支持 agent-presets 系统：通过 setup hook 在 create/resume 时
 * 挂载 preset（工具集、prompt sections 等），实现场景化配置。
 */
import { legacyDerivedSessionId, mintSessionId } from "./session-id.js";
import { SessionId } from '@deepseek-ai/dsh-session';
import { createHostAdapter } from "../host/adapter.js";
import { mkdirSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { foldSessionDisplayTitle, clipTitle } from "../shared/session-title.js";
import { resolveAgentCwd } from "../shared/dirs.js";
import { ModelResolver } from "../model/model-resolver.js";
import { IdleEvictor } from "./idle-evictor.js";
import { SessionArchivedError, SessionBusyError, classifySessionError, isSessionOwnedError } from "./errors.js";
/** 模型路由的日志展示：带推理强度时一并标出 */
function routeLabel(route) {
    return `${route.provider}/${route.model}${route.reasoningEffort === undefined ? '' : ` (${route.reasoningEffort})`}`;
}
/**
 * 偏好未指定推理强度、且会话记录里是同一个模型时，沿用记录里的推理强度。
 * 与宿主恢复会话时的做法一致：用户在桌面端为该会话单独设置的强度不会在恢复时被重置。
 */
function withInheritedEffort(override, current) {
    if (override.reasoningEffort !== undefined || current === undefined
        || current.provider !== override.provider || current.model !== override.model
        || current.reasoningEffort === undefined) {
        return override;
    }
    return { ...override, reasoningEffort: current.reasoningEffort };
}
/**
 * resume 撞上活跃写句柄时的重试间隔（ms）。
 *
 * 写句柄的释放发生在 `handle.dispose()` 内部（停循环 → 注销 agent → 释放句柄），
 * 注销与释放之间的窗口里 `agents.get()` 已查不到、resume 却仍会撞
 * "already owned by an active write handle"。空闲回收与插件热重载都会经过它，
 * 通常几十毫秒内释放完，短暂重试即可跨过。
 */
const RESUME_OWNERSHIP_RETRY_DELAYS_MS = [100, 250, 500];
/** 等待上一代会话释放写句柄的上限；超时照常往下走，交给 resume 重试与提示兜底。 */
const DISPOSAL_WAIT_MAX_MS = 5_000;
/** 同一会话同一种失败提示的最短间隔：连续失败只提示一次，避免刷屏。 */
const FAILURE_NOTICE_REPEAT_MS = 15_000;
/** /sessions 列表默认上限（QQ 单条消息有限长，超出提示用 id 直达） */
const LIST_WORKSPACE_CAP = 5;
const LIST_SESSION_CAP = 8;
/** ManualCompactionError 各 code 的友好提示 */
const COMPACTION_ERROR_HINTS = {
    busy: '压缩服务忙，请稍后重试',
    cancelled: '压缩已取消',
    changed: '历史在压缩过程中发生变化，请重试',
    commit: '压缩提交失败',
    persistence: '压缩完成但保存失败',
};
/** 复刻宿主 latestCompletedPrefixBoundary：最后一个 turn/end 起到下一 turn 开始前的边界 */
export function latestCompletedPrefixBoundary(events) {
    const list = events;
    let lastTurnEndSeq;
    for (let i = list.length - 1; i >= 0; i -= 1) {
        const candidate = list[i];
        if (candidate?.type === 'turn/end') {
            lastTurnEndSeq = candidate.seq;
            break;
        }
    }
    if (lastTurnEndSeq === undefined)
        return undefined;
    let boundary = lastTurnEndSeq;
    for (const next of list.slice(boundary + 1)) {
        if (next.type === 'turn/start'
            || (next.type === 'user/message' && next.surfaceOp === 'append')
            || next.type === 'agent/inbox/spliced')
            break;
        if (next.seq !== undefined)
            boundary = next.seq;
    }
    return boundary;
}
export class SessionManager {
    accountAccess;
    sessions = new Map();
    /** 同 key 正在进行的 getOrCreate（singleflight，保留并发打开共享结果的契约） */
    inflight = new Map();
    /** 切换操作互斥链（/sessions、/permission、/model） */
    keyLocks = new Map();
    /** 切换屏障：屏障存在期间，新消息不得进入 openSession 覆盖刚切换的映射 */
    mutations = new Map();
    /**
     * 正在释放的会话句柄：key → 释放完成的 Promise。
     *
     * `handle.dispose()` 先注销 agent、后释放写句柄；中间窗口里到达的消息如果直接
     * resume，会被宿主当成"会话被别人占着"。`getOrCreate` 先等这里的 Promise。
     *
     * 只登记「下一条消息仍会落到同一条会话」的释放（空闲回收、fork 降级）；
     * `/new` 不登记——它已把对话换到新会话，旧句柄释放快慢与新消息无关。
     */
    disposing = new Map();
    /** 每个会话最近一次已提示的失败种类与时间（提示去重用）。 */
    failureNoticeAt = new Map();
    evictor;
    modelResolver;
    ctx;
    host;
    agents;
    config;
    logger;
    /** 由 bootstrap 注入的问答通道（ask_user_question → QQ），会话回收时清理其待答问题 */
    questionChannel;
    /** 由 bootstrap 注入的审批通道（approval/request → QQ），会话回收时清理其待批审批 */
    approvalChannel;
    constructor(ctx, agents, config, logger) {
        this.ctx = ctx;
        this.agents = agents;
        this.config = config;
        this.logger = logger;
        this.host = createHostAdapter(ctx, logger);
        this.logger.info(`host adapter capabilities: ${this.host.capabilities.join(', ')}`);
        this.modelResolver = new ModelResolver(ctx, config, logger);
        this.evictor = new IdleEvictor(this.sessions, config.sessionIdleTimeout, (key, record) => {
            this.logger.info(`evicting idle session: key=${key}`);
            this.sessions.delete(key);
            this.releasePrompt(record.agent);
            record.agent.cancel({ kind: 'user' });
            // 下一次消息仍会落回这条会话，登记释放过程让 getOrCreate 等它结束
            void this.releaseHandle(key, record.handle);
            // 回收会话时统一清理其待答问题/待批审批，避免 pending 悬挂泄漏
            this.questionChannel?.cancelPending(key);
            this.approvalChannel?.cancelPending(key);
        });
    }
    /**
     * 登记句柄释放：把释放过程挂到 key 上，下一次 `getOrCreate` 会等它结束。
     *
     * 只用于「下一条消息仍落回同一条会话」的路径（空闲回收、fork 降级）；
     * `/new` 换到新会话，不登记。
     */
    releaseHandle(key, handle) {
        const tracked = handle.dispose().catch(() => { }).finally(() => {
            // 同一 key 可能连续释放两代：只删自己的登记，别误删后一代
            if (this.disposing.get(key) === tracked)
                this.disposing.delete(key);
        });
        this.disposing.set(key, tracked);
        return tracked;
    }
    /**
     * 等一件可能很久的事，但最多 `ms` 毫秒。
     *
     * 无上限等待会把用户消息永久挂起；超时只记一行 warn 就继续，
     * 真正的占用交给 resume 重试与 `session-busy` 提示兜底。
     */
    async waitAtMost(work, ms, label) {
        let timer;
        const deadline = new Promise((resolve) => {
            timer = setTimeout(() => {
                this.logger.warn(`${label} still running after ${ms}ms, proceeding`);
                resolve();
            }, ms);
            timer.unref?.();
        });
        try {
            await Promise.race([work, deadline]);
        }
        finally {
            if (timer !== undefined)
                clearTimeout(timer);
        }
    }
    /** 已装 prompt 的 agent → 句柄。释放时须同步 delete：live 复用的 agent 要能重装，否则 prompt 永久丢失。 */
    promptHandles = new WeakMap();
    /**
     * 在 agent.ctx 上安装 QQ prompt（幂等、fail-soft）：失败仅 warn，不打断会话建立。
     * TODO(split-2): personaCard / turnContext 由 inbound 接线，当前恒空。
     */
    attachPrompt(agent, scope) {
        if (this.promptHandles.has(agent))
            return;
        if (!agent.ctx.get?.('systemPrompt'))
            return;
        try {
            this.promptHandles.set(agent, installQQPrompt(agent.ctx, {
                scope,
                personaCard: () => '',
                extraPrompts: () => ({ group: this.config.groupPrompt, direct: this.config.directPrompt }),
            }));
        }
        catch (err) {
            this.logger.warn(`qq prompt install failed (session keeps working without it): ${errorText(err)}`);
        }
    }
    /** 释放 prompt 注册项；须在 handle.dispose() 之前（agent 销毁后 ctx 可能失效）。 */
    releasePrompt(agent) {
        const handle = this.promptHandles.get(agent);
        if (!handle)
            return;
        this.promptHandles.delete(agent);
        try {
            handle.dispose();
        }
        catch (err) {
            this.logger.warn(`qq prompt dispose failed: ${errorText(err)}`);
        }
    }
    /**
     * 动态获取 agentPresets 服务（可选，未注入时返回 undefined）
     */
    getPresetsService() {
        try {
            return this.ctx.get('agentPresets');
        }
        catch {
            return undefined;
        }
    }
    /**
     * 从 session 持久化 header 读 session 当初的 preset（started 锁定语义）。
     * 读不到（服务缺失 / session 不存在 / 未记录 agentPreset）返回 undefined。
     */
    async resolvePersistedPreset(sessionId) {
        return (await this.host.sessionHeader(sessionId))?.agentPreset;
    }
    // ── 模型相关（委托给 ModelResolver） ──
    getEffectiveModel(scope, peerId) {
        return this.modelResolver.getEffectiveRoute(this.sessionKey(scope, peerId));
    }
    /**
     * 获取指定 peer 的生效 preset（per-peer 覆盖 > config.preset）
     */
    getEffectivePreset(scope, peerId) {
        return this.getEffectivePresetByKey(this.sessionKey(scope, peerId));
    }
    /** 按 sessionKey 解析生效 preset */
    getEffectivePresetByKey(key) {
        return this.modelResolver.getPreset(key) ?? this.config.preset;
    }
    /**
     * 列出所有可用 preset（/preset 命令用）
     */
    async listPresets() {
        const presets = this.getPresetsService();
        if (!presets)
            return [];
        try {
            const list = await presets.list();
            return list.map((p) => ({ id: p.id, name: p.name, description: p.description }));
        }
        catch (err) {
            this.logger.warn(`list presets failed: ${err instanceof Error ? err.message : String(err)}`);
            return [];
        }
    }
    /**
     * 切换模型：与宿主桌面端一致，在当前会话上原地切换。
     *
     * 原地切换不改变会话 id、不 fork 历史：QQ 对话与桌面端侧边栏里始终是同一个会话，
     * 桌面端的模型显示会随会话记录同步更新，也不会每次切换都在侧边栏多出一个旧会话。
     * 切换对下一次模型请求生效。
     *
     * 宿主没有 `model.select`（老版本）或写入会话记录失败时，降级为 fork + 重建会话。
     * 没有活跃会话时只保存偏好，下次建立会话时写入（见 recordModelOverride）。
     *
     * 偏好总是先保存；返回值告诉调用方新模型是否已经对当前会话生效，以便如实回复。
     */
    async setModelOverride(scope, peerId, route) {
        const key = this.sessionKey(scope, peerId);
        return this.withSessionLock(key, async () => {
            this.modelResolver.setOverride(key, route);
            const record = this.sessions.get(key);
            if (!record) {
                this.logger.info(`model pref saved (no active session): key=${key} → ${route.provider}/${route.model}`);
                return { kind: 'deferred' };
            }
            if (record.agent.model !== undefined) {
                try {
                    record.agent.model.select(route);
                    this.logger.info(`model switched in place: key=${key} → ${routeLabel(route)}`);
                    return { kind: 'in-place' };
                }
                catch (err) {
                    this.logger.warn(`in-place model switch failed, falling back to fork: key=${key}: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            const outcome = await this.rebuildSession(record, { route });
            this.logger.info(`model switch fell back to fork: key=${key} → ${routeLabel(route)} (${outcome})`);
            return { kind: outcome };
        });
    }
    /**
     * 切换指定 peer 的 agent preset（per-peer 覆盖）
     *
     * 已开始的会话保持锁定（blank-session contract）：只持久化为新会话默认，
     * 不 fork/rebuild 当前会话，避免历史工具调用与新 preset 工具集冲突。
     */
    async setPresetOverride(scope, peerId, presetId) {
        const key = this.sessionKey(scope, peerId);
        // 1. 校验 preset 存在 + 可加载（broken 拒绝）
        const presets = this.getPresetsService();
        if (!presets)
            return { ok: false, reason: 'unavailable' };
        let resolved;
        try {
            resolved = await presets.resolve(presetId);
        }
        catch (err) {
            return { ok: false, reason: 'unknown-preset', message: err instanceof Error ? err.message : String(err) };
        }
        if (resolved.broken !== undefined) {
            return { ok: false, reason: 'broken', message: resolved.broken };
        }
        // 2. 持久化 per-peer 覆盖（新会话生效）
        this.modelResolver.setPreset(key, presetId);
        const hasActive = this.sessions.has(key);
        this.logger.info(`preset pref saved: key=${key} → ${presetId}${hasActive ? ' (active session locked, next session applies)' : ''}`);
        return { ok: true, presetId };
    }
    /**
     * 清除 per-peer preset 覆盖，回到 config.preset / 默认（新会话生效）
     */
    async clearPresetOverride(scope, peerId) {
        const key = this.sessionKey(scope, peerId);
        this.modelResolver.clearPreset(key);
        this.logger.info(`preset pref cleared: key=${key} (next session applies)`);
        return { ok: true };
    }
    /**
     * fork + 重建会话（保留历史，换 model）—— 原地切换不可用时的降级路径
     *
     * options.route 缺省时沿用当前生效值。preset 沿用当前生效 preset（getEffectivePresetByKey）。
     * fork 不可用时降级为 dispose（下次消息重建）；进行中的那一轮会被中止。
     *
     * @returns 'fork' 新会话已记录新模型；'unrecorded' 新会话已建立但未能记录新模型；
     *   'reset' 当前会话已释放，下一条消息重建。建立新会话失败时向上抛出。
     */
    async rebuildSession(record, options) {
        const key = record.sessionKey;
        // 对齐宿主官方 fork（commands.fork）：buildForkSeed 产物原样作 seed，
        // create 传 inheritedEventCount + isSeeded + parentSession
        const events = this.host.sessionEvents(record.agent.session);
        const boundary = latestCompletedPrefixBoundary(events);
        if (boundary === undefined) {
            this.logger.warn(`fork unavailable (no completed turn), fallback to dispose: key=${key}`);
            this.sessions.delete(key);
            this.releasePrompt(record.agent);
            record.agent.cancel({ kind: 'user' });
            await this.releaseHandle(key, record.handle);
            return 'reset';
        }
        const seed = await this.host.buildForkSeed(events, boundary);
        if (seed === undefined) {
            this.logger.warn(`fork seed unavailable (old host), fallback to dispose: key=${key}`);
            this.sessions.delete(key);
            this.releasePrompt(record.agent);
            record.agent.cancel({ kind: 'user' });
            await this.releaseHandle(key, record.handle);
            return 'reset';
        }
        const childId = SessionId(mintSessionId());
        const effectiveRoute = options.route ?? this.modelResolver.getEffectiveRoute(key);
        const composed = await this.composePreset(this.getEffectivePresetByKey(key));
        const created = await this.agents.create({
            sessionId: childId,
            seed,
            inheritedEventCount: boundary + 1,
            meta: {
                cwd: this.workspaceDir(record.sessionKey),
                isSeeded: true,
                // 旧版宿主的 delivery 豁免要求 parentSession，新版忽略——都传
                parentSession: record.sessionId,
                ...(composed.agentPreset ? { agentPreset: composed.agentPreset } : {}),
            },
            ...(effectiveRoute ? { agentOptions: effectiveRoute } : {}),
            ...(composed.setup ? { setup: composed.setup } : {}),
        });
        this.modelResolver.setSessionId(key, childId);
        const oldHandle = record.handle;
        const oldAgent = record.agent;
        record.sessionId = childId;
        this.attachPrompt(created.agent, record.scope);
        // fork 出的子会话会继承父会话的模型记录，旧模型优先于创建时传入的 agentOptions，必须显式写入
        const recorded = this.recordModelOverride(created.agent, key);
        record.agent = created.agent;
        record.handle = created;
        record.agentPreset = composed.agentPreset;
        record.lastActivity = Date.now();
        // 子会话由插件新建，宿主不会替它挂工作区（同 openSession）；不挂会落到侧边栏「未分组」。
        // fail-soft、异步执行，不阻塞模型切换。
        void this.host.attachSessionToWorkspace(childId, this.workspaceDir(key));
        this.releasePrompt(oldAgent);
        void oldHandle.dispose().catch(() => { });
        this.logger.info(`session rebuilt via fork: key=${key} preset=${composed.agentPreset ?? 'none'} sessionId=${childId}`);
        return recorded ? 'fork' : 'unrecorded';
    }
    clearModelOverride(scope, peerId) {
        const key = this.sessionKey(scope, peerId);
        this.modelResolver.clearOverride(key);
        this.modelResolver.clearSessionId(key);
    }
    /**
     * 把 per-peer 模型偏好写进会话记录（#150）。
     *
     * 宿主读取模型时，会话里已记录的选择优先于创建/恢复时传入的 agentOptions。
     * 会话只要跑过一轮就有了记录，之后只靠 agentOptions 传入的 `/model` 偏好会被
     * 忽略：切换模型后已有会话仍用旧模型，旧模型下线后每一轮都失败。宿主自身的
     * 配置层在恢复会话时也会补这一步。
     *
     * 有 `/model` 偏好时以偏好为准：每次建立、恢复或重建会话都会把它写回会话记录，
     * 包括用户在宿主界面里为同一会话另行选择的模型也会被覆盖。没有偏好时不写入，
     * 配置里的默认模型只作为初值，不会覆盖用户在宿主界面里的选择。
     *
     * 偏好未指定推理强度、而会话记录里是同一个模型时，沿用记录里的推理强度（例如用户在桌面端
     * 为该会话单独设置的），与宿主恢复会话时的做法一致，避免每次恢复都把它重置为默认值。
     *
     * 不根据 `current()` 预判是否需要写：新建会话时偏好已作为 agentOptions 传入，
     * `current()` 返回的只是这个回退值而非会话记录，据此跳过会让新会话从不落盘。
     * 宿主的 `select` 对「会话里已记录且完全相同」的选择本身就不重复写。
     *
     * @returns 是否已写入会话记录
     */
    recordModelOverride(agent, key) {
        const override = this.modelResolver.getOverride(key);
        if (override === undefined || agent.model === undefined)
            return false;
        try {
            agent.model.select(withInheritedEffort(override, agent.model.current?.()));
            this.logger.info(`model override recorded in session: key=${key} → ${routeLabel(override)}`);
            return true;
        }
        catch (err) {
            // 写不进会话记录时，这一轮仍可能用旧模型；记下来便于排查
            this.logger.warn(`failed to record model override: key=${key}: ${err instanceof Error ? err.message : String(err)}`);
            return false;
        }
    }
    async listAvailableModels() {
        return this.modelResolver.listModels();
    }
    /** 列出某个模型可选的推理强度；无法得知（宿主未提供或查询失败）时返回 undefined */
    listReasoningEfforts(route) {
        return this.modelResolver.listReasoningEfforts(route);
    }
    listProviders() {
        return this.modelResolver.listProviders();
    }
    // ── 会话状态 / 统计 ──
    getSessionRecord(scope, peerId) {
        return this.sessions.get(this.sessionKey(scope, peerId));
    }
    getStatus(scope, peerId) {
        const record = this.getSessionRecord(scope, peerId);
        const route = this.getEffectiveModel(scope, peerId);
        const title = record !== undefined
            ? foldSessionDisplayTitle(this.host.sessionEvents(record.agent.session))
            : undefined;
        return {
            active: !!record,
            sessionId: record?.sessionId,
            ...(title !== undefined ? { title } : {}),
            provider: route?.provider,
            model: route?.model,
            preset: record?.agentPreset,
            lastActivity: record?.lastActivity,
            messageCount: this.countMessages(record),
        };
    }
    getTokenUsage(scope, peerId) {
        const record = this.getSessionRecord(scope, peerId);
        const stats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        if (!record)
            return stats;
        const events = this.host.sessionEvents(record.agent.session);
        if (!events)
            return stats;
        for (const event of events) {
            if (event.type !== 'assistant/message' || !event.usage)
                continue;
            stats.input += event.usage.input ?? 0;
            stats.output += event.usage.output ?? 0;
            stats.cacheRead += event.usage.cacheRead ?? 0;
            stats.cacheWrite += event.usage.cacheWrite ?? 0;
        }
        return stats;
    }
    exportMarkdown(scope, peerId) {
        const record = this.getSessionRecord(scope, peerId);
        if (!record)
            return '';
        const events = this.host.sessionEvents(record.agent.session);
        if (!events || events.length === 0)
            return '';
        const lines = [`# QQ 会话导出\n`, `> session: ${record.sessionId}\n`];
        for (const event of events) {
            if (event.type === 'user/message') {
                const text = extractMessageText(event.message);
                if (text)
                    lines.push(`## 用户\n\n${text}\n`);
            }
            else if (event.type === 'assistant/message') {
                const text = extractMessageText(event.message);
                if (text)
                    lines.push(`## 助手\n\n${text}\n`);
            }
        }
        return lines.join('\n');
    }
    countMessages(record) {
        if (!record)
            return 0;
        const events = this.host.sessionEvents(record.agent.session);
        if (!events)
            return 0;
        let count = 0;
        for (const event of events) {
            if (event.type === 'user/message' || event.type === 'assistant/message') {
                count += 1;
            }
        }
        return count;
    }
    // ── Session 生命周期管理 ──
    sessionKey(scope, peerId) {
        return `qqbot:${this.config.appId}:${scope}:${peerId}`;
    }
    /** prefs 命中沿用；miss 返回 0.5.x 派生候选，由 getOrCreate 按 resume 结果迁移或铸造 */
    currentSessionId(sessionKey) {
        return this.modelResolver.getSessionId(sessionKey) ?? legacyDerivedSessionId(sessionKey);
    }
    /** 候选命中后落盘，后续永远走 prefs */
    persistSessionId(sessionKey, sessionId) {
        if (this.modelResolver.getSessionId(sessionKey) !== sessionId) {
            this.modelResolver.setSessionId(sessionKey, sessionId);
        }
    }
    async composePreset(presetId) {
        const presets = this.getPresetsService();
        if (!presets)
            return {};
        try {
            const resolved = await presets.resolve(presetId);
            const resolvedId = resolved.id;
            return {
                agentPreset: resolvedId,
                setup: async (agentCtx) => {
                    await presets.mount(agentCtx, resolvedId);
                },
            };
        }
        catch (err) {
            this.logger.warn(`im-qqbot: preset ${presetId ?? '(default)'} unavailable: ${err instanceof Error ? err.message : String(err)} — using host composition`);
            return {};
        }
    }
    /** 等待所有已开始的切换屏障（连续多个切换也会被逐一等待） */
    async waitForMutation(key) {
        while (this.mutations.has(key)) {
            await this.mutations.get(key);
        }
    }
    /**
     * 同 key 串行执行切换操作。先对普通消息设置屏障，再等待已经在途的
     * openSession；因此 openSession 不会晚于切换提交并覆盖目标映射。
     */
    async withSessionLock(key, task) {
        const previous = this.keyLocks.get(key) ?? Promise.resolve();
        let releaseLock;
        const gate = new Promise((resolve) => { releaseLock = resolve; });
        const tail = previous.then(() => gate);
        this.keyLocks.set(key, tail);
        // 必须在第一个 await 之前同步安装屏障：同一 tick 内先 /sessions、
        // 后普通消息时，消息不得抢在切换前进入 openSession。
        // 连续多个切换会后者覆盖 map；waitForMutation 的 while 会等到最后一个。
        let releaseMutation;
        const mutation = new Promise((resolve) => { releaseMutation = resolve; });
        this.mutations.set(key, mutation);
        await previous;
        try {
            await this.inflight.get(key)?.catch(() => { });
            return await task();
        }
        finally {
            if (this.mutations.get(key) === mutation)
                this.mutations.delete(key);
            releaseMutation();
            releaseLock();
            if (this.keyLocks.get(key) === tail)
                this.keyLocks.delete(key);
        }
    }
    /** 获取或恢复或创建会话（get → resume → create）；同 key 并发合并为一次 */
    async getOrCreate(scope, peerId, senderId, replyTarget) {
        const key = this.sessionKey(scope, peerId);
        await this.waitForMutation(key);
        // 上一代会话还在释放写句柄时先等它结束：`dispose()` 先注销 agent、后释放
        // 句柄，这中间的窗口里 resume 会撞 "already owned by an active write handle"。
        const disposing = this.disposing.get(key);
        if (disposing !== undefined) {
            await this.waitAtMost(disposing, DISPOSAL_WAIT_MAX_MS, `session release (key=${key})`);
        }
        const existing = this.sessions.get(key);
        // 归档会话不会跑任何 model step：宿主的 archived-session-gate 在
        // `agent/pre-step` 直接拒绝，turn 以 `blocked` 收场，且本轮消息被丢弃。
        // 结果就是用户侧"发了没回应"（本轮没有 assistant/message，也没有 user/message
        // 可归属）。投递前先判一次，让入站层能给出可操作提示。
        this.assertSessionNotArchived(existing?.sessionId ?? this.currentSessionId(key));
        if (existing) {
            existing.replyTarget = replyTarget;
            existing.lastActivity = Date.now();
            return existing;
        }
        // singleflight：同 key 并发复用同一次 resume/create，后到者只更新回复目标
        const pending = this.inflight.get(key);
        if (pending) {
            const shared = await pending;
            shared.replyTarget = replyTarget;
            shared.lastActivity = Date.now();
            return shared;
        }
        const task = this.openSession(key, scope, peerId, senderId, replyTarget);
        this.inflight.set(key, task);
        try {
            return await task;
        }
        finally {
            this.inflight.delete(key);
        }
    }
    /** getOrCreate 的实际打开流程（已通过 singleflight 保证同 key 串行） */
    async openSession(key, scope, peerId, senderId, replyTarget) {
        const route = this.modelResolver.getEffectiveRoute(key);
        // prefs 命中 = 已知存量会话；miss 时取 0.5.x 派生 id 仅作存量探测候选，不用于新建
        const candidateIsLegacy = this.modelResolver.getSessionId(key) === undefined;
        let sessionId = SessionId(this.currentSessionId(key));
        this.logger.info(`getOrCreate: key=${key} route=${route ? `${route.provider}/${route.model}` : 'host-default'} sessionId=${sessionId}`);
        let agent;
        let handle;
        let agentPreset;
        const live = this.agents.get(sessionId);
        if (live) {
            agent = live;
            this.persistSessionId(key, sessionId);
            this.logger.info(`reusing live agent: key=${key}`);
        }
        else {
            // preset 只解析一次：resume/create 共用同一组合，避免重复 resolve/mount 目录。
            // 优先 session 当初的 preset（started 锁定语义），无则用当前 effective preset。
            const presetId = (await this.resolvePersistedPreset(sessionId)) ?? this.getEffectivePresetByKey(key);
            const composed = await this.composePreset(presetId);
            agentPreset = composed.agentPreset;
            try {
                const resumeRoute = this.modelResolver.getResumeRoute(key);
                const resumed = await this.resumeWithOwnershipRetry({
                    resumeSessionId: sessionId,
                    ...(resumeRoute ? { agentOptions: resumeRoute } : {}),
                    ...(composed.setup ? { setup: composed.setup } : {}),
                });
                agent = resumed.agent;
                handle = resumed;
                // 0.5.x 迁移：候选命中老会话，沿用并落盘
                this.persistSessionId(key, sessionId);
                this.logger.info(`resumed session: key=${key} preset=${agentPreset ?? 'none'} route=${resumeRoute ? `${resumeRoute.provider}/${resumeRoute.model}` : 'session-own'}`);
            }
            catch (err) {
                // 写句柄被占用 = 会话正在被使用，任何情况下都不能拿同一个 id 重建
                if (classifySessionError(err) === 'session-busy')
                    throw err;
                if (!(await this.mayCreateAfterResumeFailure(key, sessionId, err)))
                    throw err;
                sessionId = this.resolveCreateId(key, sessionId, candidateIsLegacy);
                const created = await this.agents.create({
                    sessionId,
                    meta: {
                        cwd: this.workspaceDir(key),
                        ...(agentPreset ? { agentPreset } : {}),
                    },
                    ...(route ? { agentOptions: route } : {}),
                    ...(composed.setup ? { setup: composed.setup } : {}),
                });
                agent = created.agent;
                handle = created;
                this.persistSessionId(key, sessionId);
                this.logger.info(`created new session: key=${key} sessionId=${sessionId} preset=${agentPreset ?? 'none'}`);
                // per-peer 权限偏好是新会话默认；resume/live 由 durable 事件恢复，避免覆盖
                // 用户在桌面端后来做出的权限切换。无活跃会话的 /permission 会先 revive 再切换。
                await this.applyPermissionPreference(key, agent);
            }
        }
        const record = {
            sessionKey: key,
            sessionId,
            agent,
            handle: handle ?? { agent, dispose: async () => { } },
            replyTarget,
            scope,
            peerId,
            senderId,
            lastActivity: Date.now(),
            agentPreset,
        };
        this.attachPrompt(agent, scope);
        this.recordModelOverride(agent, key);
        this.sessions.set(key, record);
        // 挂载到对应工作区后再返回：紧随其后的 /sessions 必须能看到当前会话。
        // adapter 内部仍 fail-soft，失败只告警，不阻断消息处理。
        // cwd 必须与 meta.cwd 同源，否则 header.cwd 的 realpath 校验会失败。
        await this.host.attachSessionToWorkspace(sessionId, this.workspaceDir(key));
        return record;
    }
    /** 将 per-peer 权限偏好应用到新建会话（调用方已持有 key 锁；仅 create 分支调用） */
    async applyPermissionPreference(key, agent) {
        const pref = this.modelResolver.getPermission(key);
        if (!pref)
            return;
        const current = this.host.readPermissionKnobs(agent.session);
        if (current?.sandbox === pref.sandbox && current.approval === pref.approval)
            return;
        const applied = await this.host.applyPermissionKnobs(agent.session, pref);
        if (!applied) {
            this.logger.warn(`permission pref apply failed (session keeps deployment default): key=${key}`);
            return;
        }
        this.logger.info(`permission pref applied on session open: key=${key} → ${pref.sandbox}+${pref.approval}`);
    }
    /**
     * 恢复会话；写句柄被瞬时占用时短暂重试。
     *
     * 占用窗口来自释放链（先注销 agent、后释放句柄）与插件热重载的双 fiber 窗口，
     * 通常几十毫秒内自解。重试只跨过这段瞬时占用；确实被其他界面长期持有时，
     * 转成 {@link SessionBusyError} 让用户收到可操作提示，而不是笼统的"处理异常"。
     *
     * 不能在这里"拿到 live agent 就直接复用"：那份 agent 不属于本 manager，
     * 返回空 dispose 句柄会让回收无法释放写句柄。
     */
    async resumeWithOwnershipRetry(options) {
        for (let attempt = 0;; attempt += 1) {
            try {
                return await this.agents.resume(options);
            }
            catch (err) {
                if (!isSessionOwnedError(err))
                    throw err;
                const delay = RESUME_OWNERSHIP_RETRY_DELAYS_MS[attempt];
                if (delay === undefined) {
                    this.logger.warn(`resume still blocked by an active write handle after retries: sessionId=${String(options.resumeSessionId)}`);
                    throw new SessionBusyError(String(options.resumeSessionId), { cause: err });
                }
                this.logger.warn(`resume blocked by an active write handle, retrying in ${delay}ms `
                    + `(attempt ${attempt + 1}/${RESUME_OWNERSHIP_RETRY_DELAYS_MS.length}): ${errorText(err)}`);
                await new Promise((resolve) => setTimeout(resolve, delay));
            }
        }
    }
    /**
     * resume 失败后是否允许首次创建。
     *
     * 只有「会话确实不在盘上」才可创建：损坏/占用/后端故障沿用同一 id 重建，会把
     * 同一 sessionId 写进多个 project 目录，宿主 `list()` 随后报 duplicate，会话
     * 列表整体打不开（对齐宿主 `restoreOrCreateConfigured` 的 fail-loud 语义）。
     *
     * @returns 允许创建返回 true；拒绝时已记录 warn，调用方应抛出原 resume 错误。
     */
    async mayCreateAfterResumeFailure(key, sessionId, resumeError) {
        const context = `key=${key} sessionId=${sessionId} resumeErr=${errorText(resumeError)}`;
        let exists;
        try {
            exists = await this.host.sessionExists(sessionId);
        }
        catch (probeError) {
            // 求证本身失败（持久化后端故障）：无法断言不在盘上，按存在处理
            this.logger.warn(`refusing to recreate session, existence unknown: ${context} probeErr=${errorText(probeError)}`);
            return false;
        }
        if (exists === true) {
            this.logger.warn(`refusing to recreate existing session: ${context}`);
            return false;
        }
        if (exists === undefined) {
            // 宿主无 sessionPersistence.stat：没有求证手段，只能按 resume 结果创建（= 修复前行为）
            this.logger.warn(`creating session without existence check (host lacks sessionPersistence.stat): ${context}`);
        }
        return true;
    }
    /**
     * 确认候选会话缺失后决定用哪个 id 新建。
     *
     * - resume 等待期间 prefs 被并发改写（`/new` 换新会话）：采用 prefs 的最新 id，
     *   否则内存与 prefs 指向不同会话，重启后用户被切走；
     * - 候选来自 0.5.x 确定性派生：一律铸造新 id，确定性 id 不进入新建路径；
     * - 候选来自 prefs 且确认缺失：沿用该 id 新建，prefs 无需改写。
     */
    resolveCreateId(key, candidate, candidateIsLegacy) {
        const latest = this.modelResolver.getSessionId(key);
        if (latest !== undefined && latest !== candidate) {
            this.logger.info(`adopting concurrently written session id: key=${key} sessionId=${latest}`);
            return SessionId(latest);
        }
        if (candidateIsLegacy) {
            const minted = SessionId(mintSessionId());
            this.logger.info(`migrated to minted session id: key=${key} sessionId=${minted}`);
            return minted;
        }
        return candidate;
    }
    findBySessionId(sessionId) {
        for (const record of this.sessions.values()) {
            if (record.sessionId === sessionId)
                return record;
        }
        return undefined;
    }
    /**
     * 会话是否处于宿主的归档集合。
     *
     * 同步只读：直接问 workspaceRegistry 的 archivedSessionIds，没有 registry
     *（headless profile）时按未归档处理 —— 那种部署也没有归档 UI。
     */
    isSessionArchived(sessionId) {
        return this.host.isSessionArchived(sessionId);
    }
    /**
     * 本次失败是否应回复用户。
     *
     * 归档/占用这类状态在同一会话上往往连续触发（用户连发几条、或一次发多段），
     * 每条都回一遍只会刷屏。同一会话 + 同一原因在窗口内只提示一次；换了原因、
     * 或过了窗口仍然失败，会再次提示。
     *
     * @returns false 表示本次跳过提示（日志仍会记录）
     */
    shouldNotifyFailure(scope, peerId, kind) {
        const key = this.sessionKey(scope, peerId);
        const now = Date.now();
        const last = this.failureNoticeAt.get(key);
        if (last !== undefined && last.kind === kind && now - last.at < FAILURE_NOTICE_REPEAT_MS)
            return false;
        this.failureNoticeAt.set(key, { kind, at: now });
        return true;
    }
    /**
     * 取消当前会话的归档（QQ 里唯一的自助入口，对应 `/unarchive`）。
     *
     * 只把 id 从宿主的归档集合里摘掉，不动会话内容，也不换 sessionId ——
     * 恢复成功后原绑定照旧，用户重发一条消息即可继续。
     */
    async unarchive(scope, peerId) {
        const key = this.sessionKey(scope, peerId);
        const sessionId = this.sessions.get(key)?.sessionId ?? this.modelResolver.getSessionId(key);
        if (sessionId === undefined)
            return 'no-session';
        if (!this.host.isSessionArchived(sessionId))
            return 'not-archived';
        if (!await this.host.unarchiveSession(sessionId)) {
            this.logger.warn(`unarchive failed (host capability missing or call failed): sessionId=${sessionId}`);
            return 'failed';
        }
        this.logger.info(`session unarchived from QQ: sessionId=${sessionId}`);
        return 'ok';
    }
    /**
     * 归档会话的 followup 会被宿主的 archived-session-gate 在 `agent/pre-step` 拒绝：
     * turn 以 `blocked` 结束、本轮消息被丢弃，模型一次都没跑。与其让用户等到超时
     * 或者完全没回应，这里直接抛 {@link SessionArchivedError}，由入站层转成可操作提示。
     *
     * 不自动反归档：归档是用户/宿主的显式状态，插件不替它反转；恢复入口交给
     * 用户（`/unarchive`、DSH 里取消归档，或 `/new` 换新会话）。
     */
    assertSessionNotArchived(sessionId) {
        if (!this.host.isSessionArchived(sessionId))
            return;
        this.logger.warn(`session is archived, refusing to deliver: sessionId=${sessionId}`);
        throw new SessionArchivedError(sessionId);
    }
    /**
     * 这条 session 对应的 QQ 地址。只读：不把宿主里的 agent 收进会话表，也不拥有它的生命周期。
     * 内存里有记录时沿用它的 replyTarget（含 msgId）；否则按 prefs 的 sessionId 反查对端。
     */
    deliveryAddress(sessionId) {
        const existing = this.findBySessionId(sessionId);
        if (existing)
            return existing.replyTarget;
        const key = this.modelResolver.findSessionKey(sessionId);
        if (key === undefined || this.sessions.has(key))
            return undefined;
        const parsed = this.parseSessionKey(key);
        if (parsed === undefined)
            return undefined;
        return { scope: parsed.scope, targetId: parsed.peerId };
    }
    /** `qqbot:${appId}:${scope}:${peerId}` → scope + peer。只认本机器人的 key。 */
    parseSessionKey(key) {
        const match = /^qqbot:([^:]+):(c2c|group):(.+)$/.exec(key);
        if (match === null || match[1] !== this.config.appId)
            return undefined;
        const scope = match[2];
        const peerId = match[3];
        if ((scope !== 'c2c' && scope !== 'group') || peerId === undefined || peerId === '')
            return undefined;
        return { scope, peerId };
    }
    findByAgent(agent) {
        for (const record of this.sessions.values()) {
            if (record.agent === agent)
                return record;
        }
        return undefined;
    }
    async remove(scope, peerId) {
        const key = this.sessionKey(scope, peerId);
        await this.waitForMutation(key);
        return this.removeUnlocked(key);
    }
    /** /new 的实际清理（调用方已持有 key 锁；/sessions new 复用避免重入死锁） */
    async removeUnlocked(key) {
        const record = this.sessions.get(key);
        this.modelResolver.setSessionId(key, mintSessionId());
        if (!record)
            return;
        this.sessions.delete(key);
        this.releasePrompt(record.agent);
        record.agent.cancel({ kind: 'user' });
        // 不登记释放：prefs 已指向新会话，下一条消息不会再碰这条旧句柄
        await record.handle.dispose().catch(() => { });
        this.logger.info(`session removed: key=${key}`);
    }
    /**
     * Agent 工作目录（per-peer）：prefs 工作区偏好（须为宿主已登记工作区）优先，
     * 缺省 config.cwd / ~/.dsh-qqbot/workspace（不随宿主进程 cwd）。
     * 会话 cwd 不可变——偏好只影响"下一次 create"，切换工作区即换新会话。
     */
    workspaceDirs = new Map();
    /** 未登记偏好的降级 warn 去重（每 key 一次，避免每条消息刷屏） */
    workspacePrefWarned = new Set();
    workspaceDir(key) {
        const cached = this.workspaceDirs.get(key);
        if (cached)
            return cached;
        const dir = this.resolveWorkspacePref(key) ?? resolveAgentCwd(this.config.cwd);
        mkdirSync(dir, { recursive: true });
        this.workspaceDirs.set(key, dir);
        return dir;
    }
    /** 展示用当前工作区路径（无副作用，不 mkdir）：/sessions 列表标记当前组 */
    effectiveWorkspacePath(key) {
        return this.resolveWorkspacePref(key) ?? resolveAgentCwd(this.config.cwd);
    }
    /** 文件发送/交付物按 QQ peer 取当前工作区，避免注册期固定 config.cwd */
    workspacePathForPeer(scope, peerId) {
        return this.effectiveWorkspacePath(this.sessionKey(scope, peerId));
    }
    /** prefs 偏好命中且仍为已登记工作区才生效；返回宿主规范化后的真实路径 */
    resolveWorkspacePref(key) {
        const pref = this.modelResolver.getWorkspace(key);
        if (pref === undefined)
            return undefined;
        const registered = this.registeredWorkspacePath(pref);
        if (registered !== undefined)
            return registered;
        if (!this.workspacePrefWarned.has(key)) {
            this.workspacePrefWarned.add(key);
            this.logger.warn(`per-peer workspace not registered, fallback to default: key=${key} dir=${pref}`);
        }
        return undefined;
    }
    /** 宿主 Workspace.path 是 realpath；header.cwd/prefs 可能含符号链接或尾斜杠，比较前统一规范化 */
    registeredWorkspacePath(path) {
        const canonical = canonicalPath(path);
        return this.host.listWorkspaces().find((workspace) => canonicalPath(workspace.path) === canonical)?.path;
    }
    /** 目标会话是否在宿主某工作区账目内（/sessions 切换的准入校验） */
    isRegisteredSession(sessionId) {
        return this.host.listWorkspaces().some((workspace) => workspace.sessionIds.includes(sessionId));
    }
    /**
     * 原地压缩当前会话历史（保留 sessionId，用摘要替换旧历史）。
     *
     * compaction 是 preset 作用域服务，经 host adapter 从会话 preset 解析，
     * 全局注册的部署再兜底。这是「压缩上下文」的语义，区别于 remove() 的「换新会话」。
     */
    async compact(scope, peerId, revive) {
        const key = this.sessionKey(scope, peerId);
        let record = this.sessions.get(key);
        if (!record) {
            // 无活跃会话（重启/闲置回收）时从磁盘拉起，历史在磁盘上仍可压缩
            if (!revive)
                return { ok: false, reason: 'no-session' };
            try {
                record = await this.getOrCreate(scope, peerId, revive.senderId, revive.replyTarget);
            }
            catch (err) {
                // 归档/被占用都不能继续跑（压缩同样要过宿主门禁与写句柄），
                // 单独成结果而不是抛给命令层，否则 /compact 会没有任何回应。
                const kind = classifySessionError(err);
                if (kind === 'session-archived')
                    return { ok: false, reason: 'archived' };
                if (kind === 'session-busy')
                    return { ok: false, reason: 'in-use' };
                throw err;
            }
        }
        if (record.agent.status !== 'idle')
            return { ok: false, reason: 'busy' };
        const compaction = (await this.host.serviceFor(record.agent, 'compaction')
            ?? this.host.globalService('compaction'));
        if (!compaction)
            return { ok: false, reason: 'unavailable' };
        const route = this.modelResolver.getEffectiveRoute(key);
        const agentCtx = {
            session: record.agent.session,
            options: { provider: route?.provider, model: route?.model },
            runMaintenance: record.agent.runMaintenance.bind(record.agent),
        };
        try {
            const result = await compaction.compactNow(agentCtx, new AbortController().signal);
            if (result === null)
                return { ok: true, shadowed: 0, tokens: 0 };
            return { ok: true, shadowed: result.shadowedSeqs.length, tokens: result.shadowedTokenCount };
        }
        catch (err) {
            const code = err?.code;
            // summary = 摘要没有更小 = 历史不足以压缩，属正常结果而非失败
            if (code === 'summary') {
                return { ok: true, shadowed: 0, tokens: 0 };
            }
            // 其他 ManualCompactionError 预期失败，给友好文案（debug 记录，不 warn 刷屏）
            if (code !== undefined && code in COMPACTION_ERROR_HINTS) {
                this.logger.debug(`compact declined: key=${key} code=${code}`);
                return { ok: false, reason: 'failed', message: COMPACTION_ERROR_HINTS[code] };
            }
            const message = err instanceof Error ? err.message : String(err);
            this.logger.warn(`compact failed: key=${key} err=${message}`);
            return { ok: false, reason: 'failed', message };
        }
    }
    // ── /sessions：工作区分组的会话导航 ──
    /** 会话被其他 QQ peer 绑定即占用；未归属的桌面会话允许切入 */
    isOccupiedByOther(key, sessionId) {
        for (const record of this.sessions.values()) {
            if (record.sessionId === sessionId && record.sessionKey !== key)
                return true;
        }
        return this.modelResolver.findSessionKeys(sessionId).some((owner) => owner !== key);
    }
    /** 列出宿主工作区（title + path），/sessions new 的错误提示用 */
    listWorkspaceRefs() {
        return this.host.listWorkspaces().map((workspace) => ({ title: workspace.title, path: workspace.path }));
    }
    /**
     * 按工作区分组列出会话（当前工作区置顶，当前会话标记 isCurrent）。
     * 数据源是宿主 workspaceRegistry 的会话账目——插件不自建会话历史，
     * 避免双写漂移；每组条数与组数有上限（QQ 单条消息有限长）。
     */
    async listSessionGroups(scope, peerId, caps = {}) {
        const key = this.sessionKey(scope, peerId);
        const workspaceCap = caps.workspaces ?? LIST_WORKSPACE_CAP;
        const sessionCap = caps.sessions ?? LIST_SESSION_CAP;
        const currentSessionId = this.sessions.get(key)?.sessionId ?? this.modelResolver.getSessionId(key);
        const currentPath = canonicalPath(this.effectiveWorkspacePath(key));
        const all = this.host.listWorkspaces();
        if (all.length === 0) {
            // 无工作区服务（宿主未组合 dsh-workspace，如 headless 组合）→ 回退到
            // 持久层枚举：平铺全部已存储会话，不分组。
            return this.listFallbackGroup(scope, peerId, sessionCap);
        }
        // 当前工作区排最前，其余保持注册表顺序（sort 稳定）
        const ordered = [...all].sort((a, b) => Number(canonicalPath(b.path) === currentPath) - Number(canonicalPath(a.path) === currentPath));
        // header 读取并行化，避免 5 组 × 8 条产生 40 次串行持久化 stat
        return Promise.all(ordered.slice(0, workspaceCap).map(async (workspace) => {
            const shown = workspace.sessionIds.slice(0, sessionCap);
            const truncated = workspace.sessionIds.length - shown.length;
            const currentRecord = this.sessions.get(key);
            const sessions = await Promise.all(shown.map(async (sessionId) => {
                const header = await this.host.sessionHeader(sessionId);
                // 当前活跃会话直接折叠内存事件（零 I/O）；其余走持久层前缀读取
                const title = currentRecord?.sessionId === sessionId
                    ? foldSessionDisplayTitle(this.host.sessionEvents(currentRecord.agent.session))
                    : await this.host.sessionTitle(sessionId);
                return {
                    sessionId,
                    createdAt: header?.createdAt,
                    agentPreset: header?.agentPreset,
                    isCurrent: sessionId === currentSessionId,
                    occupiedByOther: this.isOccupiedByOther(key, sessionId),
                    ...(title !== undefined ? { title } : {}),
                };
            }));
            return {
                path: workspace.path,
                title: workspace.title,
                isCurrentWorkspace: canonicalPath(workspace.path) === currentPath,
                sessions,
                truncated,
            };
        }));
    }
    /**
     * 无工作区服务时的回退列表：按持久层枚举已存储会话（过滤子代理会话），
     * 平铺成一个组。组不带新建入口——没有工作区可落。
     */
    async listFallbackGroup(scope, peerId, sessionCap) {
        const key = this.sessionKey(scope, peerId);
        const stored = await this.host.listStoredSessions();
        const candidates = stored
            .filter((session) => !session.isSubagent)
            .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
        if (candidates.length === 0)
            return [];
        const currentSessionId = this.sessions.get(key)?.sessionId ?? this.modelResolver.getSessionId(key);
        const shown = candidates.slice(0, sessionCap);
        const sessions = await Promise.all(shown.map(async (session) => {
            const digest = await this.host.sessionDigest(session.sessionId);
            return {
                sessionId: session.sessionId,
                ...(session.createdAt !== undefined ? { createdAt: session.createdAt } : {}),
                isCurrent: session.sessionId === currentSessionId,
                occupiedByOther: this.isOccupiedByOther(key, session.sessionId),
                ...(digest?.title !== undefined ? { title: digest.title } : {}),
            };
        }));
        return [{
                path: '',
                title: '全部会话',
                isCurrentWorkspace: false,
                sessions,
                truncated: candidates.length - shown.length,
                isFallback: true,
            }];
    }
    /**
     * 解析 /sessions <arg> 的目标：1 起始的序号（对齐列表渲染顺序，仅覆盖已
     * 展示范围）或完整/前缀会话 id（在全部工作区账目内匹配，多命中视为歧义）。
     */
    async resolveSessionTarget(scope, peerId, arg) {
        const trimmed = arg.trim();
        if (trimmed === '')
            return undefined;
        if (/^\d+$/.test(trimmed)) {
            const groups = await this.listSessionGroups(scope, peerId);
            const displayed = groups.flatMap((group) => group.sessions.map((session) => session.sessionId));
            const index = Number(trimmed);
            return index >= 1 && index <= displayed.length ? displayed[index - 1] : undefined;
        }
        const registered = this.host.listWorkspaces().flatMap((workspace) => [...workspace.sessionIds]);
        const matches = registered.filter((id) => id === trimmed || id.startsWith(trimmed));
        return matches.length === 1 ? matches[0] : undefined;
    }
    /**
     * 切换到指定会话（/sessions <id>）：写入 prefs 映射并释放当前 agent，
     * 下一条消息经 getOrCreate resume 目标会话。目标须在宿主工作区账目内。
     * 工作区偏好同步为目标会话的 cwd（已登记时），保证此后 /new 落在同一个工作区。
     */
    async switchSession(scope, peerId, targetSessionId) {
        const key = this.sessionKey(scope, peerId);
        return this.withSessionLock(key, async () => {
            if (!this.isRegisteredSession(targetSessionId)) {
                this.logger.warn(`switch to unregistered session refused: key=${key} target=${targetSessionId}`);
                return { ok: false, reason: 'unknown-session' };
            }
            const record = this.sessions.get(key);
            const currentId = record?.sessionId ?? this.modelResolver.getSessionId(key);
            if (currentId === targetSessionId) {
                const liveTitle = record !== undefined
                    ? foldSessionDisplayTitle(this.host.sessionEvents(record.agent.session))
                    : await this.host.sessionTitle(targetSessionId);
                return { ok: true, alreadyCurrent: true, ...(liveTitle !== undefined ? { title: liveTitle } : {}) };
            }
            // busy 守卫：当前会话正在生成时拒绝切换（与 /compact 一致）——
            // 否则切换会 cancel 掉正在跑的那一轮，用户已经拿到的半截输出被丢弃。
            if (record !== undefined && record.agent.status !== 'idle') {
                this.logger.info(`switch refused: session busy: key=${key} target=${targetSessionId}`);
                return { ok: false, reason: 'busy' };
            }
            if (this.isOccupiedByOther(key, targetSessionId)) {
                this.logger.warn(`switch to session occupied by another peer refused: key=${key} target=${targetSessionId}`);
                return { ok: false, reason: 'occupied' };
            }
            // 账目存在不等于日志仍在盘上；明确缺失时拒绝，避免 resume 失败后以同 id
            // 新建空白会话、静默顶掉用户想切回的历史。旧宿主无 stat 时保持既有降级。
            const exists = await this.host.sessionExists(targetSessionId);
            if (exists === false) {
                this.logger.warn(`switch to session missing on disk refused: key=${key} target=${targetSessionId}`);
                return { ok: false, reason: 'not-on-disk' };
            }
            // 磁盘校验有 await；不同 peer 可能同时抢同一个未归属会话。
            // 写映射前同步复查，后到的 peer 必须被拒绝（check+set 之间不再 yield）。
            if (this.isOccupiedByOther(key, targetSessionId)) {
                this.logger.warn(`session became occupied during switch: key=${key} target=${targetSessionId}`);
                return { ok: false, reason: 'occupied' };
            }
            this.modelResolver.setSessionId(key, targetSessionId);
            const header = await this.host.sessionHeader(targetSessionId);
            const workspace = header?.cwd !== undefined ? this.registeredWorkspacePath(header.cwd) : undefined;
            if (workspace !== undefined) {
                this.modelResolver.setWorkspace(key, workspace);
            }
            else {
                this.modelResolver.clearWorkspace(key);
            }
            this.workspaceDirs.delete(key);
            if (record) {
                this.sessions.delete(key);
                this.releasePrompt(record.agent);
                record.agent.cancel({ kind: 'user' });
                await record.handle.dispose().catch(() => { });
            }
            this.logger.info(`session switched: key=${key} -> ${targetSessionId}`);
            const digest = await this.host.sessionDigest(targetSessionId);
            // 目标会话的工作区显示名（已登记取 title；未登记回退目录名）
            const workspaceTitle = header?.cwd !== undefined ? this.workspaceNameOf(header.cwd) : undefined;
            return {
                ok: true,
                ...(digest?.title !== undefined ? { title: digest.title } : {}),
                ...(workspaceTitle !== undefined ? { workspaceTitle } : {}),
                ...(digest && digest.recent.length > 0 ? {
                    recentMessages: [...digest.recent],
                    earlierMessages: Math.max(0, digest.totalMessages - digest.recent.length),
                } : {}),
            };
        });
    }
    /**
     * 在指定工作区开新会话（/sessions new <工作区>）：写工作区偏好 + 铸新
     * 会话 id（/new 语义），下一条消息在新 cwd create。工作区须已登记。
     */
    async startNewInWorkspace(scope, peerId, workspaceRef) {
        const key = this.sessionKey(scope, peerId);
        return this.withSessionLock(key, async () => {
            let ref = workspaceRef.trim();
            // QQ 按钮只传组序号，不把绝对路径塞进 cmd-input 的 text 属性
            if (/^\d+$/.test(ref)) {
                const groups = await this.listSessionGroups(scope, peerId);
                const index = Number(ref);
                ref = index >= 1 && index <= groups.length ? groups[index - 1].path : '';
            }
            const workspace = this.host.listWorkspaces().find((candidate) => candidate.path === ref || candidate.title === ref);
            if (!workspace) {
                this.logger.warn(`new session in unknown workspace refused: key=${key} ref=${workspaceRef}`);
                return { ok: false, reason: 'unknown-workspace' };
            }
            // busy 守卫：当前会话正在生成时拒绝换工作区（与切换一致）
            const current = this.sessions.get(key);
            if (current !== undefined && current.agent.status !== 'idle') {
                this.logger.info(`new session refused: session busy: key=${key}`);
                return { ok: false, reason: 'busy' };
            }
            this.modelResolver.setWorkspace(key, workspace.path);
            this.workspaceDirs.delete(key);
            await this.removeUnlocked(key); // 铸新 id + 释放当前 agent（同锁，不重入）
            this.logger.info(`new session in workspace: key=${key} -> ${workspace.path}`);
            return { ok: true, path: workspace.path };
        });
    }
    // ── /permission：会话内权限切换 ──
    /**
     * 当前生效的权限 knob：活跃会话事件（实际值）> per-peer 偏好（新会话默认）。
     * 两者皆无 → source 'default'（跟随宿主部署配置）。
     */
    getPermissionStatus(scope, peerId) {
        const key = this.sessionKey(scope, peerId);
        const record = this.sessions.get(key);
        if (record) {
            const knobs = this.host.readPermissionKnobs(record.agent.session);
            if (knobs)
                return { knobs, source: 'session', active: true };
        }
        const pref = this.modelResolver.getPermission(key);
        if (pref)
            return { knobs: pref, source: 'pref', active: record !== undefined };
        return { source: 'default', active: record !== undefined };
    }
    /**
     * 切换权限：活跃会话立即 append knob 事件生效（durable，重启重放保留）；
     * 同时持久化为 per-peer 偏好，/new 后的新会话沿用（knob 事件随旧会话归档）。
     * 宿主策略模块不可用（最小组合）时 live 应用失败，偏好仍已保存。
     */
    async setPermission(scope, peerId, knobs, revive) {
        const key = this.sessionKey(scope, peerId);
        return this.withSessionLock(key, async () => {
            this.modelResolver.setPermission(key, knobs);
            let record = this.sessions.get(key);
            if (!record && revive) {
                try {
                    // 不等待下一条消息：命令本身先恢复/创建会话，再立即 append knob。
                    // mutation 屏障已阻止新消息进入 openSession，这里直接复用打开流程。
                    record = await this.openSession(key, scope, peerId, revive.senderId, revive.replyTarget);
                }
                catch (err) {
                    this.logger.warn(`permission revive failed: key=${key} err=${errorText(err)}`);
                    return { ok: false, reason: 'apply-failed' };
                }
            }
            if (!record) {
                this.logger.info(`permission pref saved (applies on next session open): key=${key} → ${knobs.sandbox}+${knobs.approval}`);
                return { ok: true, appliedLive: false };
            }
            const current = this.host.readPermissionKnobs(record.agent.session);
            const applied = current?.sandbox === knobs.sandbox && current.approval === knobs.approval
                ? true
                : await this.host.applyPermissionKnobs(record.agent.session, knobs);
            if (!applied) {
                this.logger.warn(`permission apply failed on live session: key=${key}`);
                return { ok: false, reason: 'apply-failed' };
            }
            this.logger.info(`permission switched: key=${key} → ${knobs.sandbox}+${knobs.approval}`);
            return { ok: true, appliedLive: true };
        });
    }
    /**
     * 清除 per-peer 权限偏好（/permission reset）：新会话回到宿主部署默认。
     * 活跃会话已 append 的 knob 事件是 durable 日志，无法回收——当前会话保持
     * 现状直到 /new（命令文案已说明）。
     */
    clearPermission(scope, peerId) {
        return this.modelResolver.clearPermission(this.sessionKey(scope, peerId));
    }
    /**
     * 回复标题头：`**工作区名 - 会话名**`（粗体），出站链路每回合注入一次。
     * 工作区名取自 live Session 的 durable header.cwd（零 I/O），经注册表匹配显示名，
     * 未登记回退目录名；会话名来自内存事件实时折叠（标题更新下一回合自然生效）。
     * 两部分都缺省才返回 undefined——调用方干净降级，不带前缀。
     */
    replyHeaderLine(sessionId) {
        const agent = this.agents.get(sessionId);
        if (!agent)
            return undefined;
        const title = foldSessionDisplayTitle(this.host.sessionEvents(agent.session));
        const cwd = agent.session.header?.cwd;
        const workspaceName = cwd !== undefined ? this.workspaceNameOf(cwd) : undefined;
        const parts = [workspaceName, title].filter((part) => part !== undefined);
        if (parts.length === 0)
            return undefined;
        return `**${parts.map(part => clipTitle(part, 24)).join(' - ')}**`;
    }
    /** 会话 cwd 对应的工作区显示名：注册表命中取 title；未登记回退目录名 */
    workspaceNameOf(cwd) {
        const registered = this.registeredWorkspacePath(cwd);
        if (registered !== undefined) {
            const workspace = this.host.listWorkspaces().find(w => w.path === registered);
            if (workspace !== undefined)
                return workspace.title;
        }
        const base = basename(cwd);
        return base !== '' && base !== '/' ? base : undefined;
    }
    /**
     * 当前位置标签（与回复头同格式）：live 会话从内存事件折叠；
     * 会话已被闲置回收时，从持久层读标题与 header.cwd 还原。
     * 两部分都缺省返回 undefined。
     */
    async currentLocationHeader(scope, peerId) {
        const key = this.sessionKey(scope, peerId);
        const record = this.sessions.get(key);
        if (record !== undefined) {
            return this.replyHeaderLine(record.sessionId);
        }
        const sessionId = this.modelResolver.getSessionId(key);
        if (sessionId === undefined)
            return undefined;
        const digest = await this.host.sessionDigest(sessionId);
        const header = await this.host.sessionHeader(sessionId);
        const title = digest?.title;
        const workspaceName = header?.cwd !== undefined ? this.workspaceNameOf(header.cwd) : undefined;
        const parts = [workspaceName, title].filter((part) => part !== undefined);
        if (parts.length === 0)
            return undefined;
        return `**${parts.map(part => clipTitle(part, 24)).join(' - ')}**`;
    }
    async disposeAll() {
        this.evictor.dispose();
        const records = [...this.sessions.values()];
        this.sessions.clear();
        for (const record of records) {
            this.releasePrompt(record.agent);
            record.agent.cancel({ kind: 'user' });
        }
        await Promise.allSettled(records.map((r) => r.handle.dispose()));
        this.disposing.clear();
        this.failureNoticeAt.clear();
        this.logger.info(`all sessions disposed (count=${records.length})`);
    }
    get size() {
        return this.sessions.size;
    }
}
/** realpath 规范化；路径不存在时保留原值（由后续存在性/登记校验处理） */
function canonicalPath(path) {
    try {
        return realpathSync(path);
    }
    catch {
        return path;
    }
}
/** 错误文案（日志用） */
function errorText(err) {
    return err instanceof Error ? err.message : String(err);
}
/** 从消息对象中提取纯文本（用于导出/统计） */
function extractMessageText(message) {
    const blocks = message?.content;
    if (!blocks || !Array.isArray(blocks))
        return '';
    const parts = [];
    for (const block of blocks) {
        if (block.type === 'text' && block.text) {
            parts.push(block.text);
        }
    }
    return parts.join('\n').trim();
}
//# sourceMappingURL=session-manager.js.map