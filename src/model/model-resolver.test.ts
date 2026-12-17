import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.ts';

const env = vi.hoisted(() => ({ home: '' }));

vi.mock('../shared/dirs.ts', () => ({
  get PLUGIN_HOME() { return env.home; },
}));

const { ModelResolver } = await import('./model-resolver.ts');
const { ConfigSchema } = await import('../config.ts');

const KEY = 'qqbot:app:c2c:user';
const ctx = { get: () => undefined } as unknown as Context;

function resolver(overrides: Partial<ImQQBotConfig> = {}): InstanceType<typeof ModelResolver> {
  const config = ConfigSchema({
    appId: 'app',
    appSecret: '',
    provider: 'p',
    model: 'm',
    ...overrides,
  } as ImQQBotConfig);
  return new ModelResolver(ctx, config);
}

beforeEach(() => {
  env.home = mkdtempSync(join(tmpdir(), 'im-qqbot-model-resolver-'));
});

afterEach(() => {
  rmSync(env.home, { recursive: true, force: true });
});

describe('config default reasoning effort', () => {
  it('加入默认模型路由并去掉空白；留空时不写该字段（使用模型默认值）', () => {
    expect(resolver({ reasoningEffort: ' high ' }).resolveDefault())
      .toEqual({ provider: 'p', model: 'm', reasoningEffort: 'high' });

    for (const reasoningEffort of [undefined, '', '   ']) {
      const route = resolver({ reasoningEffort }).resolveDefault();
      expect(route).toEqual({ provider: 'p', model: 'm' });
      expect('reasoningEffort' in route).toBe(false);
    }
  });

  it('没有 per-peer 偏好时，建立与恢复会话都拿到带思考级别的默认路由', () => {
    const modelResolver = resolver({ reasoningEffort: 'high' });
    const expected = { provider: 'p', model: 'm', reasoningEffort: 'high' };
    expect(modelResolver.getEffectiveRoute(KEY)).toEqual(expected);
    expect(modelResolver.getResumeRoute(KEY)).toEqual(expected);
  });

  it('per-peer 偏好优先：显式思考级别覆盖配置，未指定时保持偏好原样', () => {
    const modelResolver = resolver({ reasoningEffort: 'high' });

    modelResolver.setOverride(KEY, { provider: 'p', model: 'm', reasoningEffort: 'low' });
    expect(modelResolver.getEffectiveRoute(KEY)).toEqual({ provider: 'p', model: 'm', reasoningEffort: 'low' });
    expect(modelResolver.getResumeRoute(KEY)).toEqual({ provider: 'p', model: 'm', reasoningEffort: 'low' });

    modelResolver.setOverride(KEY, { provider: 'p', model: 'm' });
    expect(modelResolver.getEffectiveRoute(KEY)).toEqual({ provider: 'p', model: 'm' });
    expect(modelResolver.getResumeRoute(KEY)).toEqual({ provider: 'p', model: 'm' });
  });
});
