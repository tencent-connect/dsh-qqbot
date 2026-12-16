/**
 * PrefsStore — per-peer 会话偏好持久化（模型 + preset + 工作区 + 权限）
 *
 * 隔离文件 I/O 操作，便于单元测试时 mock。
 * 存储路径：~/.dsh-qqbot/model-prefs.json（全局共享，多实例/多进程共存）。
 *
 * 并发安全（该文件存在多个写者——同进程多 bot 实例、跨进程多 profile）：
 * - 原子写：同目录临时文件 + rename，崩溃不留半份文件；
 * - 写前合并：重读磁盘，保留其他写者的条目，内存覆盖同 key（本进程视角权威）；
 * - 删除墓碑：本进程显式删除的 key 在合并时压住磁盘旧值，防止「删除被并发写复活」。
 */
import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { PLUGIN_HOME } from '../shared/dirs.ts';
import type { ModelRoute, PermissionPrefs } from './types.ts';

/** 日志回调（可选） */
type DebugFn = (msg: string) => void;
/** 持久化异常回调（可选，应接 warn 级日志——映射丢失影响会话连续性，需可见） */
type ErrorFn = (msg: string) => void;

/** 隔离偏好文件结构 */
interface PrefsFile {
  overrides: Record<string, ModelRoute>;
  /** sessionKey → 最新 sessionId（fork 后更新，用于重启后恢复到 fork 后的会话） */
  sessionIds: Record<string, string>;
  /** sessionKey → preset id（per-peer preset 覆盖） */
  presets: Record<string, string>;
  /** sessionKey → 工作区绝对路径（per-peer 下次 create 的工作区） */
  workspaces: Record<string, string>;
  /** sessionKey → 权限偏好（per-peer 新会话的 sandbox + approval 默认） */
  permissions: Record<string, PermissionPrefs>;
}

/** 各段的删除墓碑（key 集合），合并时用于压住磁盘上的旧值 */
interface Tombstones {
  overrides: Set<string>;
  sessionIds: Set<string>;
  presets: Set<string>;
  workspaces: Set<string>;
  permissions: Set<string>;
}

export class PrefsStore {
  /** per-peer 模型偏好（内存态） */
  private overrides = new Map<string, ModelRoute>();
  /** per-peer 最新 sessionId（fork 后更新，内存态） */
  private sessionIds = new Map<string, string>();
  /** sessionIds 的反向索引（sessionId → sessionKey），与 sessionIds 同步维护 */
  private sessionKeys = new Map<string, string>();
  /** per-peer preset 偏好（内存态） */
  private presets = new Map<string, string>();
  /** per-peer 工作区偏好（内存态；下次 create 的 cwd） */
  private workspaces = new Map<string, string>();
  /** per-peer 权限偏好（内存态；新会话的 sandbox + approval 默认） */
  private permissions = new Map<string, PermissionPrefs>();
  /** 本进程显式删除的 key（防止并发合并把删除复活） */
  private deleted: Tombstones = {
    overrides: new Set(),
    sessionIds: new Set(),
    presets: new Set(),
    workspaces: new Set(),
    permissions: new Set(),
  };
  /** 隔离偏好文件路径 */
  private readonly prefsPath: string;
  private readonly debugLog?: DebugFn;
  private readonly onError?: ErrorFn;

  constructor(debugLog?: DebugFn, options?: { path?: string; onError?: ErrorFn }) {
    this.prefsPath = options?.path ?? resolve(PLUGIN_HOME, 'model-prefs.json');
    this.debugLog = debugLog;
    this.onError = options?.onError;
    this.load();
  }

  // ── Override 操作 ──

  getOverride(sessionKey: string): ModelRoute | undefined {
    return this.overrides.get(sessionKey);
  }

  setOverride(sessionKey: string, route: ModelRoute): void {
    this.overrides.set(sessionKey, route);
    this.deleted.overrides.delete(sessionKey);
    this.write();
  }

  clearOverride(sessionKey: string): boolean {
    const deleted = this.overrides.delete(sessionKey);
    if (deleted) {
      this.deleted.overrides.add(sessionKey);
      this.write();
    }
    return deleted;
  }

  hasOverride(sessionKey: string): boolean {
    return this.overrides.has(sessionKey);
  }

  // ── SessionId 操作 ──

  getSessionId(sessionKey: string): string | undefined {
    return this.sessionIds.get(sessionKey);
  }

  /**
   * sessionId → sessionKey（O(1) 反向索引）。出站只拿到会话 id 时，用来找回 QQ 对端。
   * 只反映本进程内存视角；其他写者后写入的映射在下次 load 前不可见。
   */
  findSessionKey(sessionId: string): string | undefined {
    return this.sessionKeys.get(sessionId);
  }

  /** 返回映射到同一会话的全部 sessionKey（跨 peer 占用保护需要识别多重绑定） */
  findSessionKeys(sessionId: string): string[] {
    const keys: string[] = [];
    for (const [key, mappedId] of this.sessionIds.entries()) {
      if (mappedId === sessionId) keys.push(key);
    }
    return keys;
  }

  setSessionId(sessionKey: string, sessionId: string): void {
    this.unindexSessionId(sessionKey);
    this.sessionIds.set(sessionKey, sessionId);
    this.sessionKeys.set(sessionId, sessionKey);
    this.deleted.sessionIds.delete(sessionKey);
    this.write();
  }

  clearSessionId(sessionKey: string): boolean {
    this.unindexSessionId(sessionKey);
    const deleted = this.sessionIds.delete(sessionKey);
    if (deleted) {
      this.deleted.sessionIds.add(sessionKey);
      this.write();
    }
    return deleted;
  }

  // ── Preset 操作 ──

  getPreset(sessionKey: string): string | undefined {
    return this.presets.get(sessionKey);
  }

  setPreset(sessionKey: string, presetId: string): void {
    this.presets.set(sessionKey, presetId);
    this.deleted.presets.delete(sessionKey);
    this.write();
  }

  clearPreset(sessionKey: string): boolean {
    const deleted = this.presets.delete(sessionKey);
    if (deleted) {
      this.deleted.presets.add(sessionKey);
      this.write();
    }
    return deleted;
  }

  // ── Workspace 操作 ──

  getWorkspace(sessionKey: string): string | undefined {
    return this.workspaces.get(sessionKey);
  }

  setWorkspace(sessionKey: string, path: string): void {
    this.workspaces.set(sessionKey, path);
    this.deleted.workspaces.delete(sessionKey);
    this.write();
  }

  clearWorkspace(sessionKey: string): boolean {
    const deleted = this.workspaces.delete(sessionKey);
    if (deleted) {
      this.deleted.workspaces.add(sessionKey);
      this.write();
    }
    return deleted;
  }

  // ── Permission 操作 ──

  getPermission(sessionKey: string): PermissionPrefs | undefined {
    return this.permissions.get(sessionKey);
  }

  setPermission(sessionKey: string, prefs: PermissionPrefs): void {
    this.permissions.set(sessionKey, { sandbox: prefs.sandbox, approval: prefs.approval });
    this.deleted.permissions.delete(sessionKey);
    this.write();
  }

  clearPermission(sessionKey: string): boolean {
    const deleted = this.permissions.delete(sessionKey);
    if (deleted) {
      this.deleted.permissions.add(sessionKey);
      this.write();
    }
    return deleted;
  }

  // ── 私有方法 ──

  /** 移除 sessionKey 当前指向的反向索引（仅当索引仍归属该 key） */
  private unindexSessionId(sessionKey: string): void {
    const previous = this.sessionIds.get(sessionKey);
    if (previous !== undefined && this.sessionKeys.get(previous) === sessionKey) {
      this.sessionKeys.delete(previous);
    }
  }

  private load(): void {
    try {
      if (!existsSync(this.prefsPath)) return;
      const content = readFileSync(this.prefsPath, 'utf8');
      const data = JSON.parse(content) as PrefsFile;
      if (data.overrides && typeof data.overrides === 'object') {
        for (const [key, route] of Object.entries(data.overrides)) {
          if (route.provider && route.model) {
            this.overrides.set(key, {
              provider: route.provider,
              model: route.model,
              // 旧版本偏好文件没有推理强度；非字符串的值视为损坏，按默认强度处理
              ...(typeof route.reasoningEffort === 'string' && route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
            });
          }
        }
      }
      if (data.sessionIds && typeof data.sessionIds === 'object') {
        for (const [key, sessionId] of Object.entries(data.sessionIds)) {
          if (typeof sessionId === 'string' && sessionId) {
            this.sessionIds.set(key, sessionId);
            this.sessionKeys.set(sessionId, key);
          }
        }
      }
      if (data.presets && typeof data.presets === 'object') {
        for (const [key, presetId] of Object.entries(data.presets)) {
          if (typeof presetId === 'string' && presetId) {
            this.presets.set(key, presetId);
          }
        }
      }
      if (data.workspaces && typeof data.workspaces === 'object') {
        for (const [key, dir] of Object.entries(data.workspaces)) {
          if (typeof dir === 'string' && dir) {
            this.workspaces.set(key, dir);
          }
        }
      }
      if (data.permissions && typeof data.permissions === 'object') {
        for (const [key, prefs] of Object.entries(data.permissions)) {
          if (prefs && typeof prefs === 'object'
            && typeof prefs.sandbox === 'string' && prefs.sandbox
            && typeof prefs.approval === 'string' && prefs.approval) {
            this.permissions.set(key, { sandbox: prefs.sandbox, approval: prefs.approval });
          }
        }
      }
    } catch (err) {
      const msg = `loadPrefs failed: ${err instanceof Error ? err.message : String(err)}`;
      // 解析失败（半截 JSON 等）意味着 sessionKey→sessionId 映射丢失，
      // 会话将回退固定 id——影响连续性，必须可见而非仅 debug
      this.onError?.(msg);
      this.debugLog?.(msg);
    }
  }

  /**
   * 读取磁盘当前状态用于合并。
   *
   * 不存在 → null（首次写）；损坏（半截 JSON 等）→ 先备份原文件再返回 null：
   * 损坏文件通常只是尾部截断，前面的映射条目往往完好，直接覆盖会把它们一并
   * 丢掉（用户表现为「QQ 里丢上下文」且无从恢复）。备份保留一份人工可救的证据。
   */
  private readDiskState(): PrefsFile | null {
    if (!existsSync(this.prefsPath)) return null;
    let raw: string;
    try {
      raw = readFileSync(this.prefsPath, 'utf8');
    } catch {
      return null; // 读不到（权限/并发删除）：按首次写处理，不备份
    }
    try {
      const data = JSON.parse(raw) as PrefsFile;
      if (typeof data !== 'object' || data === null) throw new Error('not an object');
      return data;
    } catch {
      this.backupCorrupted(raw);
      return null;
    }
  }

  /** 损坏文件只备份一次（避免每次写入都产生新备份），失败不阻断写入 */
  private corruptedBackedUp = false;
  private backupCorrupted(raw: string): void {
    if (this.corruptedBackedUp) return;
    this.corruptedBackedUp = true;
    const backupPath = `${this.prefsPath}.corrupted.${Date.now()}`;
    try {
      writeFileSync(backupPath, raw, 'utf8');
      this.onError?.(`model-prefs.json 损坏，已备份原文件到 ${backupPath}（会话映射可能丢失，可从备份人工恢复）`);
    } catch (err) {
      this.onError?.(`model-prefs.json 损坏且备份失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 合并内存与磁盘（内存覆盖同 key，磁盘独有的其他写者条目保留，墓碑 key 除外） */
  private mergeDisk(disk: PrefsFile | null): PrefsFile {
    const pick = <T>(mem: Map<string, T>, diskMap: Record<string, T> | undefined, tomb: Set<string>): Record<string, T> => {
      const out = Object.fromEntries(mem.entries());
      if (diskMap && typeof diskMap === 'object') {
        for (const [key, value] of Object.entries(diskMap)) {
          if (key in out || tomb.has(key)) continue;
          out[key] = value;
        }
      }
      return out;
    };
    return {
      overrides: pick(this.overrides, disk?.overrides, this.deleted.overrides),
      sessionIds: pick(this.sessionIds, disk?.sessionIds, this.deleted.sessionIds),
      presets: pick(this.presets, disk?.presets, this.deleted.presets),
      workspaces: pick(this.workspaces, disk?.workspaces, this.deleted.workspaces),
      permissions: pick(this.permissions, disk?.permissions, this.deleted.permissions),
    };
  }

  private write(): void {
    try {
      mkdirSync(dirname(this.prefsPath), { recursive: true });
      const data = this.mergeDisk(this.readDiskState());
      // 原子写：同目录临时文件 + rename（同分区保证原子，崩溃不留半份文件）。
      // tmp 名带进程+随机后缀：跨进程并发写时各自的临时文件互不覆盖，
      // rename 只会带走自己写的那份（固定名会让 A 的 rename 落盘 B 的内容）
      const tmpPath = `${this.prefsPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
        renameSync(tmpPath, this.prefsPath);
      } catch (err) {
        try { unlinkSync(tmpPath); } catch { /* 临时文件可能不存在 */ }
        throw err;
      }
    } catch (err) {
      const msg = `writePrefs failed: ${err instanceof Error ? err.message : String(err)}`;
      this.onError?.(msg);
      this.debugLog?.(msg);
    }
  }
}
