/**
 * QQ 机器人配置面板 — 必要配置的 UI 编辑
 *
 * 使用宿主公共 Switch、SegmentedControl、Button 与目录菜单；多行草稿保留普通 textarea。
 *
 * 数据流：GET /qqbot/im-qqbot/config 回显当前生效配置（appSecret
 * 已由宿主剔除）→ 表单编辑 → dirty diff → POST 仅提交变更键 →
 * 宿主白名单 + Schema 校验 → 最小写入 profile patch → HMR 重载生效。
 *
 * 保留上游的回复、模型与提示词设置，并管理账号访问范围。
 */
import { createElement, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Button, IconChevronDownOutlineRegular, Input, Switch, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives';

import { rpcCall, RpcError } from './rpc.ts';
import { CONFIG_METHODS, CONFIG_RPC_ENDPOINT, RPC_ERROR_CODES, type ModelCatalogResult, type ModelReasoningResult } from '../shared/rpc-protocol.ts';
import { configDraft, configPatch, DEFAULT_ACCESS, DEFAULT_VISION, isConfigDirty, modelRefOf, normalizeConfig, parseConfigDraft, parseModelRef, reasoningEffortOptions, rebaseConfig, type AccessControlWire, type ConfigDraft, type ConfigWire } from './config-form-state.ts';
import type { MessageHandlingMode } from '../config.ts';
import { SlashCommandList } from './slash-command-list.ts';
import { ComboboxField, type ComboboxOption } from './combobox-field.ts';
import { chatModelOptions, visionModelOptions } from './combobox-logic.ts';
import { PathListField } from './path-list-field.ts';
import { IdleTimeoutField } from './idle-timeout-field.ts';
import type { SlashCommandDescriptor } from '../shared/command-protocol.ts';
import { PairClaimPanel } from './qq-pairing.ts';
import { useConfigPanelStyles } from './styles.ts';

/** 访问模式分段选择行 */
function SegmentedRow({ label, help, value, options, onChange, disabled = false }: {
  label: string; help?: string; value: AccessMode;
  options: ReadonlyArray<{ value: AccessMode; label: string }>; onChange: (next: AccessMode) => void; disabled?: boolean;
}): ReactNode {
  return createElement('div', { className: 'imqb-cfg-field' },
    createElement('div', { className: 'imqb-cfg-head' },
      createElement('span', { className: 'imqb-cfg-label' }, label),
      createElement(SegmentedControl<AccessMode>, { id: `imqq-access-${label}`, value, options, onChange, label, disabled }),
    ),
    help === undefined ? null : createElement('p', { className: 'imqb-cfg-hint' }, help),
  );
}

type AccessMode = AccessControlWire['c2cMode'];

const MODE_OPTIONS: ReadonlyArray<{ value: AccessMode; label: string }> = [
  { value: 'open', label: '所有人' },
  { value: 'allowlist', label: '白名单' },
  { value: 'disabled', label: '关闭' },
];

/** 会话忙时新消息的处理方式（默认由 ConfigSchema 与表单共同兜底为 queue） */
const MESSAGE_HANDLING_OPTIONS: ReadonlyArray<{ value: MessageHandlingMode; label: string }> = [
  { value: 'queue', label: '排队' },
  { value: 'interrupt', label: '插话' },
];

const DRAFT_STORAGE_KEY = 'im-qqbot/config-draft/v1';

function storedDraft(): ConfigDraft | undefined {
  try {
    const text = sessionStorage.getItem(DRAFT_STORAGE_KEY);
    return text === null ? undefined : parseConfigDraft(JSON.parse(text));
  } catch (_error) {
    // Storage may be unavailable or contain an interrupted older draft.
    return undefined;
  }
}

/** Keep an edited form through a client reload without storing credential fields. */
function storeDraft(draft: ConfigDraft): void {
  try {
    if (isConfigDirty(draft.baseline, draft.form)) {
      sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(configDraft(draft.baseline, draft.form)));
    } else {
      sessionStorage.removeItem(DRAFT_STORAGE_KEY);
    }
  } catch (_error) {
    // In-memory draft protection still works when tab storage is disabled.
  }
}

interface PendingConfirmation {
  appId: ConfigWire['appId'];
  changed: Partial<ConfigWire>;
}

/** 当前所选模型的思考级别候选；ref 标记对应的路由，切换模型后旧结果不会被误用 */
type ReasoningState =
  | { ref: string; status: 'ready'; result: ModelReasoningResult }
  | { ref: string; status: 'error' };

type SaveResult = { kind: 'confirmed' | 'unconfirmed' | 'failed'; message: string };

function matchesSavedConfig(config: ConfigWire, expected: PendingConfirmation): boolean {
  return config.appId === expected.appId && !isConfigDirty(config, { ...config, ...expected.changed });
}

function waitForReadback(signal: AbortSignal, delay: number): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}

/** HMR can briefly serve the old plugin fiber after its profile patch was written. */
async function confirmSavedConfig(expected: PendingConfirmation, signal: AbortSignal): Promise<ConfigWire | undefined> {
  const deadline = Date.now() + 5000;
  for (let attempt = 0; attempt < 6 && !signal.aborted; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const { config } = await rpcCall<{ config: ConfigWire }>(CONFIG_RPC_ENDPOINT, CONFIG_METHODS.configGet, {}, Math.min(1000, remaining), signal);
      if (matchesSavedConfig(config, expected)) return config;
    } catch (_error) {
      // The route may disappear while the saved plugin is reloading.
    }
    if (!signal.aborted) await waitForReadback(signal, Math.min(400, Math.max(0, deadline - Date.now())));
  }
  return undefined;
}

export interface ConfigPanelProps {
  bindPhase?: string;
  appId?: string | null;
}

/** Settings editor with recoverable requests and a draft protected from binding refreshes. */
export function ConfigPanel({ bindPhase, appId }: ConfigPanelProps = {}): ReactNode {
  useConfigPanelStyles();
  const [commands, setCommands] = useState<SlashCommandDescriptor[]>([]);
  const [commandsError, setCommandsError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    if (bindPhase !== 'bound') return;
    void rpcCall<{ commands: SlashCommandDescriptor[] }>(CONFIG_RPC_ENDPOINT, CONFIG_METHODS.commands, {}, 10_000, controller.signal)
      .then(result => {
        if (controller.signal.aborted) return;
        setCommands(result.commands);
        setCommandsError(null);
      })
      .catch((error: unknown) => { if (!controller.signal.aborted) setCommandsError(error instanceof Error ? error.message : String(error)); });
    return () => controller.abort();
  }, [bindPhase, appId]);
  const [draft, setDraft] = useState<ConfigDraft | null>(null);
  const draftRef = useRef<ConfigDraft | null>(null);
  const mounted = useRef(true);
  const saveController = useRef<AbortController | null>(null);
  const pendingConfirmation = useRef<PendingConfirmation | null>(null);
  const [presets, setPresets] = useState<ComboboxOption[]>([]);
  const [presetsLoading, setPresetsLoading] = useState(false);
  const [presetsError, setPresetsError] = useState(false);
  const [modelChoices, setModelChoices] = useState<ComboboxOption[]>([]);
  const [modelChoicesLoading, setModelChoicesLoading] = useState(false);
  const [modelChoicesError, setModelChoicesError] = useState(false);
  const [visionChoices, setVisionChoices] = useState<ComboboxOption[]>([]);
  const [reasoning, setReasoning] = useState<ReasoningState | null>(null);

  // 预设候选来自宿主 agentPresets 服务；不可用时降级为手输
  useEffect(() => {
    if (bindPhase !== 'bound') return;
    const controller = new AbortController();
    setPresetsLoading(true);
    setPresetsError(false);
    void rpcCall<{ presets: Array<{ id: string; name: string; description?: string; broken?: string }> }>(
      CONFIG_RPC_ENDPOINT, CONFIG_METHODS.modelOptions, {}, 10_000, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setPresets(result.presets.map(preset => ({
          value: preset.id,
          label: preset.name,
          ...(preset.description === undefined ? {} : { hint: preset.description }),
          ...(preset.broken === undefined ? {} : { disabled: true, disabledReason: '不可用' }),
        })));
      })
      .catch(() => { if (!controller.signal.aborted) setPresetsError(true); })
      .finally(() => { if (!controller.signal.aborted) setPresetsLoading(false); });
    return () => controller.abort();
  }, [bindPhase, appId]);

  // 模型候选：一次 RPC 取回全部提供方的公开模型（服务端聚合，避免 N 次往返），
  // 合并成「提供方/模型」一项并按提供方分组；对话模型与视觉模型共用同一套分组与顺序，
  // 视觉模型只在次展示里多标注图片输入能力。单个提供方失败只缺该组。
  useEffect(() => {
    if (bindPhase !== 'bound') {
      setModelChoices([]);
      setVisionChoices([]);
      setModelChoicesLoading(false);
      return;
    }
    const controller = new AbortController();
    setModelChoicesLoading(true);
    setModelChoicesError(false);
    void rpcCall<ModelCatalogResult>(CONFIG_RPC_ENDPOINT, CONFIG_METHODS.modelCatalog, {}, 20_000, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setModelChoices(chatModelOptions(result.providers));
        setVisionChoices(visionModelOptions(result.providers));
      })
      .catch(() => { if (!controller.signal.aborted) setModelChoicesError(true); })
      .finally(() => { if (!controller.signal.aborted) setModelChoicesLoading(false); });
    return () => controller.abort();
  }, [bindPhase, appId]);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState<SaveResult | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draftNotice, setDraftNotice] = useState<string | null>(null);

  // 思考级别候选随所选「提供方/模型」变化：各模型支持的可选强度由宿主适配器声明，换模型需重新查询
  const reasoningProvider = draft?.form.provider ?? '';
  const reasoningModel = draft?.form.model ?? '';
  const reasoningRef = `${reasoningProvider}\u0000${reasoningModel}`;
  const reasoningReady = bindPhase === 'bound' && reasoningProvider.trim() !== '' && reasoningModel.trim() !== '';
  useEffect(() => {
    if (!reasoningReady) return;
    const controller = new AbortController();
    void rpcCall<ModelReasoningResult>(CONFIG_RPC_ENDPOINT, CONFIG_METHODS.modelReasoning, {
      provider: reasoningProvider, model: reasoningModel,
    }, 10_000, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setReasoning({ ref: reasoningRef, status: 'ready', result });
      })
      .catch(() => {
        if (!controller.signal.aborted) setReasoning({ ref: reasoningRef, status: 'error' });
      });
    return () => controller.abort();
  }, [reasoningReady, reasoningProvider, reasoningModel, reasoningRef, appId]);

  const replaceDraft = useCallback((next: ConfigDraft): void => {
    draftRef.current = next;
    storeDraft(next);
    setDraft(next);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; saveController.current?.abort(); };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let stopped = false;
    let waitingForBinding = false;
    setLoading(true);
    setLoadError(null);
    void rpcCall<{ config: ConfigWire }>(CONFIG_RPC_ENDPOINT, CONFIG_METHODS.configGet, {}, 10_000, controller.signal)
      .then(({ config }) => {
        if (stopped || saveController.current !== null) return;
        if (appId !== undefined && appId !== (config.appId || null)) {
          if (appId === null && bindPhase !== 'bound') {
            // 扫码落盘可能先于绑定轮询；保留加载态，由绑定状态更新触发重读。
            waitingForBinding = true;
            return;
          }
          throw new RpcError(RPC_ERROR_CODES.accountChanged, 'QQ 账号已变化，请等待绑定状态更新后刷新配置。');
        }
        const expected = pendingConfirmation.current;
        const confirmed = expected !== null && matchesSavedConfig(config, expected);
        if (confirmed || expected?.appId !== config.appId) pendingConfirmation.current = null;
        const current = draftRef.current ?? storedDraft();
        const sameAccount = current?.baseline.appId === config.appId;
        const hadDraft = current !== undefined && current !== null && sameAccount && isConfigDirty(current.baseline, current.form);
        const form = hadDraft ? rebaseConfig(current.baseline, current.form, config) : config;
        const dirty = isConfigDirty(config, form);
        replaceDraft({ baseline: config, form });
        setDraftNotice(hadDraft && dirty ? '已保留未保存的修改，其余配置已更新。' : null);
        setLoadError(null);
        if (dirty) setResult(null);
        else if (confirmed) setResult({ kind: 'confirmed', message: '配置已保存，插件重载完成后生效。' });
        else if (pendingConfirmation.current !== null) {
          setResult({ kind: 'unconfirmed', message: '已读取当前配置，内容与上次保存的值不同。' });
        } else setResult(null);
      })
      .catch((error: unknown) => {
        if (!stopped) setLoadError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => { if (!stopped && !waitingForBinding) setLoading(false); });
    return () => { stopped = true; controller.abort(); };
  }, [bindPhase, appId, reload, replaceDraft]);

  const patch = useCallback(<K extends keyof ConfigWire>(key: K, value: ConfigWire[K]): void => {
    const current = draftRef.current;
    if (current === null) return;
    replaceDraft({ ...current, form: { ...current.form, [key]: value } });
    setResult(null);
  }, [replaceDraft]);

  // 合并字段：把「提供方/模型」拆回宿主配置的两个键
  const applyModelRef = useCallback((value: string): void => {
    const current = draftRef.current;
    if (current === null) return;
    const next = parseModelRef(value);
    const modelChanged = next.provider !== (current.form.provider ?? '') || next.model !== (current.form.model ?? '');
    replaceDraft({
      ...current,
      form: {
        ...current.form,
        ...next,
        // 思考级别属于具体模型：换模型后回到模型默认，等新模型的候选加载完再选
        ...(modelChanged && current.form.reasoningEffort ? { reasoningEffort: '' } : {}),
      },
    });
    setResult(null);
  }, [replaceDraft]);

  // 视觉模型同样是合并字段；只改 provider/model，开关保持原值
  const applyVisionRef = useCallback((value: string): void => {
    const current = draftRef.current;
    if (current === null) return;
    const vision = current.form.vision ?? DEFAULT_VISION;
    replaceDraft({ ...current, form: { ...current.form, vision: { enabled: vision.enabled, ...parseModelRef(value) } } });
    setResult(null);
  }, [replaceDraft]);

  const submit = useCallback((event: FormEvent): void => {
    event.preventDefault();
    const current = draftRef.current;
    if (busy || current === null) return;
    const submitted = normalizeConfig(current.form);
    const changed = configPatch(current.baseline, submitted);
    if (Object.keys(changed).length === 0) {
      replaceDraft({ baseline: current.baseline, form: submitted });
      return;
    }
    replaceDraft({ baseline: current.baseline, form: submitted });
    const controller = new AbortController();
    saveController.current = controller;
    setBusy(true);
    setResult(null);
    void rpcCall<{ ok: boolean; message?: string; error?: string }>(CONFIG_RPC_ENDPOINT, CONFIG_METHODS.configSet,
      { ...changed, expectedAppId: current.baseline.appId ?? null, ...(changed.access === undefined ? {} : { accessRevision: current.baseline.accessRevision }) }, 10_000, controller.signal)
      .then(async (body) => {
        if (!body.ok) throw new Error(body.error ?? '保存失败，请重试。');
        // The write is confirmed. A read from the old fiber during HMR must not undo it.
        if (!mounted.current || controller.signal.aborted) return;
        const expected = { appId: submitted.appId, changed };
        pendingConfirmation.current = expected;
        replaceDraft({ baseline: submitted, form: submitted });
        setDraftNotice(null);
        const config = await confirmSavedConfig(expected, controller.signal);
        if (!mounted.current || controller.signal.aborted) return;
        if (config !== undefined) {
          pendingConfirmation.current = null;
          replaceDraft({ baseline: config, form: config });
          setResult({ kind: 'confirmed', message: '配置已保存，插件重载完成后生效。' });
        } else {
          setResult({ kind: 'unconfirmed', message: '配置已保存，刷新配置核对生效结果。' });
        }
      })
      .catch((error: unknown) => {
        if (mounted.current && !controller.signal.aborted) setResult({ kind: 'failed', message: error instanceof RpcError && (error.code === RPC_ERROR_CODES.configConflict || error.code === RPC_ERROR_CODES.accountChanged)
          ? `${error.message}草稿已保留，请先刷新配置。`
          : `保存结果未确认：${error instanceof Error ? error.message : String(error)}。草稿已保留，可重试或刷新配置核对。` });
      })
      .finally(() => {
        if (saveController.current === controller) {
          saveController.current = null;
          if (mounted.current) setBusy(false);
        }
      });
  }, [busy, replaceDraft]);

  const retry = (): void => { setReload((value) => value + 1); };
  const loadFeedback = loadError === null ? null : createElement('div', { className: 'imqb-cfg-feedback', role: 'alert' },
    createElement('p', { className: 'imqb-cfg-note imqb-cfg-note--error' }, `配置加载失败：${loadError}`),
    createElement(Button, { variant: 'ghost', size: 'sm', onClick: retry, disabled: loading || busy }, loading ? '重试中…' : '重试'),
  );
  if (draft === null) {
    return createElement('div', { 'aria-busy': loading }, loadFeedback,
      loading ? createElement('p', { className: 'imqb-cfg-hint', role: 'status', style: { padding: '12px 0' } }, '正在加载配置…') : null,
    );
  }

  const { baseline, form } = draft;
  const dirty = isConfigDirty(baseline, form);
  // 合并后的显示值：提供方/模型；仅提供方时保留尾部斜杠，便于继续输入模型名
  const modelRef = modelRefOf(form);
  const reasoningState = reasoningReady && reasoning?.ref === reasoningRef ? reasoning : null;
  const reasoningLoading = reasoningReady && reasoningState === null;
  const reasoningEfforts = reasoningState?.status === 'ready' ? reasoningState.result.efforts : [];
  const reasoningDefaultEffort = reasoningState?.status === 'ready' ? reasoningState.result.defaultEffort : undefined;
  const currentReasoningEffort = form.reasoningEffort ?? '';
  const reasoningOptions = reasoningEffortOptions(reasoningEfforts, currentReasoningEffort, reasoningDefaultEffort);
  const reasoningUnsupported = reasoningState?.status === 'ready' && reasoningEfforts.length === 0;
  const reasoningStale = reasoningState?.status === 'ready' && currentReasoningEffort !== ''
    && !reasoningEfforts.some((effort) => effort.id === currentReasoningEffort);
  const reasoningDisabled = busy || !reasoningReady || reasoningLoading
    || (reasoningUnsupported && currentReasoningEffort === '');
  const selectedReasoningDescription = reasoningEfforts.find((effort) => effort.id === currentReasoningEffort)?.description;
  let reasoningHelp: string;
  if (!reasoningReady) reasoningHelp = '先在上方选择「提供方/模型」，再选择思考级别；留空使用模型默认值。';
  else if (reasoningLoading) reasoningHelp = '正在读取该模型可选的思考级别…';
  else if (reasoningState?.status === 'error') reasoningHelp = '读取该模型的思考级别失败；可刷新配置重试，或保留当前值/改回模型默认。';
  else if (reasoningStale) reasoningHelp = `当前值「${currentReasoningEffort}」不在该模型的候选中；请重新选择或改回模型默认。`;
  else if (reasoningUnsupported) reasoningHelp = '该模型未声明可选的思考级别，留空使用模型默认值。';
  else reasoningHelp = `${selectedReasoningDescription === undefined ? '' : `${selectedReasoningDescription} `}可选值由模型提供方定义，按思考强度从低到高排列；留空使用模型默认值，单个对话可用 /model 单独调整。`;
  // 仅填了模型（提供方继承默认）且模型 id 自带斜杠：无法与「提供方/模型」区分
  const bareModelWithSlash = (form.provider ?? '') === '' && (form.model ?? '').includes('/');
  // 候选未就绪时不做目录外判断，避免加载期间误报
  const modelRefKnown = modelRef === ''
    || (form.model ?? '') === ''
    || modelChoicesLoading
    || modelChoices.length === 0
    || modelChoices.some(option => option.value === modelRef);
  const modelHelp = modelChoicesError
    ? '候选加载失败，可直接输入「提供方/模型」，如 deepseek/deepseek-chat'
    : modelRef === ''
      ? '留空继承 DSH 默认模型；也可输入「提供方/模型」，如 deepseek/deepseek-chat'
      : bareModelWithSlash
        ? '当前值按模型 id 处理（提供方继承 DSH 默认）；如需指定提供方，请输入「提供方/模型」'
        : modelRefKnown
          ? '从候选选择，或直接输入「提供方/模型」；目录外的组合也可保存'
          : `当前值「${modelRef}」不在宿主公开目录中；目录仅供参考，仍可保存`;
  const vision = form.vision ?? DEFAULT_VISION;
  const visionRef = modelRefOf(vision);
  // 视觉工具要求 provider 与 model 同时显式给出：只写模型 id（无斜杠）或只写提供方（尾部斜杠）都不完整
  const visionRefComplete = visionRef.includes('/') && !visionRef.endsWith('/');
  const visionHelp = !vision.enabled
    ? '开启后可为机器人选择一个视觉模型，用于理解 QQ 消息里的图片。'
    : modelChoicesError
      ? '候选加载失败，可直接输入「提供方/模型」，如 pi-ai/qwen-vl-max'
      : visionRef === ''
        ? '按提供方分组选择视觉模型，次展示里标注了是否支持图片输入；也可直接输入「提供方/模型」，如 pi-ai/qwen-vl-max'
        : visionRefComplete
          ? '次展示里标注了模型是否支持图片输入；目录仅供参考，也可直接输入「提供方/模型」。'
          : '视觉模型需要写成「提供方/模型」，如 pi-ai/qwen-vl-max';
  const access = form.access ?? DEFAULT_ACCESS;
  const message = busy ? '正在保存配置…' : result?.message ?? (dirty
    ? draftNotice ?? '有未保存修改。保存会重载插件，并中断正在运行的 QQ 任务。'
    : '没有未保存的修改。');

  return createElement('form', { className: 'imqb-cfg-form', onSubmit: submit, 'aria-busy': busy },
    loadFeedback,
    createElement('fieldset', { className: 'imqb-cfg-fields', disabled: busy },
      createElement('div', { className: 'imqb-cfg-group-title' }, '服务范围'),
      createElement(SegmentedRow, { disabled: busy,
        label: '私聊', value: access.c2cMode, options: MODE_OPTIONS,
        onChange: (value) => { patch('access', { ...access, c2cMode: value }); },
      }),
      access.c2cMode === 'allowlist' ? createElement(PairClaimPanel, { purpose: 'allow-c2c', title: '私聊白名单', enabled: bindPhase === 'bound', onChange: retry, hint: '生成配对码，让对方在私聊里直接给机器人发送这个码，即加入私聊白名单。' }) : null,
      createElement(SegmentedRow, { disabled: busy,
        label: '群聊', value: access.groupMode, options: MODE_OPTIONS,
        onChange: (value) => { patch('access', { ...access, groupMode: value }); },
      }),
      access.groupMode === 'allowlist' ? createElement(PairClaimPanel, { purpose: 'allow-group', title: '群白名单', enabled: bindPhase === 'bound', onChange: retry, hint: '生成配对码，让群成员在群里 @ 机器人后直接发送这个码，即把该群加入白名单。' }) : null,
      createElement(SegmentedRow, { disabled: busy,
        label: '斜杠命令', value: access.commandMode ?? 'open', options: MODE_OPTIONS,
        help: '仅在获准接入的对话中生效。所有人模式允许成员切换模型、开始新会话等，影响该群的共享会话。审批和提问按钮按各自权限处理。',
        onChange: value => { patch('access', { ...access, commandMode: value }); },
      }),
      (access.commandMode ?? 'open') === 'allowlist' ? createElement(PairClaimPanel, {
        purpose: 'owner', title: '命令白名单', enabled: bindPhase === 'bound', onChange: retry,
        hint: '名单按发送者 OpenID 校验，适用于获准接入的群聊和私聊。保存模式与管理名单分别生效。',
      }) : null,
      commandsError ? createElement('p', { className: 'imqb-cmd-error', role: 'alert' }, `命令清单加载失败：${commandsError}`) : null,
      createElement(SlashCommandList, { commands }),
      createElement('div', { className: 'imqb-cfg-group-title' }, '基础设置'),
      ...([
        ['requireMention', '群聊仅回复 @机器人的消息'],
        ['streaming', '流式输出'],
        ['showToolResults', '显示工具调用结果'],
      ] as const).map(([key, label]) => createElement('div', { className: 'imqb-cfg-field', key },
        createElement('div', { className: 'imqb-cfg-head' },
          createElement('span', { className: 'imqb-cfg-label' }, label),
          createElement(Switch, { label, checked: form[key] ?? key !== 'showToolResults',
            onChange: (value: boolean) => patch(key, value) })))),
      createElement('div', { className: 'imqb-cfg-field' },
        createElement('div', { className: 'imqb-cfg-head' },
          createElement('span', { className: 'imqb-cfg-label' }, '消息处理方式'),
          createElement(SegmentedControl<MessageHandlingMode>, {
            id: 'imqq-message-handling',
            value: form.messageHandlingMode ?? 'queue',
            options: MESSAGE_HANDLING_OPTIONS,
            onChange: (value: MessageHandlingMode) => patch('messageHandlingMode', value),
            label: '消息处理方式',
            disabled: busy,
          }),
        ),
        createElement('p', { className: 'imqb-cfg-hint' }, '任务进行中新消息的处理方式：排队在当前任务结束后处理，插话立即补充到当前任务。切换需保存并重载插件，会中断进行中的任务。'),
      ),
      createElement('div', { className: 'imqb-cfg-field' },
        createElement('label', { className: 'imqb-cfg-label', htmlFor: 'imqq-cwd' }, 'Agent 工作目录'),
        createElement(Input, { id: 'imqq-cwd', className: 'imqb-cfg-input', value: form.cwd ?? '', placeholder: '留空使用默认目录',
          onChange: (event: React.ChangeEvent<HTMLInputElement>) => patch('cwd', event.target.value) }),
        createElement('p', { className: 'imqb-cfg-hint' }, '支持绝对路径或以 ~ 开头；保存重载后对新会话生效。该目录下的文件都可被机器人读取并发送到 QQ，请勿设为 / 或 ~ 这类范围过大的目录。')),
      createElement(IdleTimeoutField, { id: 'imqq-idle-timeout', valueMs: form.sessionIdleTimeout ?? 0, disabled: busy,
        onChange: (ms: number) => patch('sessionIdleTimeout', ms) }),
      createElement('div', { className: 'imqb-cfg-group-title' }, '模型与提示词'),
      createElement(ComboboxField, {
        key: 'model', id: 'imqq-model', label: '模型', value: modelRef,
        placeholder: '留空继承 DSH 默认', options: modelChoices, inheritLabel: '继承 DSH 默认',
        loading: modelChoicesLoading, disabled: busy,
        help: modelHelp,
        panelNotice: modelChoicesError ? '候选加载失败，可直接输入「提供方/模型」' : undefined,
        onChange: applyModelRef,
      }),
      createElement('div', { className: 'imqb-cfg-field' },
        createElement('label', { className: 'imqb-cfg-label', htmlFor: 'imqq-reasoning-effort' }, '思考级别'),
        createElement('span', { className: 'imqb-cfg-selectWrap imqb-cfg-selectWrap--block' },
          createElement('select', {
            id: 'imqq-reasoning-effort',
            className: 'imqb-cfg-select imqb-cfg-select--block',
            value: currentReasoningEffort,
            disabled: reasoningDisabled,
            'aria-busy': reasoningLoading || undefined,
            onChange: (event: React.ChangeEvent<HTMLSelectElement>) => patch('reasoningEffort', event.target.value),
          }, ...reasoningOptions.map((option) => createElement('option', {
            key: option.value === '' ? '\u0000inherit' : option.value, value: option.value,
          }, option.label))),
          createElement(IconChevronDownOutlineRegular, { size: 12, className: 'imqb-cfg-selectChevron' }),
        ),
        createElement('p', { className: 'imqb-cfg-hint' }, reasoningHelp),
      ),
      createElement(ComboboxField, {
        key: 'preset', id: 'imqq-preset', label: 'Agent 预设', value: form.preset ?? '',
        placeholder: '留空继承 DSH 默认', options: presets, inheritLabel: '继承 DSH 默认',
        loading: presetsLoading, disabled: busy,
        help: presetsError ? '候选加载失败，可直接手动输入' : '新会话使用的 Agent 预设；不可用项无法选择',
        panelNotice: presetsError ? '候选加载失败，可直接手动输入' : undefined,
        onChange: (value: string) => patch('preset', value),
      }),
      ...([
        ['groupPrompt', '群聊补充提示词'], ['directPrompt', '私聊补充提示词'],
      ] as const).map(([key, label]) => createElement('div', { className: 'imqb-cfg-field', key },
        createElement('label', { className: 'imqb-cfg-label', htmlFor: `imqq-${key}` }, label),
        createElement('textarea', { id: `imqq-${key}`, className: 'imqb-cfg-textarea', value: form[key] ?? '', rows: 3,
          onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => patch(key, event.target.value) }))),
      createElement('div', { className: 'imqb-cfg-group-title' }, '视觉理解'),
      createElement('div', { className: 'imqb-cfg-field' },
        createElement('div', { className: 'imqb-cfg-head' },
          createElement('span', { className: 'imqb-cfg-label' }, '启用视觉理解'),
          createElement(Switch, { label: '启用视觉理解', checked: vision.enabled,
            onChange: (value: boolean) => patch('vision', { ...vision, enabled: value }) })),
        createElement('p', { className: 'imqb-cfg-hint' }, '开启后机器人可以理解 QQ 消息里的图片，需配合下方选择的视觉模型。')),
      createElement(ComboboxField, {
        key: 'vision-model', id: 'imqq-vision-model', label: '视觉模型', value: visionRef,
        placeholder: '提供方/模型，如 pi-ai/qwen-vl-max', options: visionChoices,
        loading: modelChoicesLoading, disabled: busy || !vision.enabled,
        help: visionHelp,
        panelNotice: modelChoicesError ? '候选加载失败，可直接输入「提供方/模型」' : undefined,
        onChange: applyVisionRef,
      }),
      createElement('div', { className: 'imqb-cfg-group-title' }, '附件发送'),
      createElement(PathListField, {
        id: 'imqq-extra-roots', label: '额外允许发送的目录',
        values: form.sendFile?.extraRoots ?? [],
        placeholder: '输入目录，如 /srv/share 或 ~/projects',
        disabled: busy,
        help: '机器人默认只能发送媒体目录与 Agent 工作目录下的文件。回车或点「添加」追加目录，支持绝对路径或以 ~ 开头；目录下的文件都可被机器人读取并发送到 QQ。',
        broadWarning: '列表里有 ~ 或 / 这类覆盖面过大的目录，其下所有文件都能被机器人读取并发送，建议移除并改为更具体的目录。',
        onChange: (extraRoots: string[]) => patch('sendFile', { extraRoots }),
      }),
    ),
    createElement('div', { className: 'imqb-cfg-footer' },
      createElement('p', { className: `imqb-cfg-note${result === null ? '' : result.kind === 'failed' ? ' imqb-cfg-note--error' : ' imqb-cfg-note--ok'}`, role: result?.kind === 'failed' ? 'alert' : 'status', 'aria-live': 'polite' }, message),
      createElement('div', { className: 'imqb-cfg-footer-actions' },
        pendingConfirmation.current !== null || result?.kind === 'failed' ? createElement(Button, {
          variant: 'ghost', size: 'sm', disabled: busy || loading, onClick: retry,
        }, loading ? '刷新中…' : '刷新配置') : null,
        createElement(Button, { variant: 'ghost', size: 'sm', disabled: busy || !dirty, onClick: () => { replaceDraft({ baseline, form: baseline }); setResult(null); setDraftNotice(null); } }, '撤销修改'),
        createElement(Button, { variant: 'primary', size: 'sm', type: 'submit', disabled: busy || !dirty }, busy ? '保存中…' : '保存'),
      ),
    ),
  );
}
