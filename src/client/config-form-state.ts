import { MESSAGE_HANDLING_MODES, type MessageHandlingMode } from '../shared/message-handling-mode.ts';

/** Editable QQ settings and field-level draft reconciliation. */
export interface AccessControlWire {
  c2cMode: 'open' | 'allowlist' | 'disabled';
  c2cAllow: string[];
  commandMode?: 'open' | 'allowlist' | 'disabled';
  groupMode: 'open' | 'allowlist' | 'disabled';
  groupAllow: string[];
}

/** 视觉理解在设置页可编辑的子集（服务端只回显并接受这三个键） */
export interface VisionWire {
  enabled: boolean;
  provider: string;
  model: string;
}

/** 附件发送在设置页可编辑的子集 */
export interface SendFileWire {
  extraRoots: string[];
}

/** Credential secrets are never included in the browser settings response. */
export interface ConfigWire {
  accessRevision?: string;
  appId?: string;
  requireMention?: boolean;
  streaming?: boolean;
  showToolResults?: boolean;
  debug?: boolean;
  provider?: string;
  model?: string;
  /** 默认思考级别（推理强度 id）；空串表示使用模型默认值 */
  reasoningEffort?: string;
  preset?: string;
  groupPrompt?: string;
  directPrompt?: string;
  messageHandlingMode?: MessageHandlingMode;
  access?: AccessControlWire;
  cwd?: string;
  sessionIdleTimeout?: number;
  vision?: VisionWire;
  sendFile?: SendFileWire;
}

const EDITABLE_KEYS = ['access', 'requireMention', 'streaming', 'showToolResults', 'debug',
  'provider', 'model', 'reasoningEffort', 'preset', 'groupPrompt', 'directPrompt', 'messageHandlingMode', 'cwd',
  'sessionIdleTimeout', 'vision', 'sendFile'] as const;
const ACCESS_KEYS = ['c2cMode', 'c2cAllow', 'groupMode', 'groupAllow', 'commandMode'] as const;

export const DEFAULT_ACCESS: AccessControlWire = {
  c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [], commandMode: 'open',
};

/** 与 ConfigSchema 的 vision 默认值一致（未启用、未选模型） */
export const DEFAULT_VISION: VisionWire = { enabled: false, provider: '', model: '' };

function equal(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Preserve raw textarea lines while editing; normalize only the submitted snapshot. */
export function normalizeConfig(form: ConfigWire): ConfigWire {
  // 服务端保存前会去掉 cwd 首尾空白，这里同样处理，保证保存后的回读结果能与提交值对上。
  const normalized: ConfigWire = form.cwd === undefined ? { ...form } : { ...form, cwd: form.cwd.trim() };
  if (form.reasoningEffort !== undefined) normalized.reasoningEffort = form.reasoningEffort.trim();
  // 同理：服务端对 vision.provider/model 去空白，对 extraRoots 去空白、丢空行、去重
  if (form.vision !== undefined) {
    normalized.vision = { enabled: form.vision.enabled, provider: form.vision.provider.trim(), model: form.vision.model.trim() };
  }
  if (form.sendFile !== undefined) {
    normalized.sendFile = { extraRoots: lines(form.sendFile.extraRoots) };
  }
  if (form.access === undefined) return normalized;
  return {
    ...normalized,
    access: { ...form.access, c2cAllow: lines(form.access.c2cAllow), groupAllow: lines(form.access.groupAllow) },
  };
}

function lines(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

/** 与服务端一致：extraRoots 条目数上限 */
export const MAX_EXTRA_ROOTS = 32;

/**
 * 单个目录的前端校验，规则与服务端一致：绝对路径，或以 `~` / `~/` 开头。
 * 返回错误文案；合法返回 null。这里只为输入体验，服务端仍会独立校验。
 */
export function extraRootError(value: string): string | null {
  const path = value.trim();
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return '目录不能包含控制字符';
  if (path.length > 4096) return '目录过长';
  if (path === '~' || path.startsWith('~/')) return null;
  // 绝对路径：POSIX、Windows 盘符（X:\ 或 X:/）、UNC（\\server\share）
  if (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')) return null;
  return '请输入绝对路径，或以 ~ 开头（如 ~/projects）';
}

/** 追加一条目录：合法且未重复才加入，否则原样返回并给出错误文案 */
export function addExtraRoot(list: readonly string[], value: string): { roots: string[]; error: string | null } {
  const error = extraRootError(value);
  if (error !== null) return { roots: [...list], error };
  const path = value.trim();
  if (list.includes(path)) return { roots: [...list], error: '该目录已在列表中' };
  if (list.length >= MAX_EXTRA_ROOTS) return { roots: [...list], error: `最多添加 ${MAX_EXTRA_ROOTS} 个目录` };
  return { roots: [...list, path], error: null };
}

/** 覆盖面过大的目录：整个家目录或根目录，其下所有文件都能被机器人读取并发送 */
export function isBroadRoot(path: string): boolean {
  return path === '~' || path === '/';
}

const MS_PER_MINUTE = 60_000;

/** 「回收闲置会话」开关打开时的初始时长，沿用旧版默认的 30 分钟 */
export const DEFAULT_IDLE_TIMEOUT_MS = 30 * MS_PER_MINUTE;

/** 设置页可选的闲置时长预设（毫秒）：15 分钟到 1 天 */
export const IDLE_TIMEOUT_PRESETS_MS: readonly number[] = [15, 30, 60, 120, 360, 720, 1440].map((minutes) => minutes * MS_PER_MINUTE);

/** 毫秒 → 分钟数值（保留小数，手写的非整分钟配置也能换算） */
function idleTimeoutMinutes(ms: number): number {
  return ms / MS_PER_MINUTE;
}

/** 时长显示：整天为「天」，整小时为「小时」，其余为「分钟」 */
export function idleTimeoutLabel(ms: number): string {
  // 手写的非整分钟值：分钟数最多保留 1 位小数，避免显示浮点尾数；不足 0.05 分钟按毫秒显示
  const minutes = Math.round(idleTimeoutMinutes(ms) * 10) / 10;
  if (minutes === 0) return `${ms} 毫秒`;
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)} 天`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时`;
  return `${minutes} 分钟`;
}

/**
 * 时长下拉的选项：预设值，加上当前配置里手写的非预设值（标记为「自定义」），
 * 让下拉如实显示已保存的值。按时长升序。
 */
export function idleTimeoutOptions(currentMs: number): Array<{ value: number; label: string }> {
  const values = [...IDLE_TIMEOUT_PRESETS_MS];
  if (currentMs > 0 && !values.includes(currentMs)) values.push(currentMs);
  return values.sort((a, b) => a - b).map((value) => ({
    value,
    label: IDLE_TIMEOUT_PRESETS_MS.includes(value) ? idleTimeoutLabel(value) : `自定义（${idleTimeoutLabel(value)}）`,
  }));
}

/** Build the writable difference; account and unrecognized response fields are never submitted. */
export function configPatch(baseline: ConfigWire, form: ConfigWire): Partial<ConfigWire> {
  const changed: Partial<ConfigWire> = {};
  for (const key of EDITABLE_KEYS) {
    if (!equal(form[key], baseline[key])) Object.assign(changed, { [key]: form[key] });
  }
  return changed;
}

export function isConfigDirty(baseline: ConfigWire, form: ConfigWire): boolean {
  return Object.keys(configPatch(baseline, form)).length > 0;
}

/**
 * 设置页把「提供方」「模型」合并成一个输入项，值为 `provider/model`。
 * 只有提供方时保留尾部斜杠（`provider/`），便于继续输入模型名。
 */
export function modelRefOf(form: ConfigWire): string {
  const provider = form.provider ?? '';
  return provider === '' ? form.model ?? '' : `${provider}/${form.model ?? ''}`;
}

/**
 * 拆回宿主配置的两个键。不含斜杠时视为模型 id（提供方继承 DSH 默认），
 * 空值则两者都继承；模型 id 自身可含斜杠（如 openrouter 的 `deepseek/deepseek-chat`）。
 */
export function parseModelRef(ref: string): { provider: string; model: string } {
  const trimmed = ref.trim();
  const slash = trimmed.indexOf('/');
  return slash > 0
    ? { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) }
    : { provider: '', model: trimmed };
}

/** 「思考级别」下拉的一个选项；空值为「使用模型默认」 */
export interface ReasoningEffortChoice {
  value: string;
  label: string;
}

/**
 * 组装设置页「思考级别」下拉的选项（按宿主给出的顺序，低 → 高）：
 * - 空值 = 使用模型默认；能取到默认级别时在文案里标出
 * - 当前配置值不在候选里（手写配置、宿主目录变化）时原样保留为一个选项，
 *   避免打开设置页后值在下拉里找不到而被静默改掉
 */
export function reasoningEffortOptions(
  efforts: readonly { id: string; name?: string }[],
  current: string,
  defaultEffort?: string,
): ReasoningEffortChoice[] {
  const nameOf = (id: string): string => efforts.find((effort) => effort.id === id)?.name ?? id;
  const options: ReasoningEffortChoice[] = [{
    value: '',
    label: defaultEffort === undefined ? '模型默认' : `模型默认（${nameOf(defaultEffort)}）`,
  }];
  for (const effort of efforts) {
    options.push({ value: effort.id, label: effort.name ?? effort.id });
  }
  if (current !== '' && !efforts.some((effort) => effort.id === current)) {
    options.push({ value: current, label: `${current}（当前配置）` });
  }
  return options;
}

/** Refresh untouched fields while preserving local edits, including individual access fields. */
export function rebaseConfig(baseline: ConfigWire, form: ConfigWire, incoming: ConfigWire): ConfigWire {
  const rebased = { ...incoming };
  for (const key of EDITABLE_KEYS) {
    if (key !== 'access' && !equal(form[key], baseline[key])) Object.assign(rebased, { [key]: form[key] });
  }
  if (form.access !== undefined && !equal(form.access, baseline.access)) {
    const access = { ...(incoming.access ?? DEFAULT_ACCESS) };
    for (const key of ACCESS_KEYS) {
      if (!equal(form.access[key], baseline.access?.[key])) Object.assign(access, { [key]: form.access[key] });
    }
    rebased.access = access;
  }
  return rebased;
}

/** A saved draft contains only the settings edited by this tab, never credentials. */
export interface ConfigDraft {
  baseline: ConfigWire;
  form: ConfigWire;
}

/** Pick the supported fields so stored browser drafts cannot retain a future secret response field. */
export function configDraft(baseline: ConfigWire, form: ConfigWire): ConfigDraft {
  const pick = (source: ConfigWire): ConfigWire => {
    const value: ConfigWire = {};
    if (source.appId !== undefined) value.appId = source.appId;
    if (source.accessRevision !== undefined) value.accessRevision = source.accessRevision;
    for (const key of EDITABLE_KEYS) {
      if (source[key] !== undefined) Object.assign(value, { [key]: source[key] });
    }
    return value;
  };
  return { baseline: pick(baseline), form: pick(form) };
}

/** Ignore malformed tab storage instead of rendering unchecked field values. */
export function parseConfigDraft(value: unknown): ConfigDraft | undefined {
  const validConfig = (candidate: unknown): candidate is ConfigWire => {
    if (candidate === null || typeof candidate !== 'object') return false;
    const fields = candidate as Record<string, unknown>;
    for (const key of ['appId', 'accessRevision', 'provider', 'model', 'reasoningEffort', 'preset', 'groupPrompt', 'directPrompt', 'cwd']) {
      if (fields[key] !== undefined && typeof fields[key] !== 'string') return false;
    }
    for (const key of ['requireMention', 'streaming', 'showToolResults', 'debug']) {
      if (fields[key] !== undefined && typeof fields[key] !== 'boolean') return false;
    }
    // 草稿只要求是有限数字：配置文件里手写的 -1（不回收）或超出设置页范围的值是合法的已保存配置，
    // 按范围校验会让整份草稿被丢弃；取值范围由服务端保存时校验
    const idleTimeout = fields.sessionIdleTimeout;
    if (idleTimeout !== undefined && (typeof idleTimeout !== 'number' || !Number.isFinite(idleTimeout))) return false;
    if (fields.messageHandlingMode !== undefined
      && !MESSAGE_HANDLING_MODES.includes(String(fields.messageHandlingMode) as MessageHandlingMode)) return false;
    // 形态不符的嵌套对象直接丢弃草稿：normalizeConfig 依赖这些字段存在且类型正确
    const vision = fields.vision;
    if (vision !== undefined) {
      if (vision === null || typeof vision !== 'object' || Array.isArray(vision)) return false;
      const { enabled, provider, model } = vision as Partial<VisionWire>;
      if (typeof enabled !== 'boolean' || typeof provider !== 'string' || typeof model !== 'string') return false;
    }
    const sendFile = fields.sendFile;
    if (sendFile !== undefined) {
      if (sendFile === null || typeof sendFile !== 'object' || Array.isArray(sendFile)) return false;
      const { extraRoots } = sendFile as Partial<SendFileWire>;
      if (!Array.isArray(extraRoots) || !extraRoots.every((entry: unknown) => typeof entry === 'string')) return false;
    }
    if (fields.access !== undefined) {
      if (fields.access === null || typeof fields.access !== 'object') return false;
      const access = fields.access as Record<string, unknown>;
      for (const key of ['c2cMode', 'groupMode']) {
        if (!['open', 'allowlist', 'disabled'].includes(String(access[key]))) return false;
      }
      if (access.commandMode !== undefined && (typeof access.commandMode !== 'string' || !['open', 'allowlist', 'disabled'].includes(access.commandMode))) return false;
      for (const key of ['c2cAllow', 'groupAllow']) {
        if (!Array.isArray(access[key]) || !access[key].every((entry: unknown) => typeof entry === 'string')) return false;
      }
    }
    return true;
  };
  if (value === null || typeof value !== 'object') return undefined;
  const stored = value as Record<string, unknown>;
  return validConfig(stored.baseline) && validConfig(stored.form)
    ? configDraft(stored.baseline, stored.form)
    : undefined;
}
