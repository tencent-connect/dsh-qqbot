import { describe, expect, it } from 'vitest';
import { addExtraRoot, configDraft, configPatch, DEFAULT_IDLE_TIMEOUT_MS, extraRootError, idleTimeoutOptions, isBroadRoot, isConfigDirty, MAX_EXTRA_ROOTS, modelRefOf, normalizeConfig, parseConfigDraft, parseModelRef, reasoningEffortOptions, rebaseConfig, type ConfigWire } from './config-form-state.ts';
import { MAX_SESSION_IDLE_TIMEOUT_MS } from '../shared/session-idle-timeout.ts';

function baseline(): ConfigWire {
  return {
    appId: 'account-a', provider: '', model: '', cwd: '/old', streaming: true,
    access: { c2cMode: 'allowlist', c2cAllow: ['owner'], groupMode: 'open', groupAllow: [] },
  };
}

describe('config form draft reconciliation', () => {
  it('keeps a group edit while accepting a newly bound private owner and untouched fields', () => {
    const initial = baseline();
    const form: ConfigWire = { ...initial, access: { ...initial.access!, groupMode: 'allowlist', groupAllow: ['group-a'] } };
    const incoming: ConfigWire = { ...initial, cwd: '/new', streaming: false, access: { ...initial.access!, c2cAllow: ['new-owner'] } };

    const refreshed = rebaseConfig(initial, form, incoming);

    expect(refreshed.access).toEqual({ c2cMode: 'allowlist', c2cAllow: ['new-owner'], groupMode: 'allowlist', groupAllow: ['group-a'] });
    expect(refreshed.streaming).toBe(false);
    expect(refreshed.cwd).toBe('/new');
    expect(configPatch(incoming, refreshed)).toEqual({ access: refreshed.access });
  });

  it('preserves and submits upstream prompt edits while refreshing untouched model defaults', () => {
    const initial = baseline();
    const form = { ...initial, groupPrompt: 'keep my draft' };
    const incoming = { ...initial, model: 'new-default' };

    const refreshed = rebaseConfig(initial, form, incoming);

    expect(refreshed.groupPrompt).toBe('keep my draft');
    expect(refreshed.model).toBe('new-default');
    expect(isConfigDirty(incoming, refreshed)).toBe(true);
    expect(configPatch(initial, form)).toEqual({ groupPrompt: 'keep my draft' });
  });

  it('clears a restored draft when a save completed before the client reloaded', () => {
    const initial = baseline();
    const submitted = { ...initial, directPrompt: 'saved instruction' };
    const restored = rebaseConfig(initial, submitted, submitted);

    expect(isConfigDirty(submitted, restored)).toBe(false);
  });

  it('normalizes submitted allowlists without modifying editable blank lines', () => {
    const form = baseline();
    form.access!.c2cAllow = [' owner ', '', 'owner', 'second', '  '];

    const submitted = normalizeConfig(form);

    expect(submitted.access!.c2cAllow).toEqual(['owner', 'second']);
    expect(form.access!.c2cAllow).toEqual([' owner ', '', 'owner', 'second', '  ']);
  });

  it('never submits credential values or stores unrecognized response fields', () => {
    const initial = baseline();
    const serverResponse = { ...initial, appSecret: 'must-not-store', newSecret: 'unknown' };

    expect(configPatch(initial, serverResponse)).toEqual({});
    const stored = configDraft(serverResponse, { ...serverResponse, model: 'edited' });
    expect(JSON.stringify(stored)).not.toContain('must-not-store');
    expect(JSON.stringify(stored)).not.toContain('newSecret');
    expect(stored.form.model).toBe('edited');
  });

  it('submits a working-directory edit without surrounding blanks and keeps it through a refresh', () => {
    const base = baseline();
    expect(configPatch(base, normalizeConfig({ ...base, cwd: ' ~/projects ' }))).toEqual({ cwd: '~/projects' });
    const rebased = rebaseConfig(base, { ...base, cwd: '' }, { ...base, cwd: '/elsewhere', streaming: false });
    expect(rebased.cwd).toBe('');
    expect(rebased.streaming).toBe(false);
    expect(configDraft(rebased, rebased).form.cwd).toBe('');
    expect(parseConfigDraft({ baseline: base, form: { ...base, cwd: 42 } })).toBeUndefined();
  });

  it('rejects corrupt persisted field values', () => {
    expect(parseConfigDraft({ baseline: baseline(), form: { model: { invalid: true } } })).toBeUndefined();
    expect(parseConfigDraft({ baseline: baseline(), form: { access: { c2cMode: 'open' } } })).toBeUndefined();
    expect(parseConfigDraft(configDraft(baseline(), { ...baseline(), model: 'draft' }))?.form.model).toBe('draft');
  });
});

describe('command-mode drafts', () => {
  it('rebases a mode draft onto a revoked list and its new revision', () => {
    const base = { ...baseline(), accessRevision: 'old' };
    const form = { ...base, access: { ...base.access!, commandMode: 'disabled' as const } };
    const fresh = { ...base, accessRevision: 'new', access: { ...base.access!, c2cAllow: [] } };
    const updated = rebaseConfig(base, form, fresh);
    expect(updated.access?.c2cAllow).toEqual([]);
    expect(configDraft(fresh, updated).baseline.accessRevision).toBe('new');
    expect(configPatch(fresh, updated).access).toMatchObject({ commandMode: 'disabled', c2cAllow: [] });
  });
  it('preserves a local command edit when the group list refreshes', () => {
    const base = baseline();
    const form = { ...base, access: { ...base.access!, commandMode: 'disabled' as const } };
    const incoming = { ...base, access: { ...base.access!, groupAllow: ['new-group'] } };
    const updated = rebaseConfig(base, form, incoming);
    expect(updated.access?.commandMode).toBe('disabled');
    expect(updated.access?.groupAllow).toEqual(['new-group']);
    expect(parseConfigDraft({ baseline: base, form: updated })).toBeDefined();
    expect(parseConfigDraft({ baseline: base, form: { ...updated, access: { ...updated.access, commandMode: 'unexpected' } } })).toBeUndefined();
  });
});

describe('merged provider/model reference', () => {
  it('renders provider and model as one reference', () => {
    expect(modelRefOf({})).toBe('');
    expect(modelRefOf({ model: 'm1' })).toBe('m1');
    expect(modelRefOf({ provider: 'deepseek' })).toBe('deepseek/');
    expect(modelRefOf({ provider: 'deepseek', model: 'deepseek-chat' })).toBe('deepseek/deepseek-chat');
  });

  it('splits on the first slash so model ids may contain slashes', () => {
    expect(parseModelRef('deepseek/deepseek-chat')).toEqual({ provider: 'deepseek', model: 'deepseek-chat' });
    expect(parseModelRef('openrouter/deepseek/deepseek-chat')).toEqual({ provider: 'openrouter', model: 'deepseek/deepseek-chat' });
    expect(parseModelRef('  deepseek/deepseek-chat  ')).toEqual({ provider: 'deepseek', model: 'deepseek-chat' });
  });

  it('treats a bare value as a model id and empty as full inheritance', () => {
    expect(parseModelRef('deepseek-chat')).toEqual({ provider: '', model: 'deepseek-chat' });
    expect(parseModelRef('')).toEqual({ provider: '', model: '' });
    expect(parseModelRef('   ')).toEqual({ provider: '', model: '' });
    // 仅提供方（尾部斜杠）解析为继承该提供方的默认模型
    expect(parseModelRef('deepseek/')).toEqual({ provider: 'deepseek', model: '' });
  });

  it('round-trips the displayed reference back into config keys', () => {
    const form: ConfigWire = { provider: 'deepseek', model: 'deepseek-chat' };
    expect(parseModelRef(modelRefOf(form))).toEqual({ provider: 'deepseek', model: 'deepseek-chat' });
    const providerOnly: ConfigWire = { provider: 'deepseek', model: '' };
    expect(parseModelRef(modelRefOf(providerOnly))).toEqual({ provider: 'deepseek', model: '' });
  });
});

describe('reasoning effort setting', () => {
  it('submits a trimmed reasoningEffort and keeps it through a stored draft', () => {
    const base = baseline();
    const form: ConfigWire = { ...base, reasoningEffort: ' high ' };

    expect(configPatch(base, normalizeConfig(form))).toEqual({ reasoningEffort: 'high' });
    expect(rebaseConfig(base, form, { ...base, streaming: false }).reasoningEffort).toBe(' high ');
    expect(parseConfigDraft(configDraft(base, { ...base, reasoningEffort: 'high' }))?.form.reasoningEffort).toBe('high');
    expect(parseConfigDraft({ baseline: base, form: { ...base, reasoningEffort: 42 } })).toBeUndefined();
  });

  it('lets an empty reasoningEffort clear a saved level back to the model default', () => {
    const base: ConfigWire = { ...baseline(), reasoningEffort: 'high' };
    expect(configPatch(base, { ...base, reasoningEffort: '' })).toEqual({ reasoningEffort: '' });
    expect(rebaseConfig(base, { ...base, reasoningEffort: '' }, base).reasoningEffort).toBe('');
  });

  it('offers the model default first, then the host efforts in order', () => {
    const efforts = [{ id: 'low', name: '低' }, { id: 'medium', name: '中' }, { id: 'high', name: '高' }];
    expect(reasoningEffortOptions(efforts, '')).toEqual([
      { value: '', label: '模型默认' },
      { value: 'low', label: '低' },
      { value: 'medium', label: '中' },
      { value: 'high', label: '高' },
    ]);
    expect(reasoningEffortOptions(efforts, '', 'medium')[0]).toEqual({ value: '', label: '模型默认（中）' });
    expect(reasoningEffortOptions(efforts, '', '')[0]).toEqual({ value: '', label: '模型默认' });
  });

  it('keeps a current value outside the catalog selectable instead of silently dropping it', () => {
    const options = reasoningEffortOptions([{ id: 'high', name: '高' }], 'turbo', 'high');
    expect(options.map((option) => option.value)).toEqual(['', 'high', 'turbo']);
    expect(options.at(-1)?.label).toBe('turbo（当前配置）');
    expect(reasoningEffortOptions([], '')).toEqual([{ value: '', label: '模型默认' }]);
    expect(reasoningEffortOptions([], 'high')).toEqual([
      { value: '', label: '模型默认' },
      { value: 'high', label: 'high（当前配置）' },
    ]);
  });
});

describe('message-handling-mode drafts', () => {
  it('submits a mode change and preserves the edit through a server refresh', () => {
    const base = baseline();
    const form: ConfigWire = { ...base, messageHandlingMode: 'interrupt' };

    expect(configPatch(base, form)).toEqual({ messageHandlingMode: 'interrupt' });
    const rebased = rebaseConfig(base, form, { ...base, streaming: false });
    expect(rebased.messageHandlingMode).toBe('interrupt');
    expect(rebased.streaming).toBe(false);
    expect(configDraft(rebased, form).form.messageHandlingMode).toBe('interrupt');
  });

  it('rejects an unknown persisted mode', () => {
    const base = baseline();
    expect(parseConfigDraft({ baseline: base, form: { ...base, messageHandlingMode: 'bogus' as never } })).toBeUndefined();
    expect(parseConfigDraft(configDraft(base, { ...base, messageHandlingMode: 'queue' }))?.form.messageHandlingMode).toBe('queue');
  });
});

describe('session-idle-timeout drafts', () => {
  it('submits a timeout edit and keeps it through a server refresh', () => {
    const base = baseline();
    const form: ConfigWire = { ...base, sessionIdleTimeout: 1_800_000 };

    expect(configPatch(base, form)).toEqual({ sessionIdleTimeout: 1_800_000 });
    const rebased = rebaseConfig(base, form, { ...base, streaming: false });
    expect(rebased.sessionIdleTimeout).toBe(1_800_000);
    expect(rebased.streaming).toBe(false);
    expect(configDraft(rebased, form).form.sessionIdleTimeout).toBe(1_800_000);
    // 关闭回收同样是一次可提交的修改（0 而非缺省）
    expect(configPatch({ ...base, sessionIdleTimeout: 1_800_000 }, { ...base, sessionIdleTimeout: 0 })).toEqual({ sessionIdleTimeout: 0 });
  });

  it('drops a stored draft whose timeout is not a number, but keeps hand-written out-of-range values', () => {
    const base = baseline();
    for (const sessionIdleTimeout of ['1800000', Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(parseConfigDraft({ baseline: base, form: { ...base, sessionIdleTimeout } })).toBeUndefined();
    }
    // 配置文件里手写的 -1（不回收）或超出设置页范围的值是已保存配置：不能让整份草稿连同其他修改一起丢失
    const edited = { ...base, model: 'unsaved-model' };
    for (const sessionIdleTimeout of [-1, MAX_SESSION_IDLE_TIMEOUT_MS + 1]) {
      const restored = parseConfigDraft(configDraft({ ...base, sessionIdleTimeout }, { ...edited, sessionIdleTimeout }));
      expect(restored?.baseline.sessionIdleTimeout).toBe(sessionIdleTimeout);
      expect(restored?.form.model).toBe('unsaved-model');
    }
    expect(parseConfigDraft(configDraft(base, { ...base, sessionIdleTimeout: 0 }))?.form.sessionIdleTimeout).toBe(0);
    expect(parseConfigDraft(configDraft(base, { ...base, sessionIdleTimeout: MAX_SESSION_IDLE_TIMEOUT_MS }))?.form.sessionIdleTimeout)
      .toBe(MAX_SESSION_IDLE_TIMEOUT_MS);
  });
});

describe('idle-timeout duration choices', () => {
  const MINUTE = 60_000;

  it('offers fixed presets from 15 minutes to one day, labelled in minutes, hours and days', () => {
    const options = idleTimeoutOptions(0);
    expect(options.map((option) => option.value)).toEqual([15, 30, 60, 120, 360, 720, 1440].map((minutes) => minutes * MINUTE));
    expect(options.map((option) => option.label)).toEqual(['15 分钟', '30 分钟', '1 小时', '2 小时', '6 小时', '12 小时', '1 天']);
    expect(DEFAULT_IDLE_TIMEOUT_MS).toBe(30 * MINUTE);
  });

  it('keeps a hand-written non-preset value selectable so the saved setting is shown as is', () => {
    const options = idleTimeoutOptions(90 * MINUTE);
    expect(options.map((option) => option.value)).toEqual([15, 30, 60, 90, 120, 360, 720, 1440].map((minutes) => minutes * MINUTE));
    // 非整点仍按分钟显示
    expect(options.find((option) => option.value === 90 * MINUTE)?.label).toBe('自定义（90 分钟）');
    expect(idleTimeoutOptions(90_000).find((option) => option.value === 90_000)?.label).toBe('自定义（1.5 分钟）');
    // 非整分钟的手写值：分钟数最多保留 1 位小数，不显示浮点尾数；不足 0.05 分钟按毫秒显示
    const labelOf = (ms: number): string | undefined => idleTimeoutOptions(ms).find((option) => option.value === ms)?.label;
    expect(labelOf(24 * 60 * MINUTE + 1)).toBe('自定义（1 天）');
    expect(labelOf(15 * MINUTE + 3_000)).toBe('自定义（15.1 分钟）');
    expect(labelOf(1_000)).toBe('自定义（1000 毫秒）');
  });
});

describe('vision and extra-root drafts', () => {
  it('submits a vision edit and keeps it through a server refresh', () => {
    const base: ConfigWire = { ...baseline(), vision: { enabled: false, provider: '', model: '' } };
    const form: ConfigWire = { ...base, vision: { enabled: true, provider: 'pi-ai', model: 'qwen-vl-max' } };
    expect(configPatch(base, form)).toEqual({ vision: { enabled: true, provider: 'pi-ai', model: 'qwen-vl-max' } });
    const rebased = rebaseConfig(base, form, { ...base, cwd: '/new' });
    expect(rebased.vision).toEqual({ enabled: true, provider: 'pi-ai', model: 'qwen-vl-max' });
    expect(rebased.cwd).toBe('/new');
    expect(configDraft(rebased, form).form.vision).toEqual(form.vision);
  });

  it('normalizes a vision reference like the server does, so the readback matches the submission', () => {
    const base: ConfigWire = { ...baseline(), vision: { enabled: true, provider: 'pi-ai', model: 'qwen-vl-max' } };
    const edited: ConfigWire = { ...base, vision: { enabled: true, provider: ' pi-ai ', model: ' qwen-vl-max ' } };
    expect(normalizeConfig(edited).vision).toEqual(base.vision);
    expect(configPatch(base, normalizeConfig(edited))).toEqual({});
    // 编辑态保留原样，只有提交快照被规范化
    expect(edited.vision?.model).toBe(' qwen-vl-max ');
  });

  it('normalizes extra roots (trim, drop blank lines, dedupe) and treats a cleared field as empty', () => {
    const base: ConfigWire = { ...baseline(), sendFile: { extraRoots: [] } };
    const edited: ConfigWire = { ...base, sendFile: { extraRoots: [' /srv/share ', '', '~/projects', '/srv/share', '  '] } };
    expect(normalizeConfig(edited).sendFile).toEqual({ extraRoots: ['/srv/share', '~/projects'] });
    expect(configPatch(base, { ...base, sendFile: { extraRoots: [] } })).toEqual({});
    const rebased = rebaseConfig(base, edited, { ...base, sendFile: { extraRoots: ['/other'] } });
    expect(rebased.sendFile).toEqual({ extraRoots: [' /srv/share ', '', '~/projects', '/srv/share', '  '] });
  });

  it('drops a stored draft whose nested settings are malformed', () => {
    const base = baseline();
    expect(parseConfigDraft({ baseline: base, form: { ...base, vision: { enabled: 'yes' } } })).toBeUndefined();
    expect(parseConfigDraft({ baseline: base, form: { ...base, vision: ['pi-ai', 'vl'] } })).toBeUndefined();
    expect(parseConfigDraft({ baseline: base, form: { ...base, sendFile: { extraRoots: '/srv/share' } } })).toBeUndefined();
    expect(parseConfigDraft({ baseline: base, form: { ...base, sendFile: { extraRoots: [42] } } })).toBeUndefined();
    const valid: ConfigWire = { ...base, vision: { enabled: true, provider: 'pi-ai', model: 'vl' }, sendFile: { extraRoots: ['/srv/share'] } };
    expect(parseConfigDraft({ baseline: base, form: valid })?.form).toMatchObject({ vision: valid.vision, sendFile: valid.sendFile });
  });
});

describe('extra-root input validation', () => {
  it.each(['/srv/share', '~/projects', '~', 'C:\\Users\\me', 'D:/share', '\\\\server\\share'])('accepts %s like the server does', (path) => {
    expect(extraRootError(path)).toBeNull();
    expect(extraRootError(`  ${path}  `)).toBeNull();
  });

  it.each([
    ['share', '绝对路径'],
    ['./share', '绝对路径'],
    ['../share', '绝对路径'],
    ['~alice/work', '绝对路径'],
    ['share\n/more', '控制字符'],
  ])('rejects %j before it reaches the server', (path, fragment) => {
    expect(extraRootError(path)).toContain(fragment);
    expect(extraRootError('x'.repeat(4097))).toContain('过长');
  });

  it('appends a trimmed, unique entry and leaves the list untouched on error', () => {
    expect(addExtraRoot([], ' /srv/share ')).toEqual({ roots: ['/srv/share'], error: null });
    expect(addExtraRoot(['/srv/share'], '/srv/share')).toEqual({ roots: ['/srv/share'], error: '该目录已在列表中' });
    expect(addExtraRoot(['/srv/share'], 'relative')).toEqual({ roots: ['/srv/share'], error: expect.stringContaining('绝对路径') });
    const full = Array.from({ length: MAX_EXTRA_ROOTS }, (_value, index) => `/srv/${index}`);
    expect(addExtraRoot(full, '/srv/new')).toEqual({ roots: full, error: '最多添加 32 个目录' });
  });

  it('flags only whole-home or root directories as overly broad', () => {
    expect(isBroadRoot('~')).toBe(true);
    expect(isBroadRoot('/')).toBe(true);
    expect(isBroadRoot('~/projects')).toBe(false);
    expect(isBroadRoot('/srv')).toBe(false);
  });
});
