/**
 * 手动凭据提交（RPC 通道）测试 —— submitManualCredentials 经 rpc.ts 调用
 * bind.manual：结果解包、服务端失败与网络失败的错误回传。
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchPrivateChatMode, submitManualCredentials } from './bind-page.ts';
import { BIND_METHODS, BIND_RPC_ENDPOINT, CONFIG_METHODS, CONFIG_RPC_ENDPOINT } from '../shared/rpc-protocol.ts';
import { RpcError, type RpcResultLike } from './rpc.ts';

const rpcState = vi.hoisted(() => ({ result: { ok: true, value: {} as unknown } as RpcResultLike }));

/** React 19 起 `ReactElement.props` 为 unknown；这里只读断言用到的几个字段 */
interface ElementPropsForAssert {
  children?: unknown;
  href?: string;
  target?: string;
  rel?: string;
}
const propsOf = (element: ReactElement): ElementPropsForAssert => element.props as ElementPropsForAssert;

vi.mock('./rpc.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./rpc.ts')>();
  return {
    ...actual,
    // 与真实 rpcCall 同语义：ok → 解包 value；!ok → 抛 RpcError
    rpcCall: vi.fn(async () => {
      const result = rpcState.result;
      if (result.ok) return result.value;
      throw new RpcError(result.error?.code ?? 'qqbot/internal', result.error?.message ?? '请求失败');
    }),
  };
});
// bind-page 经 store/styles 间接依赖 react；stub 掉宿主组件即可纯逻辑测试
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: () => null, Input: () => null, Modal: () => null,
  Switch: () => null, SegmentedControl: () => null, DisclosureRow: () => null,
}));

afterEach(() => { rpcState.result = { ok: true, value: {} }; });

describe('manual credential submission (rpc)', () => {
  it('submits only the entered credentials and returns the saved-state feedback', async () => {
    rpcState.result = { ok: true, value: { ok: true, message: '凭据已保存，插件将自动重载' } };

    await expect(submitManualCredentials('test-app', 'test-secret'))
      .resolves.toEqual({ ok: true, message: '凭据已保存，插件将自动重载' });
    const { rpcCall } = await import('./rpc.ts');
    expect(rpcCall).toHaveBeenCalledWith(BIND_RPC_ENDPOINT, BIND_METHODS.manual, { appId: 'test-app', appSecret: 'test-secret' });
  });

  it('returns the server failure without claiming that credentials were saved', async () => {
    rpcState.result = { ok: false, error: { code: 'bind/persist-failed', message: '配置文件无法写入' } };

    await expect(submitManualCredentials('test-app', 'test-secret'))
      .resolves.toEqual({ ok: false, error: '配置文件无法写入' });
  });

  it('returns a network failure so the form can remain available for retry', async () => {
    const { rpcCall } = await import('./rpc.ts');
    vi.mocked(rpcCall).mockRejectedValueOnce(new RpcError('transport/network', '网络不可用'));

    await expect(submitManualCredentials('test-app', 'test-secret'))
      .resolves.toEqual({ ok: false, error: '网络不可用' });
  });
});

describe('private chat mode lookup (rpc)', () => {
  it('reads the private chat mode from the config echo', async () => {
    rpcState.result = { ok: true, value: { config: { access: { c2cMode: 'allowlist', c2cAllow: ['owner'] } } } };

    await expect(fetchPrivateChatMode()).resolves.toBe('allowlist');
    const { rpcCall } = await import('./rpc.ts');
    expect(rpcCall).toHaveBeenCalledWith(CONFIG_RPC_ENDPOINT, CONFIG_METHODS.configGet, {});
  });

  it('treats a failed or malformed read as unknown so the form still prompts', async () => {
    rpcState.result = { ok: false, error: { code: 'config/unreadable', message: '无法读取访问设置' } };
    await expect(fetchPrivateChatMode()).resolves.toBe('unknown');

    rpcState.result = { ok: true, value: { config: { access: { c2cMode: 'everyone' } } } };
    await expect(fetchPrivateChatMode()).resolves.toBe('unknown');

    rpcState.result = { ok: true, value: {} };
    await expect(fetchPrivateChatMode()).resolves.toBe('unknown');
  });
});

describe('account card meta row', () => {
  it('puts the FAQ entry next to the version and targets the official FAQ in a new tab', async () => {
    const { PLUGIN_VERSION } = await import('./plugin-version.ts');
    const { FAQ_URL, ISSUES_URL, accountMetaRow } = await import('./bind-page.ts');
    const row = accountMetaRow() as ReactElement;
    const [version, faq, issues] = propsOf(row).children as [ReactElement | null, ReactElement, ReactElement];

    expect(row.type).toBe('p');
    // 版本未注入时不渲染版本节点，但入口始终在
    if (PLUGIN_VERSION === 'unknown') {
      expect(version).toBeNull();
    } else {
      expect(version?.type).toBe('span');
      expect(version === null ? undefined : propsOf(version).children).toBe(`v${PLUGIN_VERSION}`);
    }
    expect(faq.type).toBe('a');
    const faqProps = propsOf(faq);
    expect(faqProps.href).toBe(FAQ_URL);
    expect(faqProps.target).toBe('_blank');
    expect(faqProps.rel).toBe('noreferrer noopener');
    expect(faqProps.children).toBe('常见问题');

    // 意见反馈入口：紧跟常见问题，在新窗口打开项目 issue
    expect(issues.type).toBe('a');
    const issuesProps = propsOf(issues);
    expect(issuesProps.href).toBe(ISSUES_URL);
    expect(issuesProps.target).toBe('_blank');
    expect(issuesProps.rel).toBe('noreferrer noopener');
    expect(issuesProps.children).toBe('意见反馈');
  });
});
