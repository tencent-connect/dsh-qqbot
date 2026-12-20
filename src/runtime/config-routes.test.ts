/**
 * 配置端点单元测试 —— 方法分发、配置读写校验、候选数据与降级。
 * 传输面（信封/围栏/405）由宿主 Connection 通道承载，见 rpc-carrier.test.ts。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfigRpcHandler, type ConfigRpcOptions } from './config-routes.ts';
import { readProfileAccess, persistCredentialsToProfile, updateProfileConfig, accessRevision } from '../setup/persist.ts';
import { CONFIG_METHODS, RPC_ERROR_CODES } from '../shared/rpc-protocol.ts';
import { MAX_SESSION_IDLE_TIMEOUT_MS } from '../shared/session-idle-timeout.ts';
import type { RpcResult } from '../rpc-carrier.ts';

/** persist 依赖 getProfileDir：用可控 mock 替换（其余导出保留） */
const profileDirState = vi.hoisted(() => ({ dir: undefined as string | undefined }));
vi.mock('../shared/index.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getProfileDir: () => profileDirState.dir };
});

const signal = (): AbortSignal => new AbortController().signal;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function createHarness(options: ConfigRpcOptions = {}) {
  const handler = createConfigRpcHandler(logger, options);
  const call = (method: string, payload: Record<string, unknown> = {}): Promise<RpcResult> =>
    Promise.resolve(handler(method, method === CONFIG_METHODS.configSet
      ? { expectedAppId: options.boundAppId?.() ?? (options.currentConfig?.().appId as string | undefined) ?? null, ...payload }
      : payload, signal()));
  return { call };
}

afterEach(() => {
  if (profileDirState.dir !== undefined) {
    rmSync(profileDirState.dir, { recursive: true, force: true });
    profileDirState.dir = undefined;
  }
});

describe('config rpc handler', () => {
  it('分发全部已知方法，未知方法报 unknown-method', async () => {
    const commands = vi.fn(() => []);
    const { call } = createHarness({
      boundAppId: () => '102120114',
      onUpdateConfig: () => true,
      commands,
    });
    for (const method of Object.values(CONFIG_METHODS)) {
      const result = await call(method);
      expect(result.ok === true || result.error?.code !== RPC_ERROR_CODES.unknownMethod).toBe(true);
    }
    expect(await call('config.nope')).toMatchObject({ ok: false, error: { code: RPC_ERROR_CODES.unknownMethod } });
  });

  it('config.get：回显生效配置且剔除 appSecret 与已退役配置', async () => {
    const { call } = createHarness({
      currentConfig: () => ({ appId: '102120114', appSecret: 'SECRET', requireMention: true, cwd: '/tmp/w', sessionIdleTimeout: 1_800_000, memory: { qdrantUrl: 'http://retired.example' } }),
    });
    const result = await call(CONFIG_METHODS.configGet);
    expect(result).toMatchObject({ ok: true, value: { config: { appId: '102120114', requireMention: true, cwd: '/tmp/w', sessionIdleTimeout: 1_800_000, accessRevision: expect.any(String) } } });
    expect(JSON.stringify(result)).not.toMatch(/SECRET|retired\.example/);
  });

  it('config.get：vision 与 sendFile 只回显设置页可编辑的子集', async () => {
    const { call } = createHarness({
      currentConfig: () => ({
        appId: '102120114',
        vision: { enabled: true, provider: 'pi-ai', model: 'qwen-vl-max', defaultPrompt: 'describe', maxBytes: 1, maxTokens: 2, timeoutMs: 3 },
        sendFile: { restrictPaths: false, extraRoots: ['/srv/share'], sendPresentedFiles: false, maxFiles: 9 },
      }),
    });
    const result = await call(CONFIG_METHODS.configGet);
    const config = (result as { value: { config: Record<string, unknown> } }).value.config;
    expect(config.vision).toEqual({ enabled: true, provider: 'pi-ai', model: 'qwen-vl-max' });
    expect(config.sendFile).toEqual({ extraRoots: ['/srv/share'] });
    expect(JSON.stringify(config)).not.toMatch(/defaultPrompt|maxBytes|restrictPaths|maxFiles/);
  });

  it('rejects a previous account revision after credentials change even when the access settings match', async () => {
    profileDirState.dir = mkdtempSync(join(tmpdir(), 'qq-access-rebind-'));
    const initial = readProfileAccess(undefined);
    expect(updateProfileConfig({ access: initial }, profileDirState.dir)).toBe(true);
    const { call: oldCall } = createHarness({
      boundAppId: () => 'old-app',
      currentConfig: () => ({ appId: '__FROM_ENV__', appSecret: 'old-secret', access: initial }),
    });
    const read = async (callFn: typeof oldCall) => {
      const result = await callFn(CONFIG_METHODS.configGet);
      expect(result.ok).toBe(true);
      const config = (result as { value: { config: Record<string, unknown> } }).value.config;
      expect(JSON.stringify(config)).not.toMatch(/old-secret|new-secret/);
      return config;
    };
    const old = await read(oldCall);
    expect(old.appId).toBe('old-app');
    expect(persistCredentialsToProfile({ appId: 'new-app', appSecret: 'new-secret' }, profileDirState.dir)).toBe(true);
    const staleSave = await oldCall(CONFIG_METHODS.configSet, {
      access: { ...old.access, commandMode: 'disabled' }, accessRevision: old.accessRevision,
    });
    expect(staleSave).toMatchObject({ ok: false, error: { code: RPC_ERROR_CODES.configConflict } });
    expect(readProfileAccess(initial, profileDirState.dir)).toEqual(initial);

    const { call } = createHarness({
      boundAppId: () => 'new-app',
      currentConfig: () => ({ appId: 'new-app', appSecret: 'new-secret', access: initial }),
    });
    const fresh = await read(call);
    expect(fresh.appId).toBe('new-app');
    expect(fresh.accessRevision).not.toBe(old.accessRevision);
    const staleNewRoute = await call(CONFIG_METHODS.configSet, {
      access: { ...old.access, commandMode: 'disabled' }, accessRevision: old.accessRevision,
    });
    expect(staleNewRoute).toMatchObject({ ok: false, error: { code: RPC_ERROR_CODES.configConflict } });
    const freshSave = await call(CONFIG_METHODS.configSet, {
      access: { ...fresh.access, commandMode: 'disabled' }, accessRevision: fresh.accessRevision,
    });
    expect(freshSave.ok).toBe(true);
    expect((readProfileAccess(initial, profileDirState.dir) as { commandMode?: string }).commandMode).toBe('disabled');
  });

  it.each([undefined, '', 123, 'old-app', null])('rejects config writes with an invalid or stale expected account: %s', async expectedAppId => {
    const onUpdateConfig = vi.fn(() => true);
    const { call } = createHarness({ boundAppId: () => 'new-app', onUpdateConfig });
    const result = await call(CONFIG_METHODS.configSet, { expectedAppId, model: 'old-model' });
    expect(result).toMatchObject({ ok: false });
    expect(onUpdateConfig).not.toHaveBeenCalled();
  });

  it('checks account identity for non-access writes and excludes it from persisted settings', async () => {
    const onUpdateConfig = vi.fn(() => true);
    const { call } = createHarness({ boundAppId: () => 'new-app', onUpdateConfig });
    expect(await call(CONFIG_METHODS.configSet, { expectedAppId: 'old-app', model: 'old-model' })).toMatchObject({
      ok: false, error: { code: 'config/account-changed' },
    });
    expect(onUpdateConfig).not.toHaveBeenCalled();
    expect(await call(CONFIG_METHODS.configSet, { expectedAppId: 'new-app', model: 'new-model' })).toMatchObject({ ok: true });
    expect(onUpdateConfig).toHaveBeenCalledExactlyOnceWith({ model: 'new-model' });
  });

  it('rejects non-access writes through an old fiber after the persisted account changes', async () => {
    profileDirState.dir = mkdtempSync(join(tmpdir(), 'qq-config-account-'));
    expect(persistCredentialsToProfile({ appId: 'old-app', appSecret: 'old-secret' }, profileDirState.dir)).toBe(true);
    const { call } = createHarness({ boundAppId: () => 'old-app' });
    expect(persistCredentialsToProfile({ appId: 'new-app', appSecret: 'new-secret' }, profileDirState.dir)).toBe(true);
    const patchPath = join(profileDirState.dir, 'cordis.patch.yml');
    const before = readFileSync(patchPath, 'utf8');
    expect(await call(CONFIG_METHODS.configSet, { expectedAppId: 'old-app', model: 'stale-model' })).toMatchObject({ ok: false });
    expect(readFileSync(patchPath, 'utf8')).toBe(before);
  });

  it('config.set：白名单内合法值通过并触发合并写入', async () => {
    const onUpdateConfig = vi.fn(() => true);
    const { call } = createHarness({ onUpdateConfig });
    const result = await call(CONFIG_METHODS.configSet, {
      requireMention: false, accessRevision: accessRevision(readProfileAccess(undefined)),
      access: { c2cMode: 'allowlist', c2cAllow: ['u1'], groupMode: 'open', groupAllow: [] },
    });
    expect(result).toEqual({ ok: true, value: { ok: true, message: '配置已保存，插件将自动重载（进行中的机器人会话将重置）' } });
  });

  it.each(['open', 'allowlist', 'disabled'])('saves command mode %s through the existing config method', async commandMode => {
    const onUpdateConfig = vi.fn(() => true);
    const { call } = createHarness({ onUpdateConfig });
    const result = await call(CONFIG_METHODS.configSet, {
      accessRevision: accessRevision(readProfileAccess(undefined)),
      access: { c2cMode: 'open', c2cAllow: [], groupMode: 'allowlist', groupAllow: ['group'], commandMode },
    });
    expect(result.ok).toBe(true);
    expect(onUpdateConfig).toHaveBeenCalledWith(expect.objectContaining({ access: expect.objectContaining({ commandMode, groupAllow: ['group'] }) }));
  });

  it.each(['c2cAllow', 'groupAllow'] as const)('rejects a stale %s snapshot after revocation and accepts a refreshed mode change', async list => {
    profileDirState.dir = mkdtempSync(join(tmpdir(), 'qq-access-revoke-'));
    const initial = readProfileAccess(undefined);
    initial[list] = ['revoked-peer'];
    updateProfileConfig({ access: initial }, profileDirState.dir);
    const { call } = createHarness({ currentConfig: () => ({ access: initial }) });
    const read = async () => {
      const result = await call(CONFIG_METHODS.configGet);
      return (result as { value: { config: Record<string, unknown> & { access: Record<string, unknown>; accessRevision: string } } }).value.config;
    };
    const old = await read();
    updateProfileConfig({ access: { ...initial, [list]: [] } }, profileDirState.dir);
    const fresh = await read();
    expect((fresh.access as Record<string, unknown>)[list]).toEqual([]);
    const staleSave = await call(CONFIG_METHODS.configSet, {
      access: { ...old.access, commandMode: 'disabled' }, accessRevision: old.accessRevision,
    });
    expect(staleSave).toMatchObject({ ok: false, error: { code: RPC_ERROR_CODES.configConflict } });
    expect((readProfileAccess(initial, profileDirState.dir) as Record<string, unknown>)[list]).toEqual([]);
    const save = await call(CONFIG_METHODS.configSet, {
      access: { ...fresh.access, commandMode: 'disabled' }, accessRevision: fresh.accessRevision,
    });
    expect(save.ok).toBe(true);
    expect(readProfileAccess(initial, profileDirState.dir)).toMatchObject({ [list]: [], commandMode: 'disabled' });
  });

  it('rejects access writes without a revision instead of trusting an old browser', async () => {
    const onUpdateConfig = vi.fn(() => true);
    const { call } = createHarness({ onUpdateConfig });
    expect(await call(CONFIG_METHODS.configSet, { access: readProfileAccess(undefined) })).toMatchObject({ ok: false, error: { code: RPC_ERROR_CODES.configConflict } });
    expect(onUpdateConfig).not.toHaveBeenCalled();
  });

  it('rejects unknown command modes before writing the profile', async () => {
    const onUpdateConfig = vi.fn(() => true);
    const { call } = createHarness({ onUpdateConfig });
    expect(await call(CONFIG_METHODS.configSet, {
      access: { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [], commandMode: 'unexpected' },
    })).toMatchObject({ ok: false, error: { code: 'config/invalid' } });
    expect(onUpdateConfig).not.toHaveBeenCalled();
  });

  it('config.set：凭据字段被拒绝并引导绑定功能', async () => {
    const { call } = createHarness();
    const result = await call(CONFIG_METHODS.configSet, { appSecret: 'xxx' });
    expect(result).toMatchObject({ ok: false, error: { code: 'config/invalid', message: expect.stringContaining('凭据') } });
  });

  it('config.set：cwd 接受绝对路径与 ~ 开头，空串表示默认目录，其余拒绝', async () => {
    const onUpdateConfig = vi.fn(() => true);
    const { call } = createHarness({ onUpdateConfig });
    expect(await call(CONFIG_METHODS.configSet, { cwd: ' /mnt/workspace/dsh ' })).toMatchObject({ ok: true });
    expect(onUpdateConfig).toHaveBeenLastCalledWith({ cwd: '/mnt/workspace/dsh' });
    expect(await call(CONFIG_METHODS.configSet, { cwd: '~/projects' })).toMatchObject({ ok: true });
    expect(onUpdateConfig).toHaveBeenLastCalledWith({ cwd: '~/projects' });
    expect(await call(CONFIG_METHODS.configSet, { cwd: '~' })).toMatchObject({ ok: true });
    expect(await call(CONFIG_METHODS.configSet, { cwd: '   ' })).toMatchObject({ ok: true });
    expect(onUpdateConfig).toHaveBeenLastCalledWith({ cwd: '' });
    expect(await call(CONFIG_METHODS.configSet, { cwd: '' })).toMatchObject({ ok: true });
    expect(onUpdateConfig).toHaveBeenLastCalledWith({ cwd: '' });
    expect(onUpdateConfig).toHaveBeenCalledTimes(5);
    for (const cwd of ['workspace', './workspace', '../other', '~alice/work', '~ /x', '/etc/\0x', 'x'.repeat(4097), 42]) {
      expect(await call(CONFIG_METHODS.configSet, { cwd })).toMatchObject({ ok: false, error: { code: 'config/invalid', message: expect.stringContaining('cwd') } });
    }
    expect(onUpdateConfig).toHaveBeenCalledTimes(5);
  });

  it('config.set：vision 接受提供方/模型并去首尾空白，与当前生效对象合并后保留未暴露的手写项', async () => {
    // 生效配置随写入更新，模拟保存重载后新 fiber 读到的值
    const current: Record<string, unknown> = { vision: { enabled: false, provider: '', model: '', defaultPrompt: 'my prompt', maxTokens: 4096 } };
    const onUpdateConfig = vi.fn((patch: Record<string, unknown>) => {
      Object.assign(current, patch);
      return true;
    });
    const { call } = createHarness({ onUpdateConfig, currentConfig: () => current });
    expect(await call(CONFIG_METHODS.configSet, { vision: { enabled: true, provider: ' pi-ai ', model: ' qwen-vl-max ' } })).toMatchObject({ ok: true });
    expect(onUpdateConfig).toHaveBeenLastCalledWith({
      vision: { enabled: true, provider: 'pi-ai', model: 'qwen-vl-max', defaultPrompt: 'my prompt', maxTokens: 4096 },
    });
    // 只改开关：provider / model 取当前生效值
    expect(await call(CONFIG_METHODS.configSet, { vision: { enabled: false } })).toMatchObject({ ok: true });
    expect(onUpdateConfig).toHaveBeenLastCalledWith({ vision: { enabled: false, provider: 'pi-ai', model: 'qwen-vl-max', defaultPrompt: 'my prompt', maxTokens: 4096 } });
    // 未提供 currentConfig（自定义写入路径）时只落子集
    const bare = vi.fn(() => true);
    const bareCall = createHarness({ onUpdateConfig: bare }).call;
    expect(await bareCall(CONFIG_METHODS.configSet, { vision: { enabled: true, provider: 'a', model: 'b' } })).toMatchObject({ ok: true });
    expect(bare).toHaveBeenLastCalledWith({ vision: { enabled: true, provider: 'a', model: 'b' } });
  });

  it('config.set：vision 启用时缺模型被拒绝，子集之外的键被拒绝', async () => {
    const onUpdateConfig = vi.fn(() => true);
    const { call } = createHarness({ onUpdateConfig });
    for (const vision of [
      { enabled: true, provider: '', model: '' },
      { enabled: true, provider: 'pi-ai', model: '   ' },
      { enabled: true, model: 'qwen-vl-max' },
    ]) {
      expect(await call(CONFIG_METHODS.configSet, { vision })).toMatchObject({ ok: false, error: { code: 'config/invalid', message: expect.stringContaining('视觉模型') } });
    }
    for (const vision of [
      { enabled: true, provider: 'pi-ai', model: 'qwen-vl-max', maxTokens: 99999 },
      { enabled: 'yes', provider: 'pi-ai', model: 'qwen-vl-max' },
      { provider: 42, model: 'qwen-vl-max' },
      ['pi-ai', 'qwen-vl-max'],
    ]) {
      expect(await call(CONFIG_METHODS.configSet, { vision })).toMatchObject({ ok: false, error: { code: 'config/invalid', message: expect.stringContaining('vision') } });
    }
    expect(onUpdateConfig).not.toHaveBeenCalled();
  });

  it('config.set：sendFile.extraRoots 去空白、丢弃空行、去重，并与当前生效对象合并', async () => {
    const onUpdateConfig = vi.fn(() => true);
    const { call } = createHarness({
      onUpdateConfig,
      currentConfig: () => ({ sendFile: { restrictPaths: false, extraRoots: [], sendPresentedFiles: false, maxFiles: 2 } }),
    });
    expect(await call(CONFIG_METHODS.configSet, {
      sendFile: { extraRoots: [' /srv/share ', '', '~/projects', '/srv/share', '  ', '~'] },
    })).toMatchObject({ ok: true });
    expect(onUpdateConfig).toHaveBeenLastCalledWith({
      sendFile: { restrictPaths: false, extraRoots: ['/srv/share', '~/projects', '~'], sendPresentedFiles: false, maxFiles: 2 },
    });
    // 清空：只落 extraRoots，其余手写项保留
    expect(await call(CONFIG_METHODS.configSet, { sendFile: { extraRoots: [] } })).toMatchObject({ ok: true });
    expect(onUpdateConfig).toHaveBeenLastCalledWith({
      sendFile: { restrictPaths: false, extraRoots: [], sendPresentedFiles: false, maxFiles: 2 },
    });
  });

  it('config.set：sendFile.extraRoots 的非法目录、超量与子集之外的键被拒绝', async () => {
    const onUpdateConfig = vi.fn(() => true);
    const { call } = createHarness({ onUpdateConfig });
    for (const extraRoots of [
      ['workspace'], ['./workspace'], ['../other'], ['~alice/work'], ['/etc/\0x'],
      'not-an-array', [42],
      Array.from({ length: 33 }, (_value, index) => `/srv/share-${index}`),
    ]) {
      expect(await call(CONFIG_METHODS.configSet, { sendFile: { extraRoots } })).toMatchObject({ ok: false, error: { code: 'config/invalid', message: expect.stringContaining('sendFile') } });
    }
    expect(await call(CONFIG_METHODS.configSet, { sendFile: { extraRoots: [], restrictPaths: false } })).toMatchObject({
      ok: false, error: { code: 'config/invalid', message: expect.stringContaining('sendFile') },
    });
    expect(onUpdateConfig).not.toHaveBeenCalled();
  });

  it('config.set：未知/类型错误字段被 Schema 拒绝', async () => {
    const { call } = createHarness();
    expect(await call(CONFIG_METHODS.configSet, { maxQueue: 50 })).toMatchObject({ ok: false, error: { code: 'config/invalid' } });
    expect(await call(CONFIG_METHODS.configSet, { requireMention: 'yes' })).toMatchObject({ ok: false, error: { code: 'config/invalid', message: expect.stringContaining('布尔') } });
  });

  it('config.set：messageHandlingMode 合法值通过，非法值拒绝', async () => {
    const onUpdateConfig = vi.fn(() => true);
    const { call } = createHarness({ onUpdateConfig });
    expect(await call(CONFIG_METHODS.configSet, { messageHandlingMode: 'interrupt' })).toMatchObject({ ok: true });
    expect(onUpdateConfig).toHaveBeenCalledWith({ messageHandlingMode: 'interrupt' });
    expect(await call(CONFIG_METHODS.configSet, { messageHandlingMode: 'bogus' })).toMatchObject({ ok: false, error: { code: 'config/invalid' } });
  });

  it('config.set：sessionIdleTimeout 接受 0 与上限内的毫秒数，负数、字符串与超限被拒绝', async () => {
    const onUpdateConfig = vi.fn(() => true);
    const { call } = createHarness({ onUpdateConfig });
    for (const sessionIdleTimeout of [0, 1_800_000, 90_000, MAX_SESSION_IDLE_TIMEOUT_MS]) {
      expect(await call(CONFIG_METHODS.configSet, { sessionIdleTimeout })).toMatchObject({ ok: true });
      expect(onUpdateConfig).toHaveBeenLastCalledWith({ sessionIdleTimeout });
    }
    expect(onUpdateConfig).toHaveBeenCalledTimes(4);
    for (const sessionIdleTimeout of [-1, '1800000', Number.NaN, Number.POSITIVE_INFINITY, MAX_SESSION_IDLE_TIMEOUT_MS + 1]) {
      expect(await call(CONFIG_METHODS.configSet, { sessionIdleTimeout })).toMatchObject({ ok: false, error: { code: 'config/invalid', message: expect.stringContaining('sessionIdleTimeout') } });
    }
    expect(onUpdateConfig).toHaveBeenCalledTimes(4);
  });

  it('config.set：reasoningEffort 去首尾空白后写入，留空可清除，非字符串被拒绝', async () => {
    const onUpdateConfig = vi.fn(() => true);
    const { call } = createHarness({ onUpdateConfig });
    expect(await call(CONFIG_METHODS.configSet, { reasoningEffort: ' high ' })).toMatchObject({ ok: true });
    expect(onUpdateConfig).toHaveBeenLastCalledWith({ reasoningEffort: 'high' });
    expect(await call(CONFIG_METHODS.configSet, { reasoningEffort: '' })).toMatchObject({ ok: true });
    expect(onUpdateConfig).toHaveBeenLastCalledWith({ reasoningEffort: '' });
    expect(await call(CONFIG_METHODS.configSet, { reasoningEffort: 3 })).toMatchObject({ ok: false, error: { code: 'config/invalid' } });
    expect(onUpdateConfig).toHaveBeenCalledTimes(2);
  });

  it('config.get：回显 reasoningEffort 供设置页回填', async () => {
    const { call } = createHarness({
      currentConfig: () => ({ appId: '102120114', provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }),
    });
    expect(await call(CONFIG_METHODS.configGet)).toMatchObject({
      ok: true, value: { config: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } },
    });
  });

  it('commands.list：返回注入的命令清单，未注入时为空数组', async () => {
    const commands = [{ name: '/bot-help', description: '帮助' }];
    const { call } = createHarness({ commands: () => commands });
    expect(await call(CONFIG_METHODS.commands)).toEqual({ ok: true, value: { commands } });
    expect(await createHarness().call(CONFIG_METHODS.commands)).toEqual({ ok: true, value: { commands: [] } });
  });

  it('model.options 返回预设候选，model.catalog 一次聚合全部提供方的模型', async () => {
    const models = vi.fn(async (provider: string) => (provider === 'a' ? [{ id: 'a1', name: 'A1' }] : [{ id: 'b1', name: 'B1' }]));
    const modelOptions = {
      providers: () => [{ id: 'a', name: 'A 账号' }, { id: 'b', name: 'B' }],
      presets: async () => [{ id: 'base', name: 'Base' }],
      models,
    };
    const { call } = createHarness({ modelOptions });
    expect(await call(CONFIG_METHODS.modelOptions)).toMatchObject({
      ok: true,
      value: { providers: [{ id: 'a', name: 'A 账号' }, { id: 'b', name: 'B' }], presets: [{ id: 'base', name: 'Base' }] },
    });
    expect(await call(CONFIG_METHODS.modelCatalog)).toEqual({
      ok: true,
      value: {
        providers: [
          { id: 'a', name: 'A 账号', models: [{ id: 'a1', name: 'A1' }] },
          { id: 'b', name: 'B', models: [{ id: 'b1', name: 'B1' }] },
        ],
      },
    });
    expect(models).toHaveBeenCalledTimes(2);

    const bare = createHarness();
    expect(await bare.call(CONFIG_METHODS.modelCatalog)).toEqual({ ok: true, value: { providers: [] } });
    expect(await bare.call(CONFIG_METHODS.modelOptions)).toMatchObject({ ok: true, value: { presets: [] } });
  });

  it('model.catalog：单个提供方读取失败只缺该组，不影响其余候选', async () => {
    const modelOptions = {
      providers: () => [{ id: 'ok', name: 'OK' }, { id: 'bad', name: 'Bad' }],
      presets: async () => [],
      models: async (provider: string) => {
        if (provider === 'bad') throw new Error('boom');
        return [{ id: 'm1', name: 'M1' }];
      },
    };
    const { call } = createHarness({ modelOptions });
    expect(await call(CONFIG_METHODS.modelCatalog)).toEqual({
      ok: true,
      value: {
        providers: [
          { id: 'ok', name: 'OK', models: [{ id: 'm1', name: 'M1' }] },
          { id: 'bad', name: 'Bad', models: [] },
        ],
      },
    });
  });

  it('model.catalog：透传模型的输入模态，供视觉模型下拉按图片能力排序', async () => {
    const modelOptions = {
      providers: () => [{ id: 'p', name: 'P' }],
      presets: async () => [],
      models: async () => [
        { id: 'vl', name: 'VL', inputModalities: ['text', 'image'] },
        { id: 'plain', name: 'Plain', inputModalities: ['text'] },
        { id: 'unknown', name: 'Unknown' },
      ],
    };
    const { call } = createHarness({ modelOptions });
    const result = await call(CONFIG_METHODS.modelCatalog);
    expect((result as { value: { providers: Array<{ models: Array<{ inputModalities?: string[] }> }> } }).value.providers[0]?.models).toEqual([
      { id: 'vl', name: 'VL', inputModalities: ['text', 'image'] },
      { id: 'plain', name: 'Plain', inputModalities: ['text'] },
      { id: 'unknown', name: 'Unknown' },
    ]);
  });

  it('model.reasoning：按 provider/model 查询思考级别候选，缺失参数被拒绝', async () => {
    const reasoningEfforts = vi.fn(async () => ({
      efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高', description: '更深入' }],
      defaultEffort: 'low',
    }));
    const modelOptions = {
      providers: () => [],
      presets: async () => [],
      models: async () => [],
      reasoningEfforts,
    };
    const { call } = createHarness({ modelOptions });
    expect(await call(CONFIG_METHODS.modelReasoning, { provider: ' p ', model: ' m ' })).toEqual({
      ok: true,
      value: {
        efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高', description: '更深入' }],
        defaultEffort: 'low',
      },
    });
    expect(reasoningEfforts).toHaveBeenCalledWith('p', 'm');
    for (const payload of [{}, { provider: 'p' }, { provider: '  ', model: 'm' }, { provider: 'p', model: '  ' }]) {
      expect(await call(CONFIG_METHODS.modelReasoning, payload)).toMatchObject({ ok: false, error: { code: 'config/invalid' } });
    }
    expect(reasoningEfforts).toHaveBeenCalledTimes(1);
  });

  it('model.reasoning：宿主无法给出思考级别时返回专用错误码，未注入候选源时同样降级', async () => {
    const unavailable = createHarness({
      modelOptions: {
        providers: () => [],
        presets: async () => [],
        models: async () => [],
        reasoningEfforts: async () => undefined,
      },
    });
    expect(await unavailable.call(CONFIG_METHODS.modelReasoning, { provider: 'p', model: 'm' })).toMatchObject({
      ok: false, error: { code: RPC_ERROR_CODES.modelReasoningUnavailable },
    });
    expect(await createHarness().call(CONFIG_METHODS.modelReasoning, { provider: 'p', model: 'm' })).toMatchObject({
      ok: false, error: { code: RPC_ERROR_CODES.modelReasoningUnavailable },
    });
  });
});
