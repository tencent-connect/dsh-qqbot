/**
 * 组合框的纯逻辑（无 React / DOM 依赖，便于单测）。
 */
import type { ModelCatalogProvider } from '../shared/rpc-protocol.ts';

export interface ComboboxOption {
  value: string;
  /** 主展示文案（通常为 name） */
  label: string;
  /** 次展示（通常为 id 或说明） */
  hint?: string;
  /** 分组标题（如模型提供方名）；相邻同组选项只渲染一次标题 */
  group?: string;
  disabled?: boolean;
  /** 禁用后缀说明（如 preset broken） */
  disabledReason?: string;
}

/** 模型的图片输入能力：宿主声明支持 / 未声明（未知）/ 明确不支持 */
export type VisionCapability = 'image' | 'unknown' | 'text';

/**
 * 按宿主声明的输入模态判定模型的图片输入能力。
 * `inputModalities` 缺省表示宿主未声明；显式给出但不含 image 表示明确不支持。
 */
export function visionCapabilityOf(inputModalities: readonly string[] | undefined): VisionCapability {
  if (inputModalities === undefined) return 'unknown';
  return inputModalities.includes('image') ? 'image' : 'text';
}

/**
 * 模型目录 → 下拉候选：值为「提供方/模型」，id 作次展示，按提供方分组、保持目录原序。
 * 对话模型与视觉模型共用这一套，两个选择器的分组与顺序因此始终一致。
 *
 * @param markVisionCapability 在次展示末尾标注图片输入能力（视觉模型用）
 */
function buildCatalogOptions(
  providers: readonly ModelCatalogProvider[],
  markVisionCapability: boolean,
): ComboboxOption[] {
  return providers.flatMap((provider) => provider.models.map((model) => {
    const ref = `${provider.id}/${model.id}`;
    let hint = ref;
    if (markVisionCapability) {
      const capability = visionCapabilityOf(model.inputModalities);
      if (capability === 'image') hint = `${ref} · 支持图片`;
      else if (capability === 'text') hint = `${ref} · 不支持图片`;
    }
    return { value: ref, label: model.name, hint, group: provider.name };
  }));
}

/** 对话模型的下拉候选 */
export function chatModelOptions(providers: readonly ModelCatalogProvider[]): ComboboxOption[] {
  return buildCatalogOptions(providers, false);
}

/**
 * 视觉模型的下拉候选：与对话模型同样的分组与顺序，只在次展示里标注图片输入能力。
 *
 * 明确不支持的只标注、不禁用：宿主模型配置界面不暴露 `input` 字段，经界面添加的视觉模型
 * 可能仍声明为纯文本，插件启动时会把 `input` 补成 `[text, image]`。
 */
export function visionModelOptions(providers: readonly ModelCatalogProvider[]): ComboboxOption[] {
  return buildCatalogOptions(providers, true);
}

/** 按输入过滤选项：label / value / hint 大小写不敏感包含匹配 */
export function filterComboboxOptions(options: readonly ComboboxOption[], query: string): ComboboxOption[] {
  const q = query.trim().toLowerCase();
  if (q === '') return [...options];
  return options.filter(option => `${option.label} ${option.value} ${option.hint ?? ''}`.toLowerCase().includes(q));
}

/** 高亮位移（循环、跳过禁用项）；无可选项返回 -1 */
export function moveHighlight(options: readonly ComboboxOption[], current: number, delta: 1 | -1): number {
  const enabled = options.flatMap((option, index) => (option.disabled === true ? [] : [index]));
  if (enabled.length === 0) return -1;
  if (current < 0) return delta === 1 ? enabled[0]! : enabled[enabled.length - 1]!;
  const position = enabled.indexOf(current);
  const next = position < 0 ? 0 : (position + delta + enabled.length) % enabled.length;
  return enabled[next]!;
}

/**
 * 展开时的可见行。
 *
 * `query === null` 表示本次展开用户尚未输入——显示全部选项（含「继承」空项），
 * 高亮定位当前值；只有主动输入后才按输入过滤。避免"选完值再次展开只剩该项"。
 */
export function comboboxRows(
  options: readonly ComboboxOption[],
  inheritLabel: string | undefined,
  query: string | null,
): ComboboxOption[] {
  const all: ComboboxOption[] = inheritLabel === undefined
    ? [...options]
    : [{ value: '', label: inheritLabel }, ...options];
  return query === null ? all : filterComboboxOptions(all, query);
}
