import { describe, it, expect } from 'vitest';
import { ConfigSchema } from './config.ts';
import { MESSAGE_HANDLING_MODES } from './shared/message-handling-mode.ts';

describe('ConfigSchema 默认值（内层外层默认必须对齐：#94-1 不变量）', () => {
  it('完全省略 access → c2cMode open（子 schema 默认生效）', () => {
    const cfg = ConfigSchema({});
    expect(cfg.access.c2cMode).toBe('open');
    expect(cfg.access.commandMode).toBe('open');
    expect(cfg.access.groupMode).toBe('open');
  });

  it('access: {} → 子字段默认填充 open', () => {
    const cfg = ConfigSchema({ access: {} });
    expect(cfg.access.c2cMode).toBe('open');
    expect(cfg.access.commandMode).toBe('open');
  });

  it('access 空值（YAML access: 后无内容）→ open', () => {
    const cfg = ConfigSchema({ access: null });
    expect(cfg.access.c2cMode).toBe('open');
    expect(cfg.access.commandMode).toBe('open');
  });

  it('显式配置不受默认影响', () => {
    const cfg = ConfigSchema({ access: { c2cMode: 'allowlist' } });
    expect(cfg.access.c2cMode).toBe('allowlist');
  });


  it.each(['allowlist', 'disabled'] as const)('preserves an explicit command mode: %s', commandMode => {
    expect(ConfigSchema({ access: { commandMode } }).access.commandMode).toBe(commandMode);
  });

  it('闲置会话默认不回收', () => {
    const cfg = ConfigSchema({});
    expect(cfg.sessionIdleTimeout).toBe(0);
  });

  it.each([
    [{}, 'c2c'],
    [{ proactiveDelivery: {} }, 'c2c'],
    [{ proactiveDelivery: null }, 'c2c'],
    [{ proactiveDelivery: { externalTurns: 'off' } }, 'off'],
    [{ proactiveDelivery: { externalTurns: 'all' } }, 'all'],
  ])('proactiveDelivery.externalTurns：%j → %s', (input, expected) => {
    expect(ConfigSchema(input).proactiveDelivery.externalTurns).toBe(expected);
  });

  it('messageHandlingMode 默认 queue，可显式切到 interrupt', () => {
    expect(ConfigSchema({}).messageHandlingMode).toBe('queue');
    expect(ConfigSchema({ messageHandlingMode: 'interrupt' }).messageHandlingMode).toBe('interrupt');
  });

  it('messageHandlingMode 枚举与共享常量一致（schema/服务端/客户端三处共用一份）', () => {
    for (const mode of MESSAGE_HANDLING_MODES) {
      expect(ConfigSchema({ messageHandlingMode: mode }).messageHandlingMode).toBe(mode);
    }
  });

  it('两个出站增强开关默认关闭', () => {
    const cfg = ConfigSchema({});
    expect(cfg.mirrorWeb).toBe(false);
    expect(cfg.wakeupFallback).toBe(false);
  });

  it('出站增强开关显式开启后生效', () => {
    const cfg = ConfigSchema({ mirrorWeb: true, wakeupFallback: true });
    expect(cfg.mirrorWeb).toBe(true);
    expect(cfg.wakeupFallback).toBe(true);
  });
});
