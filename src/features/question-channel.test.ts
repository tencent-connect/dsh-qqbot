import { describe, it, expect, vi } from 'vitest';
import type { InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import {
  QuestionChannel,
  type QuestionChannelHost,
  type UserQuestion,
  type UserQuestionRequest,
  type UserQuestionResult,
  type QuestionSessionRecordLike,
} from './question-channel.ts';
import { buildKeyboard, formatQuestion, QUESTION_BUTTON_GROUP_ID } from './question-renderer.ts';
import { parseAnswer } from './answer-parser.ts';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

interface SentMessage {
  text: string;
  opts?: { keyboard?: unknown };
}

function createSender(sent: SentMessage[], opts?: { failKeyboard?: boolean }) {
  return {
    sendMarkdown: vi.fn(async (_target: ReplyTarget, content: string, o?: { keyboard?: unknown }) => {
      if (o?.keyboard && opts?.failKeyboard) throw new Error('keyboard not permitted');
      sent.push({ text: content, opts: o });
    }),
  };
}

const sessionKey = (scope: ChatScope, peerId: string): string => `qqbot:app:${scope}:${peerId}`;

function makeRecord(sessionKeyStr: string, scope: ChatScope = 'c2c'): QuestionSessionRecordLike {
  return { sessionKey: sessionKeyStr, scope, replyTarget: { scope, targetId: 'x', msgId: 'm' } };
}

function createManager(opts?: {
  findBySessionId?: (id: string) => QuestionSessionRecordLike | undefined;
  getSessionRecord?: (scope: ChatScope, peerId: string) => QuestionSessionRecordLike | undefined;
}) {
  return {
    findBySessionId: opts?.findBySessionId ?? (() => undefined),
    // 默认按 scope+peerId 派生 sessionKey 反查，与 startAsk 的 key 生成保持一致
    getSessionRecord: opts?.getSessionRecord ?? ((scope: ChatScope, peerId: string) => makeRecord(sessionKey(scope, peerId), scope)),
  };
}

function startAsk(
  ch: QuestionChannel,
  scope: ChatScope,
  peerId: string,
  questions: UserQuestion[],
  signal?: AbortSignal,
): Promise<UserQuestionResult> {
  const key = sessionKey(scope, peerId);
  const request: UserQuestionRequest = { questions, ...(signal ? { signal } : {}) };
  const record = makeRecord(key, scope);
  return ch.askViaQQ(record, record.replyTarget, request);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const q2 = (id = 'q'): UserQuestion => ({ id, question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] });

describe('formatQuestion', () => {
  it('renders numbered options with description and text hint', () => {
    const q: UserQuestion = {
      id: 'q',
      question: '选哪个？',
      options: [{ label: 'A', description: '描述A' }, { label: 'B' }],
    };
    const text = formatQuestion(q, false, false);
    expect(text).toContain('1. A · 描述A');
    expect(text).toContain('2. B');
    expect(text).toContain('> 💡 回复编号选择');
    expect(text).toContain('直接输入你的想法');
  });

  it('uses button hint with emoji when withButtons', () => {
    expect(formatQuestion(q2(), false, true)).toContain('> 👇 点击下方按钮选择');
  });

  it('prefixes multi-select marker and multi-pick hint', () => {
    const q: UserQuestion = { id: 'q', question: '选哪些？', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true };
    const text = formatQuestion(q, false, false);
    expect(text).toContain('选哪些？（可多选）');
    expect(text).toContain('> 💡 回复多个编号即可多选（如 1,3）');
  });

  it('adds @mention note for groups', () => {
    expect(formatQuestion(q2(), true, false)).toContain('需 @机器人');
  });
});

describe('buildKeyboard', () => {
  it('lays out two options in a single row of two buttons', () => {
    const kb = buildKeyboard(q2());
    expect(kb?.content.rows).toHaveLength(1);
    expect(kb?.content.rows[0]?.buttons).toHaveLength(2);
    const btn = kb?.content.rows[0]?.buttons[0];
    expect(btn?.action.type).toBe(1);
    expect(btn?.action.permission.type).toBe(2);
    // 单选互斥：同一题选项共享 group_id，点一个后其余变灰（action.type=1 才生效）
    expect(btn?.group_id).toBe('question');
    expect(kb?.content.rows[0]?.buttons[1]?.group_id).toBe('question');
    // 保留 click_limit=1（每人限点一次，与 openclaw 对齐）
    expect(btn?.action.click_limit).toBe(1);
    expect(btn?.render_data.label).toBe('A');
    expect(btn?.render_data.visited_label).toBe('✓ 已选');
    // button_data 同时编码 question.id 与选项下标，供 handleInteraction 校验归属题
    expect(btn?.id).toBe('q-q-opt-0');
    expect(JSON.parse(btn!.action.data)).toEqual({ t: 'question', q: 'q', i: 0 });
  });

  it('wraps options across multiple rows', () => {
    const opts = [{ label: 'A' }, { label: 'B' }, { label: 'C' }, { label: 'D' }, { label: 'E' }];
    const kb = buildKeyboard({ id: 'q', question: 't', options: opts });
    expect(kb?.content.rows).toHaveLength(3); // 2+2+1
    expect(kb?.content.rows[0]?.buttons).toHaveLength(2);
    expect(kb?.content.rows[2]?.buttons).toHaveLength(1);
    expect(JSON.parse(kb!.content.rows[2]!.buttons[0]!.action.data)).toEqual({ t: 'question', q: 'q', i: 4 });
  });

  it('returns undefined for multi-select or no-options', () => {
    expect(buildKeyboard({ ...q2(), multiSelect: true })).toBeUndefined();
    expect(buildKeyboard({ id: 'q', question: 't' })).toBeUndefined();
  });

  it('keeps group_id a fixed short value for realistic question ids (#56)', () => {
    // 真实题号可能很长（如 continue_or_cancel），拼进 group_id 会被平台拒收：分组值不能由题号派生
    const kb = buildKeyboard({ id: 'continue_or_cancel', question: 't', options: [{ label: 'A' }, { label: 'B' }] });
    const buttons = kb?.content.rows.flatMap((r) => r.buttons) ?? [];
    expect(buttons).toHaveLength(2);
    for (const btn of buttons) {
      expect(btn.group_id).toBe(QUESTION_BUTTON_GROUP_ID);
    }
  });
});

describe('parseAnswer', () => {
  it('maps numbers to option labels', () => {
    expect(parseAnswer(q2(), '2')).toEqual({ id: 'q', selected: ['B'] });
  });

  it('supports multi-select numbers', () => {
    const q: UserQuestion = { id: 'q', question: 't', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }], multiSelect: true };
    expect(parseAnswer(q, '1,3')).toEqual({ id: 'q', selected: ['A', 'C'] });
  });

  it('falls back to custom for free text and out-of-range', () => {
    expect(parseAnswer(q2(), '9')).toEqual({ id: 'q', selected: [], custom: '9' });
    expect(parseAnswer(q2(), '自定义')).toEqual({ id: 'q', selected: [], custom: '自定义' });
  });

  it('no options → custom', () => {
    expect(parseAnswer({ id: 'q', question: 't' }, '小明')).toEqual({ id: 'q', selected: [], custom: '小明' });
  });
});

describe('QuestionChannel.tryAnswer', () => {
  it('resolves single-question and consumes the message', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.tryAnswer('c2c', 'U1', '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('advances multi-question one by one', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const q1: UserQuestion = { id: 'a', question: '问题1', options: [{ label: 'A1' }, { label: 'B1' }] };
    const q2b: UserQuestion = { id: 'b', question: '问题2', options: [{ label: 'A2' }, { label: 'B2' }] };
    const p = startAsk(ch, 'c2c', 'U1', [q1, q2b]);
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('问题1');

    expect(ch.tryAnswer('c2c', 'U1', '1')).toBe(true);
    await sleep(20);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain('问题2');

    expect(ch.tryAnswer('c2c', 'U1', '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'a', selected: ['A1'] }, { id: 'b', selected: ['B2'] }] });
  });

  it('ignores empty text and returns false when no pending question', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    expect(ch.tryAnswer('c2c', 'nobody', '1')).toBe(false);

    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.tryAnswer('c2c', 'U1', '')).toBe(false);
    ch.tryAnswer('c2c', 'U1', '1');
    await p;
  });
});

describe('QuestionChannel.askViaQQ', () => {
  it('attaches keyboard for single-select', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: true, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(sent[0]?.opts?.keyboard).toBeDefined();
    expect(sent[0]?.text).toContain('点击下方按钮选择');
    ch.tryAnswer('c2c', 'U1', '1');
    await p;
  });

  it('falls back to plain text when keyboard send fails', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent, { failKeyboard: true }), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.opts).toBeUndefined();
    expect(sent[0]?.text).toContain('回复编号选择');
    ch.tryAnswer('c2c', 'U1', '1');
    await p;
  });

  it('rejects when the question cannot be delivered at all', async () => {
    const ch = new QuestionChannel(
      createManager(),
      { sendMarkdown: vi.fn(async () => { throw new Error('network down'); }) },
      { requireMention: false, askTimeoutMs: 60_000 },
      createLogger(),
    );
    const record = makeRecord('sx');
    await expect(ch.askViaQQ(record, record.replyTarget, { questions: [q2()] }))
      .rejects.toThrow('failed to deliver question to QQ');
  });

  it('rejects on abort signal', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const ac = new AbortController();
    const p = startAsk(ch, 'c2c', 'U1', [q2()], ac.signal);
    await sleep(20);
    ac.abort();
    await expect(p).rejects.toThrow('aborted');
  });

  it('host timed wait expiry: notifies QQ and rejects (the model continues without an answer)', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const ac = new AbortController();
    const p = startAsk(ch, 'c2c', 'U1', [q2()], ac.signal);
    await sleep(20);
    // 对齐宿主 askTimed：窗口结束后以 ASK_TIMED_OUT 为 reason 中止请求的 signal
    ac.abort(Object.assign(new Error('ask_user_question timed out before the user answered'), { code: 'ASK_TIMED_OUT' }));
    await expect(p).rejects.toThrow('aborted');

    const notices = sent.filter((s) => s.text.includes('等待已超时'));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.text).toContain('任务将继续进行');
    // 问题已不可作答：迟到的回答不再推进
    expect(ch.tryAnswer('c2c', 'U1', '1')).toBe(false);
  });

  it('a plain abort (turn cancelled) sends no notice', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const ac = new AbortController();
    const p = startAsk(ch, 'c2c', 'U1', [q2()], ac.signal);
    p.catch(() => {});
    await sleep(20);
    ac.abort();
    await sleep(20);
    expect(sent.some((s) => s.text.includes('超时'))).toBe(false);
  });

  it('supersedes a previous pending question for the same session', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p1 = startAsk(ch, 'c2c', 'U1', [q2()]);
    p1.catch(() => {});
    await sleep(20);
    const p2 = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    await expect(p1).rejects.toThrow('superseded');
    ch.tryAnswer('c2c', 'U1', '1');
    await p2;
  });

  it('times out and rejects when the user never answers', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 20 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    p.catch(() => {}); // 抑制超时 reject 早于断言挂 handler 的 unhandled rejection
    await sleep(80);
    await expect(p).rejects.toThrow('timed out');
    expect(sent.some((s) => s.text.includes('超时'))).toBe(true);
  });
});

describe('QuestionChannel.handleInteraction', () => {
  function makeEvent(data: string | undefined, peer: { user?: string; group?: string }): InteractionEvent {
    return {
      id: 'i1',
      type: 1,
      version: 1,
      ...(peer.group ? { group_openid: peer.group } : {}),
      ...(peer.user ? { user_openid: peer.user } : {}),
      data: { type: 1, resolved: { ...(data !== undefined ? { button_data: data } : {}) } },
    } as InteractionEvent;
  }

  it('answers a c2c question by button click', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 1 }), { user: 'U1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('routes group clicks by group_openid', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'group', 'G1', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 0 }), { user: 'someone', group: 'G1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
  });

  it('resolves with the full original label for truncated buttons', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const long = '这是一个非常非常长的选项标签超过十八个字符的限制了吧';
    const p = startAsk(ch, 'c2c', 'U7', [{ id: 'q', question: 't', options: [{ label: long }] }]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 0 }), { user: 'U7' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: [long] }] });
  });

  it('rejects malformed or stale clicks without consuming the question', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U2', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent('not-json', { user: 'U2' }))).toBe(false);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 9 }), { user: 'U2' }))).toBe(false);
    // 旧题按钮：q 不等于当前题 id，忽略
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'other', i: 0 }), { user: 'U2' }))).toBe(false);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 0 }), { user: 'nobody' }))).toBe(false);
    expect(ch.handleInteraction(makeEvent(undefined, { user: 'U2' }))).toBe(false);
    ch.tryAnswer('c2c', 'U2', '1');
    await p;
  });

  it('ignores a stale click from a previous question after advancing', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const q1: UserQuestion = { id: 'a', question: '问题1', options: [{ label: 'A1' }, { label: 'B1' }] };
    const q2b: UserQuestion = { id: 'b', question: '问题2', options: [{ label: 'A2' }, { label: 'B2' }] };
    const p = startAsk(ch, 'c2c', 'U1', [q1, q2b]);
    await sleep(20);
    // 答第一题（按钮点击），推进到第二题
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'a', i: 0 }), { user: 'U1' }))).toBe(true);
    await sleep(20);
    expect(sent).toHaveLength(2); // 第二题已发出
    // 旧题（q=a）按钮在新题发出后被点击 → 忽略，不消费当前题
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'a', i: 1 }), { user: 'U1' }))).toBe(false);
    // 当前题（q=b）仍可正常作答
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'b', i: 1 }), { user: 'U1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'a', selected: ['A1'] }, { id: 'b', selected: ['B2'] }] });
  });
});

describe('QuestionChannel.cancelPending', () => {
  it('rejects pending question when the session is evicted', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    ch.cancelPending(sessionKey('c2c', 'U1'));
    await expect(p).rejects.toThrow('cancelled');
  });
});

describe('QuestionChannel.install routing (user-questions/request waterfall)', () => {
  function createWaterfallHost() {
    let handler: ((req: unknown, next: () => Promise<UserQuestionResult>) => unknown) | undefined;
    const host: QuestionChannelHost = {
      on: (_event, h) => {
        handler = h;
        return () => { handler = undefined; };
      },
    };
    const call = (request: UserQuestionRequest, next: () => Promise<UserQuestionResult>): Promise<UserQuestionResult> => {
      if (handler === undefined) throw new Error('waterfall listener not installed');
      return handler(request, next) as Promise<UserQuestionResult>;
    };
    return { host, call };
  }

  it('routes QQ sessions to QQ channel and delegates others', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord(sessionKey('c2c', 'u9'));
    const manager = createManager({ findBySessionId: (id) => (id === 'sess-qq' ? record : undefined) });
    const ch = new QuestionChannel(manager, createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const { host, call } = createWaterfallHost();
    ch.install(host);

    const next = vi.fn(async () => ({ answers: [] }));
    await call({ questions: [q2('x')], agent: { id: 'sess-web' } }, next);
    expect(next).toHaveBeenCalledTimes(1);

    const p = call({ questions: [q2()], agent: { id: 'sess-qq' } }, () => new Promise<UserQuestionResult>(() => {}));
    await sleep(10);
    expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
    expect(next).toHaveBeenCalledTimes(1); // QQ 路径未触碰宿主 answerer
  });

  it('sends the first question to the resolved turn target, follow-ups reply to the answer', async () => {
    const record = makeRecord(sessionKey('c2c', 'u9'));
    const manager = createManager({ findBySessionId: (id) => (id === 'sess-qq' ? record : undefined) });
    const sender = createSender([]);
    const pushed: ReplyTarget = { scope: 'c2c', targetId: 'x', forceProactive: true };
    const ch = new QuestionChannel(
      manager, sender, { requireMention: false, askTimeoutMs: 60_000 }, createLogger(),
      { targetFor: () => pushed },
    );
    const { host, call } = createWaterfallHost();
    ch.install(host);

    const p = call({ questions: [q2('a'), q2('b')], agent: { id: 'sess-qq' } }, () => new Promise<UserQuestionResult>(() => {}));
    await sleep(10);
    expect(sender.sendMarkdown.mock.calls[0]![0]).toEqual(pushed);

    expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(true);
    await sleep(10);
    expect(sender.sendMarkdown.mock.calls[1]![0]).toEqual(record.replyTarget);

    expect(ch.tryAnswer('c2c', 'u9', '2')).toBe(true);
    await p;
  });

  it('delegates to the host when the turn is not delivered to QQ', async () => {
    const record = makeRecord(sessionKey('group', 'g1'), 'group');
    const manager = createManager({ findBySessionId: () => record });
    const sender = createSender([]);
    const ch = new QuestionChannel(
      manager, sender, { requireMention: false, askTimeoutMs: 60_000 }, createLogger(),
      { targetFor: () => undefined },
    );
    const { host, call } = createWaterfallHost();
    ch.install(host);

    const next = vi.fn(async () => ({ answers: [] }));
    await call({ questions: [q2()], agent: { id: 'sess-qq' } }, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(sender.sendMarkdown).not.toHaveBeenCalled();
  });

  it('host answerer wins the race: QQ pending is withdrawn', async () => {
    const record = makeRecord(sessionKey('c2c', 'u9'));
    const manager = createManager({ findBySessionId: (id) => (id === 'sess-qq' ? record : undefined) });
    const ch = new QuestionChannel(manager, createSender([]), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const { host, call } = createWaterfallHost();
    ch.install(host);

    let settleNative: (value: UserQuestionResult) => void = () => {};
    const native = new Promise<UserQuestionResult>((resolve) => { settleNative = resolve; });
    const p = call({ questions: [q2()], agent: { id: 'sess-qq' } }, () => native);
    await sleep(10);
    expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(true); // pending 已建立（发送成功）

    settleNative({ answers: [] });
    expect(await p).toEqual({ answers: [] });
    // QQ pending 被撤：迟到的作答不再推进
    expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(false);
  });

  it('QQ wins the race: the question lifetime ends, the turn signal survives', async () => {
    const record = makeRecord(sessionKey('c2c', 'u9'));
    const manager = createManager({ findBySessionId: (id) => (id === 'sess-qq' ? record : undefined) });
    const ch = new QuestionChannel(manager, createSender([]), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const { host, call } = createWaterfallHost();
    ch.install(host);

    const turn = new AbortController();
    const request: UserQuestionRequest = { questions: [q2()], agent: { id: 'sess-qq' }, signal: turn.signal };
    const p = call(request, () => new Promise<UserQuestionResult>(() => {}));
    await sleep(10);
    expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
    // 问题私有生命周期结束（宿主 answerer 据此撤卡片），turn 不被误伤
    expect(request.signal.aborted).toBe(true);
    expect(turn.signal.aborted).toBe(false);
  });

  it('NO_PROVIDER from the host is expected: the QQ answer wins', async () => {
    const record = makeRecord(sessionKey('c2c', 'u9'));
    const manager = createManager({ findBySessionId: (id) => (id === 'sess-qq' ? record : undefined) });
    const logger = createLogger();
    const ch = new QuestionChannel(manager, createSender([]), { requireMention: false, askTimeoutMs: 60_000 }, logger);
    const { host, call } = createWaterfallHost();
    ch.install(host);

    const noProvider = Object.assign(new Error('no user-questions answerer accepted the request'), { code: 'NO_PROVIDER' });
    const p = call({ questions: [q2()], agent: { id: 'sess-qq' } }, () => Promise.reject(noProvider));
    await sleep(10);
    expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
    // 预期态不告警
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('host errors are logged while the question stays answerable on QQ', async () => {
    const record = makeRecord(sessionKey('c2c', 'u9'));
    const manager = createManager({ findBySessionId: (id) => (id === 'sess-qq' ? record : undefined) });
    const logger = createLogger();
    const ch = new QuestionChannel(manager, createSender([]), { requireMention: false, askTimeoutMs: 60_000 }, logger);
    const { host, call } = createWaterfallHost();
    ch.install(host);

    const boom = Object.assign(new Error('web answerer exploded'), { code: 'PROVIDER_ERROR' });
    const p = call({ questions: [q2()], agent: { id: 'sess-qq' } }, () => Promise.reject(boom));
    await sleep(10);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
  });

  it('both surfaces fail: the earlier host error is surfaced, no double hang', async () => {
    const record = makeRecord(sessionKey('c2c', 'u9'));
    const manager = createManager({ findBySessionId: (id) => (id === 'sess-qq' ? record : undefined) });
    // QQ 投递失败（sendMarkdown 恒抛）+ 宿主无 answerer → 透传 NO_PROVIDER
    const sender = createSender([]);
    sender.sendMarkdown.mockImplementation(async () => { throw new Error('qq send failed'); });
    const ch = new QuestionChannel(manager, sender, { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const { host, call } = createWaterfallHost();
    ch.install(host);

    const noProvider = Object.assign(new Error('no user-questions answerer accepted the request'), { code: 'NO_PROVIDER' });
    const p = call({ questions: [q2()], agent: { id: 'sess-qq' } }, () => Promise.reject(noProvider));
    await expect(p).rejects.toMatchObject({ code: 'NO_PROVIDER' });
  });

  it('an already-aborted turn rejects before any QQ delivery', async () => {
    const record = makeRecord(sessionKey('c2c', 'u9'));
    const manager = createManager({ findBySessionId: (id) => (id === 'sess-qq' ? record : undefined) });
    const sender = createSender([]);
    const ch = new QuestionChannel(manager, sender, { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const { host, call } = createWaterfallHost();
    ch.install(host);

    const turn = new AbortController();
    turn.abort();
    await expect(call(
      { questions: [q2()], agent: { id: 'sess-qq' }, signal: turn.signal },
      () => new Promise<UserQuestionResult>(() => {}),
    )).rejects.toMatchObject({ code: 'ASK_ABORTED' });
    expect(sender.sendMarkdown).not.toHaveBeenCalled();
  });

  it('uninstall removes the listener and rejects pending questions', async () => {
    const record = makeRecord(sessionKey('c2c', 'u9'));
    const manager = createManager({ findBySessionId: (id) => (id === 'sess-qq' ? record : undefined) });
    const ch = new QuestionChannel(manager, createSender([]), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const { host, call } = createWaterfallHost();
    ch.install(host);

    const p = call({ questions: [q2()], agent: { id: 'sess-qq' } }, () => new Promise<UserQuestionResult>(() => {}));
    await sleep(10);
    ch.uninstall();
    await expect(p).rejects.toMatchObject({ code: 'ASK_ABORTED' });
    expect(() => call({ questions: [q2()], agent: { id: 'sess-qq' } }, () => new Promise<UserQuestionResult>(() => {})))
      .toThrow('waterfall listener not installed');
  });
});

describe('QuestionChannel.install 多实例（多 bot，各实例各注册一个 waterfall listener）', () => {
  /** 每 bot 一个 manager：只认自己 appId 下的会话，sessionKey 带 appId */
  function botRig(appId: string, peer: string, sessionId: string) {
    const sent: SentMessage[] = [];
    const record: QuestionSessionRecordLike = {
      sessionKey: `qqbot:${appId}:c2c:${peer}`,
      scope: 'c2c',
      replyTarget: { scope: 'c2c', targetId: peer, msgId: 'm' },
    };
    (record as { sessionId?: string }).sessionId = sessionId;
    const manager = createManager({
      findBySessionId: (id) => (id === sessionId ? record : undefined),
      getSessionRecord: (scope, p) => makeRecord(`qqbot:${appId}:${scope}:${p}`, scope),
    });
    const ch = new QuestionChannel(manager, createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    return { ch, sent, peer };
  }

  /** 模拟宿主 waterfall：多个 listener 按 prepend 链依次调用，命中 return，否则 next() */
  function createMultiHost() {
    const handlers: Array<(req: unknown, next: () => Promise<UserQuestionResult>) => unknown> = [];
    const host: QuestionChannelHost = {
      on: (_event, h, options) => {
        if (options?.prepend) handlers.unshift(h);
        else handlers.push(h);
        return () => {
          const i = handlers.indexOf(h);
          if (i >= 0) handlers.splice(i, 1);
        };
      },
    };
    const call = (request: UserQuestionRequest, next: () => Promise<UserQuestionResult>): Promise<UserQuestionResult> => {
      const invoke = (i: number): Promise<UserQuestionResult> => {
        if (i >= handlers.length) return next();
        return handlers[i]!(request, () => invoke(i + 1)) as Promise<UserQuestionResult>;
      };
      return invoke(0);
    };
    return { host, call };
  }

  it('两个 bot 的会话各自路由到自己的 QQ 通道，互不双发', async () => {
    const a = botRig('app-a', 'ua', 'sess-a');
    const b = botRig('app-b', 'ub', 'sess-b');
    const { host, call } = createMultiHost();
    a.ch.install(host);
    b.ch.install(host);
    const next = vi.fn(async () => ({ answers: [] }));

    const pa = call({ questions: [q2()], agent: { id: 'sess-a' } }, () => new Promise<UserQuestionResult>(() => {}));
    await sleep(10);
    expect(a.sent).toHaveLength(1);
    expect(b.sent).toHaveLength(0);
    expect(a.ch.tryAnswer('c2c', a.peer, '1')).toBe(true);
    expect(await pa).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });

    const pb = call({ questions: [q2()], agent: { id: 'sess-b' } }, () => new Promise<UserQuestionResult>(() => {}));
    await sleep(10);
    expect(b.sent).toHaveLength(1);
    expect(a.sent).toHaveLength(1);
    expect(b.ch.tryAnswer('c2c', b.peer, '2')).toBe(true);
    expect(await pb).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });

    expect(next).toHaveBeenCalledTimes(0); // 两个 bot 的提问都没落回宿主默认界面
  });

  it('非 QQ 会话仍委托宿主 answerer（next 链走到末端）', async () => {
    const a = botRig('app-a', 'ua', 'sess-a');
    const b = botRig('app-b', 'ub', 'sess-b');
    const { host, call } = createMultiHost();
    a.ch.install(host);
    b.ch.install(host);
    const next = vi.fn(async () => ({ answers: [] }));

    await call({ questions: [q2()], agent: { id: 'sess-web' } }, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(a.sent).toHaveLength(0);
    expect(b.sent).toHaveLength(0);
  });

  it('一个实例卸载不影响另一个；全部卸载后不再有 QQ listener', async () => {
    const a = botRig('app-a', 'ua', 'sess-a');
    const b = botRig('app-b', 'ub', 'sess-b');
    const { host, call } = createMultiHost();
    a.ch.install(host);
    b.ch.install(host);

    a.ch.uninstall();
    const p = call({ questions: [q2()], agent: { id: 'sess-b' } }, () => new Promise<UserQuestionResult>(() => {}));
    await sleep(10);
    expect(b.sent).toHaveLength(1);
    b.ch.tryAnswer('c2c', b.peer, '1');
    await p;

    b.ch.uninstall();
    const next = vi.fn(async () => ({ answers: [] }));
    expect(await call({ questions: [q2()], agent: { id: 'sess-b' } }, next)).toEqual({ answers: [] });
    expect(next).toHaveBeenCalledTimes(1);
  });
});