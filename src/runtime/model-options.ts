/**
 * 设置页的模型/预设候选来源 — 聚合宿主 `llm` 与 `agentPresets` 服务。
 *
 * 全部 fail-soft：服务未注入（headless 等）或读取失败时返回空列表，
 * 设置页据此降级为纯文本输入，不影响保存。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Logger } from '../types.ts';
import type { ModelReasoningResult } from '../shared/rpc-protocol.ts';

/** 一个可选项（provider / model / preset 共用形态） */
export interface ModelOptionItem {
  id: string;
  name: string;
  description?: string;
  /** preset 不可加载时的原因（设置页置灰展示） */
  broken?: string;
  /** 模型接受的输入模态；缺省表示宿主未声明（未知） */
  inputModalities?: string[];
}

/** 设置页候选数据源 */
export interface ModelOptionsProvider {
  providers(): ModelOptionItem[];
  presets(): Promise<ModelOptionItem[]>;
  models(provider: string): Promise<ModelOptionItem[]>;
  /** 某个 provider/model 可选的思考级别；无法得知（服务缺失/查询失败）时返回 undefined */
  reasoningEfforts(provider: string, model: string): Promise<ModelReasoningResult | undefined>;
}

/** 宿主 llm 服务的最小接口（listProviders 同步，listModels 异步） */
interface LlmServiceLike {
  listProviders(): Array<{ id: string; name: string } | string>;
  listModels(provider: string): Promise<readonly { id: string; name?: string; description?: string; inputModalities?: readonly string[] }[]>;
  /** 返回模型元数据（含思考级别）；旧宿主可能不提供，缺失时思考级别能力降级 */
  resolveModelInfo?(provider: string, model: string): Promise<{
    reasoning?: {
      efforts: readonly { id: string; name: string; description?: string }[];
      defaultEffort?: string;
    };
  }>;
}

/** 宿主 agentPresets 服务的最小接口 */
interface PresetsServiceLike {
  list(): Promise<Array<{ id: string; name?: string; description?: string; broken?: string }>>;
}

function safeGet(ctx: Context, name: string): unknown {
  try {
    return (ctx as unknown as { get?: (key: string) => unknown }).get?.(name);
  } catch {
    return undefined;
  }
}

function llmService(ctx: Context): LlmServiceLike | undefined {
  const llm = safeGet(ctx, 'llm') as LlmServiceLike | undefined;
  return llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function' ? llm : undefined;
}

function presetsService(ctx: Context): PresetsServiceLike | undefined {
  const presets = safeGet(ctx, 'agentPresets') as PresetsServiceLike | undefined;
  return presets && typeof presets.list === 'function' ? presets : undefined;
}

/** 归一化 listProviders 的两种历史返回形态（string[] / {id,name}[]） */
function normalizeProviders(raw: Array<{ id: string; name: string } | string>): ModelOptionItem[] {
  return raw.map((entry) => (typeof entry === 'string' ? { id: entry, name: entry } : entry));
}

export function createModelOptionsProvider(ctx: Context, logger?: Logger): ModelOptionsProvider {
  return {
    providers() {
      const llm = llmService(ctx);
      if (llm === undefined) return [];
      try {
        return normalizeProviders(llm.listProviders());
      } catch (err) {
        logger?.warn(`model options: listProviders failed: ${err instanceof Error ? err.message : String(err)}`);
        return [];
      }
    },

    async presets() {
      const presets = presetsService(ctx);
      if (presets === undefined) return [];
      try {
        return (await presets.list()).map(entry => ({
          id: entry.id,
          name: entry.name ?? entry.id,
          ...(entry.description === undefined ? {} : { description: entry.description }),
          ...(entry.broken === undefined ? {} : { broken: entry.broken }),
        }));
      } catch (err) {
        logger?.warn(`model options: preset list failed: ${err instanceof Error ? err.message : String(err)}`);
        return [];
      }
    },

    async models(provider) {
      const llm = llmService(ctx);
      if (llm === undefined || provider.trim() === '') return [];
      try {
        return (await llm.listModels(provider)).map(entry => ({
          id: entry.id,
          name: entry.name ?? entry.id,
          ...(entry.description === undefined ? {} : { description: entry.description }),
          ...(entry.inputModalities === undefined ? {} : { inputModalities: [...entry.inputModalities] }),
        }));
      } catch (err) {
        logger?.warn(`model options: listModels(${provider}) failed: ${err instanceof Error ? err.message : String(err)}`);
        return [];
      }
    },

    async reasoningEfforts(provider, model) {
      const llm = llmService(ctx);
      if (llm === undefined || typeof llm.resolveModelInfo !== 'function'
        || provider.trim() === '' || model.trim() === '') return undefined;
      try {
        const info = await llm.resolveModelInfo(provider, model);
        const reasoning = info?.reasoning;
        return {
          efforts: (reasoning?.efforts ?? []).map(effort => ({
            id: effort.id,
            name: effort.name,
            ...(effort.description === undefined ? {} : { description: effort.description }),
          })),
          ...(reasoning?.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort }),
        };
      } catch (err) {
        logger?.warn(`model options: resolveModelInfo(${provider}/${model}) failed: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    },
  };
}
