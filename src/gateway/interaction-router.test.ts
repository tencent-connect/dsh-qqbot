import { describe, expect, it, vi } from 'vitest';
import type { InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import {
  classifyInteraction,
  dispatchInteraction,
  handleInteractionEvent,
  INTERACTION_TYPE,
  type InteractionDispatchTarget,
} from './interaction-router.ts';
import { encodeButtonData } from '../features/button-utils.ts';

function interaction(overrides: Partial<InteractionEvent> = {}): InteractionEvent {
  return {
    id: 'it-1',
    type: INTERACTION_TYPE.BUTTON,
    version: 1,
    scene: 'c2c',
    user_openid: 'u1',
    data: { resolved: {} },
    ...overrides,
  };
}

function buttonEvent(raw: string): InteractionEvent {
  return interaction({ data: { resolved: { button_data: raw } } });
}

function menuEvent(): InteractionEvent {
  return interaction({ type: INTERACTION_TYPE.MENU, data: { type: 12, resolved: { feature_id: 'auto_wake' } } });
}

function target(overrides: Partial<InteractionDispatchTarget> = {}): {
  question: ReturnType<typeof vi.fn<() => boolean>>;
  approval: ReturnType<typeof vi.fn<() => boolean>>;
} & InteractionDispatchTarget {
  const question = vi.fn<() => boolean>(() => true);
  const approval = vi.fn<() => boolean>(() => true);
  const base: InteractionDispatchTarget = {
    questionChannel: { handleInteraction: question },
    approvalChannel: { handleInteraction: approval },
  };
  return Object.assign(base, overrides, { question, approval });
}

describe('classifyInteraction', () => {
  it('classifies button and menu callbacks as needing a response', () => {
    expect(classifyInteraction(buttonEvent(encodeButtonData({ t: 'question', q: 'q1', i: 0 })))).toBe('button');
    expect(classifyInteraction(menuEvent())).toBe('menu');
  });

  it('detects menu callbacks that only carry data.type', () => {
    const event = interaction({ type: undefined as unknown as number, data: { type: 12, resolved: { feature_id: 'auto_wake' } } });
    expect(classifyInteraction(event)).toBe('menu');
  });

  it('returns null for interaction types the platform says need no response', () => {
    for (const type of [13, 14, 15, 16, 18, 19, 2001, 9999]) {
      expect(classifyInteraction(interaction({ type }))).toBeNull();
    }
  });

  it('treats events without a type as button clicks to keep legacy behavior', () => {
    const event = buttonEvent(encodeButtonData({ t: 'approval', d: 'deny', n: 'n1' }));
    delete (event as Partial<InteractionEvent>).type;
    expect(classifyInteraction(event)).toBe('button');
  });
});

describe('dispatchInteraction', () => {
  it('routes question buttons to the question channel', () => {
    const t = target();
    const event = buttonEvent(encodeButtonData({ t: 'question', q: 'q1', i: 0 }));
    expect(dispatchInteraction(event, t)).toEqual({ handled: true });
    expect(t.question).toHaveBeenCalledWith(event);
    expect(t.approval).not.toHaveBeenCalled();
  });

  it('routes approval buttons to the approval channel', () => {
    const t = target();
    const event = buttonEvent(encodeButtonData({ t: 'approval', d: 'allow', n: 'n1' }));
    expect(dispatchInteraction(event, t)).toEqual({ handled: true });
    expect(t.approval).toHaveBeenCalledWith(event);
    expect(t.question).not.toHaveBeenCalled();
  });

  it('reports stale buttons rejected by the channel as not handled', () => {
    const rejecting = vi.fn<() => boolean>(() => false);
    const t = target({ questionChannel: { handleInteraction: rejecting } });
    const event = buttonEvent(encodeButtonData({ t: 'question', q: 'old', i: 0 }));
    expect(dispatchInteraction(event, t)).toEqual({ handled: false });
    expect(rejecting).toHaveBeenCalledWith(event);
    expect(t.approval).not.toHaveBeenCalled();
  });

  it('does not dispatch unknown button data', () => {
    const t = target();
    expect(dispatchInteraction(buttonEvent(JSON.stringify({ t: 'other' })), t)).toEqual({ handled: false });
    expect(t.question).not.toHaveBeenCalled();
    expect(t.approval).not.toHaveBeenCalled();
  });

  it('does not dispatch when button data is missing or malformed', () => {
    const t = target();
    for (const event of [
      interaction({ data: { resolved: {} } }),
      // 载荷不完整：连 resolved 都没有
      interaction({ data: {} } as Partial<InteractionEvent>),
      buttonEvent('not-json'),
      buttonEvent(JSON.stringify({ t: 42 })),
    ]) {
      expect(dispatchInteraction(event, t)).toEqual({ handled: false });
    }
    expect(t.question).not.toHaveBeenCalled();
    expect(t.approval).not.toHaveBeenCalled();
  });

  it('does not dispatch when no channel is injected', () => {
    const event = buttonEvent(encodeButtonData({ t: 'approval', d: 'deny', n: 'n1' }));
    expect(dispatchInteraction(event, {})).toEqual({ handled: false });
  });

  it('does not dispatch menu callbacks as buttons (#151)', () => {
    const t = target();
    expect(dispatchInteraction(menuEvent(), t)).toEqual({ handled: false });
    expect(t.question).not.toHaveBeenCalled();
    expect(t.approval).not.toHaveBeenCalled();
  });

  it('reports the error instead of throwing when a channel handler throws', () => {
    const throwing = target({ questionChannel: { handleInteraction: vi.fn<() => boolean>(() => { throw new Error('boom'); }) } });
    const result = dispatchInteraction(buttonEvent(encodeButtonData({ t: 'question', q: 'q1', i: 0 })), throwing);
    expect(result.handled).toBe(false);
    expect((result.error as Error).message).toBe('boom');
  });
});

describe('handleInteractionEvent (ack first, then dispatch)', () => {
  function logger() {
    return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  }

  it('acknowledges before dispatching a button click', async () => {
    const order: string[] = [];
    const ack = vi.fn(async () => { order.push('ack'); });
    const handle = vi.fn<() => boolean>(() => { order.push('dispatch'); return true; });
    const event = buttonEvent(encodeButtonData({ t: 'question', q: 'q1', i: 0 }));
    await handleInteractionEvent(event, { ack, logger: logger(), target: { questionChannel: { handleInteraction: handle } } });
    expect(order).toEqual(['ack', 'dispatch']);
    expect(ack).toHaveBeenCalledWith('it-1', 0);
  });

  it('does not acknowledge or dispatch interaction types that need no response', async () => {
    const ack = vi.fn(async () => {});
    const t = target();
    await handleInteractionEvent(interaction({ type: 13 }), { ack, logger: logger(), target: t });
    expect(ack).not.toHaveBeenCalled();
    expect(t.question).not.toHaveBeenCalled();
    expect(t.approval).not.toHaveBeenCalled();
  });

  it('still dispatches when the ack request fails', async () => {
    const ack = vi.fn(async () => { throw new Error('network'); });
    const log = logger();
    const t = target();
    const event = buttonEvent(encodeButtonData({ t: 'approval', d: 'allow', n: 'n1' }));
    await handleInteractionEvent(event, { ack, logger: log, target: t });
    expect(t.approval).toHaveBeenCalledWith(event);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('acknowledges menu callbacks and only logs them (#151)', async () => {
    const ack = vi.fn(async () => {});
    const log = logger();
    const t = target();
    await handleInteractionEvent(menuEvent(), { ack, logger: log, target: t });
    expect(ack).toHaveBeenCalledWith('it-1', 0);
    expect(t.question).not.toHaveBeenCalled();
    expect(t.approval).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('feature=auto_wake'));
  });

  it('logs the stack when a channel handler throws, after the ack', async () => {
    const order: string[] = [];
    const ack = vi.fn(async () => { order.push('ack'); });
    const log = logger();
    const t = target({
      questionChannel: {
        handleInteraction: vi.fn<() => boolean>(() => { order.push('dispatch'); throw new Error('boom'); }),
      },
    });
    const event = buttonEvent(encodeButtonData({ t: 'question', q: 'q1', i: 0 }));
    await handleInteractionEvent(event, { ack, logger: log, target: t });
    expect(order).toEqual(['ack', 'dispatch']);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });
});
