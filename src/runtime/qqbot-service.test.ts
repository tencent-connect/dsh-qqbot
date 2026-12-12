import { describe, expect, it, vi } from 'vitest';
import { createQQBotService, type QQBotDeliveryTarget } from './qqbot-service.ts';

function service(addressOf: (sessionId: string) => QQBotDeliveryTarget | undefined) {
  const sendMarkdown = vi.fn(async (_target: QQBotDeliveryTarget, _text: string) => ({ ok: true }));
  const delivery = createQQBotService({ appId: 'app-fixture', addressOf, sendMarkdown });
  return { delivery, sendMarkdown };
}

describe('qqbot delivery service', () => {
  it('exposes the contract version and the bot id', () => {
    const { delivery } = service(() => undefined);
    expect(delivery.contractVersion).toBe(1);
    expect(delivery.botId).toBe('app-fixture');
    expect(Object.isFrozen(delivery)).toBe(true);
  });

  it('describes a bound session and drops any reply-window fields', () => {
    const address = { scope: 'c2c', targetId: 'peer-1', msgId: 'msg-1' } as unknown as QQBotDeliveryTarget;
    const { delivery } = service(() => address);
    expect(delivery.describe('session-1')).toEqual({ scope: 'c2c', targetId: 'peer-1' });
    expect(delivery.describe('session-1')).not.toHaveProperty('msgId');
  });

  it('returns null for an unknown session, an empty id, or a failing lookup', () => {
    const { delivery } = service(() => undefined);
    expect(delivery.describe('session-unknown')).toBeNull();
    expect(delivery.describe('')).toBeNull();

    const broken = service(() => { throw new Error('prefs unreadable'); }).delivery;
    expect(broken.describe('session-1')).toBeNull();
  });

  it('sends through the injected transport without a reply window', async () => {
    const { delivery, sendMarkdown } = service(() => ({ scope: 'group', targetId: 'group-1' }));
    await delivery.send({ scope: 'group', targetId: 'group-1' }, 'hello');
    expect(sendMarkdown).toHaveBeenCalledTimes(1);
    expect(sendMarkdown).toHaveBeenCalledWith({ scope: 'group', targetId: 'group-1' }, 'hello');
  });

  it('rejects an invalid target or empty text before touching the transport', async () => {
    const { delivery, sendMarkdown } = service(() => undefined);
    await expect(delivery.send({ scope: 'cloud', targetId: 'x' } as unknown as QQBotDeliveryTarget, 'hi'))
      .rejects.toThrow(/scope/);
    await expect(delivery.send({ scope: 'c2c', targetId: '' }, 'hi')).rejects.toThrow(/targetId/);
    await expect(delivery.send({ scope: 'c2c', targetId: 'peer-1' }, '')).rejects.toThrow(/text/);
    expect(sendMarkdown).not.toHaveBeenCalled();
  });
});