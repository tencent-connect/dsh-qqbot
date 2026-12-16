import { describe, expect, it } from 'vitest';
import { connectionDisplay } from './connection-view.ts';
import type { BotConnectionInfo } from '../shared/bind-protocol.ts';

const info = (patch: Partial<BotConnectionInfo>): BotConnectionInfo => ({ state: 'connected', since: 0, ...patch });

describe('connectionDisplay', () => {
  it('renders nothing without connection details (older server)', () => {
    expect(connectionDisplay(undefined)).toBeUndefined();
  });

  it('renders nothing for a malformed payload', () => {
    // 热重载窗口：新客户端读到旧服务端的字符串形态
    expect(connectionDisplay('connected' as unknown as BotConnectionInfo)).toBeUndefined();
    expect(connectionDisplay(null as unknown as BotConnectionInfo)).toBeUndefined();
    expect(connectionDisplay({ state: 'paused', since: 0 } as unknown as BotConnectionInfo)).toBeUndefined();
  });

  it('ignores fields of the wrong type rather than rendering them', () => {
    const display = connectionDisplay({
      state: 'connected', since: 0, ping: Number.NaN, attempts: 2, reason: 42 as unknown as string,
    });
    expect(display).toEqual({ word: '在线', detail: '', tone: 'connected', label: '在线', rebind: false });
    // 重连次数不是正整数时，不冒充「第 0 次重连」
    expect(connectionDisplay({ state: 'connecting', since: 0, attempts: 0 })?.word).toBe('连接中');
    expect(connectionDisplay({ state: 'connecting', since: 0, attempts: -1 })?.word).toBe('连接中');
  });

  it('online: shows latency when the SDK has an ACK, nothing before that', () => {
    expect(connectionDisplay(info({ ping: 42 }))).toEqual({
      word: '在线', detail: '42ms', tone: 'connected', label: '在线（42ms）', rebind: false,
    });
    expect(connectionDisplay(info({}))).toEqual({ word: '在线', detail: '', tone: 'connected', label: '在线', rebind: false });
  });

  it('first connection is "connecting" with nothing extra', () => {
    expect(connectionDisplay(info({ state: 'connecting' }))).toEqual({
      word: '连接中', detail: '', tone: 'connecting', label: '连接中', rebind: false,
    });
  });

  it('an automatic reconnect is "reconnecting" with the attempt count and the reason', () => {
    expect(connectionDisplay(info({
      state: 'connecting', attempts: 9, reason: '连接已断开',
    }))).toEqual({
      word: '重连中',
      detail: '第 9 次重连，连接已断开',
      tone: 'connecting',
      label: '重连中（第 9 次重连，连接已断开）',
      rebind: false,
    });
    // resuming 一定是重连，即使没拿到次数
    expect(connectionDisplay(info({ state: 'resuming' }))?.word).toBe('重连中');
  });

  it('offline: says how many tries and what the user should do', () => {
    expect(connectionDisplay(info({
      state: 'disconnected', attempts: 2, reason: '机器人已被封禁，请到 QQ 开放平台确认账号状态',
    }))).toEqual({
      word: '离线',
      detail: '重连 2 次未成功，机器人已被封禁，请到 QQ 开放平台确认账号状态',
      tone: 'disconnected',
      label: '离线（重连 2 次未成功，机器人已被封禁，请到 QQ 开放平台确认账号状态）',
      rebind: false,
    });
    // 启动失败：没有重连次数，只有原因
    expect(connectionDisplay(info({ state: 'disconnected', reason: '启动失败：token fetch failed' }))?.detail)
      .toBe('启动失败：token fetch failed');
  });

  it('a browser-reported outage shows at once, without waiting for the SDK to notice', () => {
    const outage = { word: '网络已断开', detail: '', tone: 'connecting', label: '网络已断开，恢复后自动重连', rebind: false };
    // SDK 还报在线：心跳尚未超时
    expect(connectionDisplay(info({}), true)).toEqual(outage);
    // SDK 已在重连：断网是比「连接已断开」更直接的原因
    expect(connectionDisplay(info({ state: 'connecting', attempts: 3, reason: '连接已断开' }), true)).toEqual(outage);
    // 终态有更具体的原因与动作，不被覆盖
    expect(connectionDisplay(info({ state: 'disconnected', reason: 'AppID 或 AppSecret 不正确', action: 'rebind' }), true))
      .toMatchObject({ word: '离线', detail: 'AppID 或 AppSecret 不正确', rebind: true });
    // 未断网时与原行为一致
    expect(connectionDisplay(info({}), false)).toMatchObject({ word: '在线' });
  });

  it('invalid credentials: shows the reason and offers to unbind and bind again', () => {
    const display = connectionDisplay(info({
      state: 'disconnected', action: 'rebind', reason: 'AppID 或 AppSecret 不正确',
    }));
    expect(display).toEqual({
      word: '离线',
      detail: 'AppID 或 AppSecret 不正确',
      tone: 'disconnected',
      label: '离线（AppID 或 AppSecret 不正确）',
      rebind: true,
    });
    // 未知动作不触发引导
    expect(connectionDisplay({ state: 'disconnected', since: 0, action: 'reset' } as unknown as BotConnectionInfo)?.rebind).toBe(false);
  });
});
