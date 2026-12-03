import { MESSAGE_HANDLING_MODES, type MessageHandlingMode } from '../shared/message-handling-mode.ts';

/** Editable QQ settings and field-level draft reconciliation. */
export interface AccessControlWire {
  c2cMode: 'open' | 'allowlist' | 'disabled';
  c2cAllow: string[];
  commandMode?: 'open' | 'allowlist' | 'disabled';
  groupMode: 'open' | 'allowlist' | 'disabled';
  groupAllow: string[];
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
  preset?: string;
  groupPrompt?: string;
  directPrompt?: string;
  messageHandlingMode?: MessageHandlingMode;
  access?: AccessControlWire;
  cwd?: string;
}

const EDITABLE_KEYS = ['access', 'requireMention', 'streaming', 'showToolResults', 'debug',
  'provider', 'model', 'preset', 'groupPrompt', 'directPrompt', 'messageHandlingMode', 'cwd'] as const;
const ACCESS_KEYS = ['c2cMode', 'c2cAllow', 'groupMode', 'groupAllow', 'commandMode'] as const;

export const DEFAULT_ACCESS: AccessControlWire = {
  c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [], commandMode: 'open',
};

function equal(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Preserve raw textarea lines while editing; normalize only the submitted snapshot. */
export function normalizeConfig(form: ConfigWire): ConfigWire {
  // 服务端保存前会去掉 cwd 首尾空白，这里同样处理，保证保存后的回读结果能与提交值对上。
  const normalized: ConfigWire = form.cwd === undefined ? { ...form } : { ...form, cwd: form.cwd.trim() };
  if (form.access === undefined) return normalized;
  const lines = (values: string[]): string[] => [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  return {
    ...normalized,
    access: { ...form.access, c2cAllow: lines(form.access.c2cAllow), groupAllow: lines(form.access.groupAllow) },
  };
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
    for (const key of ['appId', 'accessRevision', 'provider', 'model', 'preset', 'groupPrompt', 'directPrompt', 'cwd']) {
      if (fields[key] !== undefined && typeof fields[key] !== 'string') return false;
    }
    for (const key of ['requireMention', 'streaming', 'showToolResults', 'debug']) {
      if (fields[key] !== undefined && typeof fields[key] !== 'boolean') return false;
    }
    if (fields.messageHandlingMode !== undefined
      && !MESSAGE_HANDLING_MODES.includes(String(fields.messageHandlingMode) as MessageHandlingMode)) return false;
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
