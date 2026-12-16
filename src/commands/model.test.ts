import { describe, it, expect, vi } from 'vitest';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { modelCommand } from './model.ts';
import type { CommandDeps } from './types.ts';
import type { ModelSwitchOutcome } from '../session/types.ts';
import type { ReasoningEffortInfo } from '../model/types.ts';

/** 命令收到的 raw 是去掉命令名之后的参数串 */
function context(command: string): SlashCommandHandlerContext {
  return {
    message: { kind: 'c2c', senderId: 'user1', messageId: 'msg1' },
    command: { raw: command.replace(/^\/model\s*/, '') },
  } as unknown as SlashCommandHandlerContext;
}

const CATALOG = [
  { provider: 'deepseek-official', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
  { provider: 'pi-ai', id: 'qwen-vl-max' },
];

/** 两个提供方提供同名模型：列表必须按提供方分组才能区分 */
const SAME_NAME_CATALOG = [
  { provider: 'deepseek-official', providerName: 'DeepSeek 官方', id: 'v4-flash', name: 'DeepSeek-V4.1-Flash' },
  { provider: 'deepseek-official', providerName: 'DeepSeek 官方', id: 'v4-pro', name: 'DeepSeek-V4-Pro' },
  { provider: 'volc', id: 'v4-flash', name: 'DeepSeek-V4.1-Flash' },
  { provider: 'volc', id: 'v4-pro', name: 'DeepSeek-V4-Pro' },
];

const EFFORTS: ReasoningEffortInfo = {
  efforts: [{ id: 'low', name: '快速' }, { id: 'high', name: '深度' }],
  defaultEffort: 'low',
};

/** efforts 传 'unknown' 表示宿主无法告知该模型的推理强度 */
function deps(options: { catalog?: typeof CATALOG; efforts?: ReasoningEffortInfo | 'unknown'; outcome?: ModelSwitchOutcome } = {}): CommandDeps {
  const manager = {
    getEffectiveModel: vi.fn(() => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })),
    listAvailableModels: vi.fn(async () => options.catalog ?? CATALOG),
    listReasoningEfforts: vi.fn(async () => options.efforts === undefined ? EFFORTS : options.efforts === 'unknown' ? undefined : options.efforts),
    setModelOverride: vi.fn(async () => options.outcome ?? { kind: 'in-place' as const }),
  };
  return { manager, config: { textChunkLimit: 4500 } } as unknown as CommandDeps;
}

/** 只替换 manager，其余依赖用最小替身 */
function commandOf(manager: CommandDeps['manager']): ReturnType<typeof modelCommand> {
  return modelCommand({ manager, config: { textChunkLimit: 4500 } } as CommandDeps);
}

async function run(command: ReturnType<typeof modelCommand>, raw: string): Promise<string> {
  const result = await command.handler(context(raw));
  return typeof result === 'string' ? result : JSON.stringify(result);
}

describe('/model 切换前的校验', () => {
  it('模型不在可用列表里：拒绝切换，不给「已切换」的回复', async () => {
    const { manager } = deps();

    const reply = await run(commandOf(manager), '/model deepseek-offical/typo-model');

    expect(reply).toContain('模型不可用');
    expect(reply).toContain('未切换');
    expect(manager.setModelOverride).not.toHaveBeenCalled();
  });

  it('拿不到可用模型列表时不拦截（避免在无法发现模型的宿主上无法切换）', async () => {
    const { manager } = deps({ catalog: [] });

    await run(commandOf(manager), '/model pi-ai/qwen-vl-max');

    expect(manager.setModelOverride).toHaveBeenCalledWith('c2c', 'user1', { provider: 'pi-ai', model: 'qwen-vl-max' });
  });

  it('推理强度可按 id 或显示名指定，并归一为 id 写入偏好', async () => {
    const { manager } = deps();
    const command = commandOf(manager);

    const reply = await run(command, '/model pi-ai/qwen-vl-max 深度');

    expect(manager.setModelOverride).toHaveBeenCalledWith('c2c', 'user1', { provider: 'pi-ai', model: 'qwen-vl-max', reasoningEffort: 'high' });
    expect(reply).toContain('推理强度 high');
  });

  it('推理强度不被支持、或无法得知时：拒绝切换', async () => {
    const unsupported = deps().manager;
    expect(await run(commandOf(unsupported), '/model pi-ai/qwen-vl-max max')).toContain('推理强度不可用');
    expect(unsupported.setModelOverride).not.toHaveBeenCalled();

    const unknown = deps({ efforts: 'unknown' }).manager;
    expect(await run(commandOf(unknown), '/model pi-ai/qwen-vl-max high')).toContain('无法确认');
    expect(unknown.setModelOverride).not.toHaveBeenCalled();

    const fixed = deps({ efforts: { efforts: [] } }).manager;
    expect(await run(commandOf(fixed), '/model pi-ai/qwen-vl-max high')).toContain('不支持调节推理强度');
  });

  it('参数多于两个：提示用法', async () => {
    const { manager } = deps();
    expect(await run(commandOf(manager), '/model pi-ai/qwen-vl-max high extra')).toContain('用法');
    expect(manager.setModelOverride).not.toHaveBeenCalled();
  });
});

describe('/model 按实际切换结果回复', () => {
  it.each([
    [{ kind: 'in-place' }, '对下一条消息生效'],
    [{ kind: 'fork' }, '会话已重建'],
    [{ kind: 'reset' }, '当前会话已重置'],
    [{ kind: 'deferred' }, '当前没有进行中的会话'],
    [{ kind: 'unrecorded' }, '未能写入当前会话'],
  ] as const)('%s → 如实说明生效情况', async (outcome, expected) => {
    const reply = await run(modelCommand(deps({ outcome })), '/model pi-ai/qwen-vl-max');
    expect(reply).toContain(expected);
  });

  it('切换过程抛错：说明偏好已保存但当前会话切换失败', async () => {
    const manager = {
      getEffectiveModel: vi.fn(() => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })),
      listAvailableModels: vi.fn(async () => CATALOG),
      listReasoningEfforts: vi.fn(async () => EFFORTS),
      setModelOverride: vi.fn(async () => { throw new Error('boom'); }),
    } as unknown as CommandDeps['manager'];
    const reply = await run(commandOf(manager), '/model pi-ai/qwen-vl-max');
    expect(reply).toContain('切换当前会话失败');
    expect(reply).toContain('boom');
  });
});

describe('/model 模型列表按提供方分组', () => {
  async function listing(catalog: typeof CATALOG | typeof SAME_NAME_CATALOG): Promise<string> {
    const sendMarkdown = vi.fn(async (_target: unknown, _content: string) => undefined);
    const ctx = {
      message: { kind: 'c2c', senderId: 'user1', messageId: 'msg1' },
      replyTarget: { scope: 'c2c', targetId: 'user1' },
      bot: { sendMarkdown },
    } as unknown as SlashCommandHandlerContext;
    const { manager } = deps({ catalog: catalog as typeof CATALOG });
    await modelCommand({ manager, config: { textChunkLimit: 4500 } } as CommandDeps).handler(ctx);
    return sendMarkdown.mock.calls.map((call) => String(call[1])).join('\n');
  }

  it('每个提供方一个小标题，同名模型分列在各自的提供方下', async () => {
    const text = await listing(SAME_NAME_CATALOG);

    expect(text).toContain('**DeepSeek 官方 (deepseek-official)**');
    expect(text).toContain('**volc**');
    // 切换命令仍然带上提供方，两个同名模型指向不同的路由（属性值按 QQ 约束 urlencode）
    const officialCmd = encodeURIComponent('/model deepseek-official/v4-flash');
    const volcCmd = encodeURIComponent('/model volc/v4-flash');
    expect(text).toContain(`text="${officialCmd}"`);
    expect(text).toContain(`text="${volcCmd}"`);
    const first = text.indexOf('DeepSeek 官方 (deepseek-official)');
    const second = text.indexOf('**volc**');
    expect(first).toBeLessThan(second);
    expect(text.indexOf(officialCmd)).toBeLessThan(second);
    expect(text.indexOf(volcCmd)).toBeGreaterThan(second);
  });

  it('当前模型一并标出提供方', async () => {
    // 当前模型是 deepseek-official/deepseek-v4-flash：显示模型别名并标出提供方
    expect(await listing(CATALOG)).toContain('**当前模型:** DeepSeek V4 Flash (deepseek-official)');
  });
});
