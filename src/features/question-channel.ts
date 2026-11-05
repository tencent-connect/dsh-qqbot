/**
 * QuestionChannel — 把 dsh 的 ask_user_question 桥接到 QQ 通道。
 *
 * 以 `user-questions/request` waterfall answerer 接入，按 `request.agent.id`
 * 路由到 QQ 会话，与宿主 answerer（Web）race、先答先赢；非 QQ 会话直接 next()。
 *
 * 每会话一个显式状态机，三态语义：
 *   - 待答（pending 中）：等待当前题的回答
 *   - 逐题推进：多问题时一次问一题，答完一题再问下一题
 *   - 完成 / 中断（abort / 超时 / 会话回收）：reject(ASK_ABORTED)
 */
import type { InlineKeyboard, InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';
import { parseAnswer } from './answer-parser.ts';
import { buildKeyboard, formatQuestion } from './question-renderer.ts';
import { decodeButtonData, encodeButtonData } from './button-utils.ts';
import { detectTrailingOptions } from './quick-reply.ts';
import type { DeliveryTargetResolver } from '../transport/turn-tracker.ts';

// ── 最小契约（user-questions 服务的事件形态，避免硬依赖） ──

export interface UserQuestionOption {
  label: string;
  description?: string;
}

export interface UserQuestion {
  id: string;
  header?: string;
  question: string;
  options?: UserQuestionOption[];
  multiSelect?: boolean;
}

export interface UserQuestionAnswer {
  id: string;
  selected: string[];
  custom?: string;
}

export interface UserQuestionRequest {
  questions: UserQuestion[];
  agent?: { id?: string };
  signal?: AbortSignal;
}

export interface UserQuestionResult {
  answers: UserQuestionAnswer[];
}

/** 事件宿主的最小投影：on 返回 disposer。监听挂在插件 ctx 上，生命周期随之，无需探测服务。 */
export interface QuestionChannelHost {
  on(
    event: string,
    handler: (request: unknown, next: () => Promise<UserQuestionResult>) => unknown,
    options?: { global?: boolean; prepend?: boolean },
  ): () => void;
}

// ── 依赖接口（结构化，便于单测） ──

export interface QuestionSessionRecordLike {
  sessionKey: string;
  scope: ChatScope;
  replyTarget: ReplyTarget;
}

export interface QuestionChannelManagerLike {
  findBySessionId(sessionId: string): QuestionSessionRecordLike | undefined;
  getSessionRecord(scope: ChatScope, peerId: string): QuestionSessionRecordLike | undefined;
}

export interface QuestionChannelSenderLike {
  sendMarkdown(target: ReplyTarget, content: string, opts?: { keyboard?: InlineKeyboard }): Promise<unknown>;
}

export interface QuestionChannelConfigLike {
  requireMention: boolean;
  askTimeoutMs: number;
  /**
   * 快捷按钮：助手消息尾部编号选项自动补挂可点击按钮。
   * 未设置（如单测直接构造）→ 关闭；生产配置 schema 默认 true。
   */
  quickReplyButtons?: boolean;
}

// ── 错误语义（code 约定与宿主 user-questions 一致） ──

/** 问答中断错误码：上层（如 plan-mode）按 code 区分「用户未作答」与普通发送/网络错误 */
const ASK_ABORTED = 'ASK_ABORTED';

/**
 * 宿主限时等待到期的错误码。
 *
 * `ask_user_question` 带 timeout（默认 120 秒）时，宿主在窗口结束后以该 code 中止请求，
 * 并让模型带着「未作答」继续；它不等于本插件自己的 askTimeoutMs 超时（后者中断工具调用）。
 */
const ASK_TIMED_OUT = 'ASK_TIMED_OUT';

/** 中止原因是否为宿主的限时等待到期（reason 形态对齐宿主 UserQuestionError） */
function isHostAskTimeout(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && (reason as { code?: unknown }).code === ASK_TIMED_OUT;
}

class QuestionChannelError extends Error {
  public readonly code: string;

  public constructor(message: string, code: string) {
    super(message);
    this.code = code;
    this.name = 'QuestionChannelError';
  }
}

// ── 每会话状态机 ──

/** 快捷按钮点击的解析结果（调用方把 text 作为用户消息注入会话） */
export interface QuickReplyClick {
  scope: ChatScope;
  peerId: string;
  senderId: string;
  /** 等同用户回复的文本（选项编号） */
  text: string;
}

/** QQ 按钮 label 有长度限制，超长截断（正文保留完整文本） */
const QUICK_BUTTON_LABEL_MAX = 18;

function quickButtonLabel(text: string | undefined): string {
  const s = String(text ?? '').trim();
  return s.length > QUICK_BUTTON_LABEL_MAX ? s.slice(0, QUICK_BUTTON_LABEL_MAX - 1) + '…' : s;
}

/**
 * 快捷按钮键盘（一行一按钮）：button_data 沿用官方统一编码，
 * `t` 判别字段取 `quick`（`{"t":"quick","i":<下标>}`）——
 * 与提问 `t:'question'`、审批 `t:'approval'` 并列；统一分发器
 * 不识别 `quick` 而放行，由 consumeQuickReply 兜底消费。
 */
export function keyboardFromLabels(labels: readonly string[]): InlineKeyboard {
  return {
    content: {
      rows: labels.map((label, i) => ({
        buttons: [{
          id: `qr-opt-${i}`,
          render_data: {
            label: quickButtonLabel(label),
            visited_label: quickButtonLabel(label),
            style: 1,
          },
          action: {
            // action.type：0=跳转链接，1=回调（点击即发 INTERACTION_CREATE，
            //   无需再发送），2=把 data 填入输入框（需用户手动发送）。
            //   这里必须用 1 才能"点击即确认"。
            type: 1,
            // permission.type 用 2（指定用户不可点、列表为空即全员可点）；
            // 实测 type 0 会导致点击报"无权限操作"。
            permission: { type: 2 },
            data: encodeButtonData({ t: 'quick', i }),
          },
        }],
      })),
    },
  };
}

interface PendingEntry {
  record: QuestionSessionRecordLike;
  /** 提问时本回合的投递目标（首题与超时提示用；用户作答后的后续题被动回复其作答） */
  target: ReplyTarget;
  request: UserQuestionRequest;
  resolve: (result: UserQuestionResult) => void;
  reject: (err: Error) => void;
  onAbort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  /** 当前正在问的问题在 request.questions 的下标 */
  index: number;
  /** 已收集的答案 */
  collected: UserQuestionAnswer[];
}

export class QuestionChannel {
  private readonly pending = new Map<string, PendingEntry>();
  private offListen?: () => void;
  /** sessionKey → 最近一条"尾部编号选项"消息的选项标签（快捷按钮点击解析用） */
  private readonly quickReplies = new Map<string, string[]>();
  private readonly manager: QuestionChannelManagerLike;
  private readonly sender: QuestionChannelSenderLike;
  private readonly config: QuestionChannelConfigLike;
  private readonly logger: Logger;
  private readonly targets: DeliveryTargetResolver | undefined;

  /**
   * @param targets 回合投递目标解析（与出站共享）。缺省时按会话 replyTarget 被动回复。
   */
  public constructor(
    manager: QuestionChannelManagerLike,
    sender: QuestionChannelSenderLike,
    config: QuestionChannelConfigLike,
    logger: Logger,
    targets?: DeliveryTargetResolver,
  ) {
    this.manager = manager;
    this.sender = sender;
    this.config = config;
    this.logger = logger;
    this.targets = targets;
  }

  /**
   * 注册 `user-questions/request` waterfall answerer。
   * 监听不依赖服务激活：宿主校验完请求才经 waterfall 派发，未挂载时无请求到达。
   * `global` 必需（事件按 agent 作用域派发）；`prepend` 排链首——route 会替换
   * request.signal，须先于其他 answerer 收到请求。
   */
  public install(ctx: QuestionChannelHost): void {
    this.offListen = ctx.on('user-questions/request', (request: unknown, next: unknown) => {
      return this.route(request as UserQuestionRequest, next as () => Promise<UserQuestionResult>);
    }, { global: true, prepend: true });
    this.logger.info('im-qqbot: QQ question channel installed');
  }

  public uninstall(): void {
    this.offListen?.();
    this.offListen = undefined;
    for (const [, entry] of this.pending) {
      this.clearTimer(entry);
      this.removeAbort(entry);
      entry.reject(new QuestionChannelError('QQ question channel was unloaded before the user answered', ASK_ABORTED));
    }
    this.pending.clear();
    this.quickReplies.clear();
  }

  /** 会话回收时清理其待答问题，避免 pending 悬挂导致 Promise 与闭包泄漏 */
  public cancelPending(sessionKey: string): void {
    const entry = this.pending.get(sessionKey);
    if (!entry) return;
    this.pending.delete(sessionKey);
    this.clearTimer(entry);
    this.removeAbort(entry);
    entry.reject(new QuestionChannelError('ask_user_question was cancelled before the user answered', ASK_ABORTED));
  }

  /** 入站文本作答：该会话若有待答问题且本条消息有文本，解析为答案并推进 */
  public tryAnswer(scope: ChatScope, peerId: string, text: string): boolean {
    const record = this.manager.getSessionRecord(scope, peerId);
    if (!record) return false;
    const key = record.sessionKey;
    const entry = this.pending.get(key);
    if (!entry) return false;
    if (!text) return false; // 纯图片/表情等：继续等待，消息走常规流程

    const current = entry.request.questions[entry.index];
    if (!current) return false;
    const answer = parseAnswer(current, text);
    this.advance(entry, key, answer);
    return true;
  }

  /** 按钮点击作答：解码 button_data 选项下标，推进状态机 */
  public handleInteraction(event: InteractionEvent): boolean {
    const peerId = event.group_openid ?? event.user_openid;
    if (!peerId) return false;
    const scope: ChatScope = event.group_openid ? 'group' : 'c2c';
    const record = this.manager.getSessionRecord(scope, peerId);
    if (!record) return false;
    const entry = this.pending.get(record.sessionKey);
    if (!entry) return false;

    const data = event.data?.resolved?.button_data;
    if (!data) return false;
    const button = decodeButtonData(data);
    if (!button || button.t !== 'question') return false;
    const current = entry.request.questions[entry.index];
    if (!current) return false;
    // 校验按钮归属题：旧题按钮在新题推进后被点击（误点/延迟事件），
    // 其 q 不等于当前题 id，直接忽略，避免错位映射到当前题选项。
    if (button.q !== current.id) return false;
    const idx = button.i;
    const opts = current.options ?? [];
    if (idx < 0 || idx >= opts.length) return false;

    this.advance(entry, record.sessionKey, { id: current.id, selected: [opts[idx]!.label] });
    return true;
  }

  /**
   * 出站快捷按钮：检测助手消息尾部的编号选项块，登记选项并返回键盘。
   *
   * 模型不一定总走 ask_user_question（被中断后继续推进时常常直接列编号文本），
   * 出站层对这类消息补挂按钮作确定性兜底：点击等同用户回复编号。
   * 流式消息本身挂不了键盘，调用方把键盘放在随后的一条附加短消息上。
   *
   * @param key 会话键（取 `SessionRecord.sessionKey`，与点击事件解析一致）
   * @returns 键盘与选项标签；配置关闭、无选项块或该会话已有待答问题时返回 undefined
   */
  public prepareQuickReply(key: string, text: string): { keyboard: InlineKeyboard; labels: string[] } | undefined {
    if (this.config.quickReplyButtons !== true) return undefined;
    if (this.pending.has(key)) return undefined; // 正式提问在等待时不叠加快捷按钮
    const labels = detectTrailingOptions(text);
    if (labels === undefined) return undefined;
    this.quickReplies.set(key, labels);
    return { keyboard: keyboardFromLabels(labels), labels };
  }

  /**
   * 快捷按钮点击：与正式提问/审批按钮（统一分发器按 `t` 路由）互斥——
   * 快捷按钮的判别字段为 `t:'quick'`，分发器不识别而放行到这里。
   * 命中则返回注入载荷，调用方把编号文本作为用户消息注入会话
   *（点击等同回复编号）。
   */
  public consumeQuickReply(event: InteractionEvent): QuickReplyClick | undefined {
    if (this.config.quickReplyButtons !== true) return undefined;
    const raw = event?.data?.resolved?.button_data;
    if (typeof raw !== 'string' || raw.length === 0) return undefined;
    const peerId = event.group_openid ?? event.user_openid;
    if (!peerId) return undefined;
    const scope: ChatScope = event.group_openid ? 'group' : 'c2c';

    const button = decodeButtonData(raw);
    if (!button || button.t !== 'quick') return undefined; // 提问/审批按钮归统一分发器
    const idx = button.i;
    if (!Number.isInteger(idx) || idx < 0) return undefined;

    const record = this.manager.getSessionRecord(scope, peerId);
    const key = record?.sessionKey;
    if (key === undefined) return undefined;
    if (this.pending.has(key)) return undefined; // 正式提问在等待：点击归 handleInteraction
    const labels = this.quickReplies.get(key);
    const label = labels?.[idx];
    if (labels === undefined || label === undefined) return undefined;

    const senderId = scope === 'group'
      ? ((event.group_member_openid ?? event.user_openid ?? peerId) as string)
      : (event.user_openid ?? peerId);
    this.logger.info(`im-qqbot: quick-reply clicked key=${key} option=${idx + 1} ("${label}")`);
    return { scope, peerId, senderId, text: String(idx + 1) };
  }

  /** 走 QQ 通道：发送首题 + 挂起 Promise，等待逐题作答 */
  private async askViaQQ(
    record: QuestionSessionRecordLike,
    target: ReplyTarget,
    request: UserQuestionRequest,
  ): Promise<UserQuestionResult> {
    const key = record.sessionKey;
    // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败，避免悬挂
    if (request.signal?.aborted) {
      throw new QuestionChannelError('ask_user_question was aborted before delivery', ASK_ABORTED);
    }
    // 同会话已有待答问题（回合阻塞在第一个问题上，理论上不会发生）→ 拒绝旧的
    this.dismissPending(key, 'superseded by a new question');

    const first = request.questions[0];
    if (!first) throw new Error('ask_user_question with empty questions');

    await this.sendQuestion(record, target, first);

    return new Promise<UserQuestionResult>((resolve, reject) => {
      const entry: PendingEntry = { record, target, request, resolve, reject, index: 0, collected: [] };
      if (request.signal) {
        const onAbort = (): void => {
          if (this.pending.get(key) !== entry) return;
          this.pending.delete(key);
          this.clearTimer(entry);
          // 宿主限时等待到期：模型会继续，但 QQ 里的问题已不可作答——给出提示，
          // 否则用户面对一个看似仍在等待的提问
          if (isHostAskTimeout(request.signal?.reason)) {
            void this.sender.sendMarkdown(entry.target, '⏱ 提问等待已超时，任务将继续进行。').catch(() => {});
          }
          reject(new QuestionChannelError('ask_user_question was aborted before the user answered', ASK_ABORTED));
        };
        entry.onAbort = onAbort;
        request.signal.addEventListener('abort', onAbort, { once: true });
      }
      entry.timer = setTimeout(() => this.onTimeout(key), this.config.askTimeoutMs);
      this.pending.set(key, entry);
      this.logger.info(`im-qqbot: question sent to QQ, waiting for answer key=${key}`);
    });
  }

  /** 推进状态机：收集答案 → 有下一题则发送，否则 resolve 全部答案 */
  private advance(entry: PendingEntry, key: string, answer: UserQuestionAnswer): void {
    entry.collected.push(answer);
    entry.index += 1;

    if (entry.index < entry.request.questions.length) {
      const next = entry.request.questions[entry.index]!;
      this.resetTimer(entry, key);
      // 用户刚在 QQ 作答：后续题被动回复其作答（replyTarget 携带最新 msgId 候选）
      void this.sendQuestion(entry.record, entry.record.replyTarget, next).catch((err) => {
        this.pending.delete(key);
        this.clearTimer(entry);
        this.removeAbort(entry);
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      });
      return;
    }

    this.pending.delete(key);
    this.clearTimer(entry);
    this.removeAbort(entry);
    this.logger.info(`im-qqbot: question answered via QQ key=${key}`);
    entry.resolve({ answers: entry.collected });
  }

  /** 发送单个问题：优先带按钮，按钮发送失败降级纯文本 */
  private async sendQuestion(
    record: QuestionSessionRecordLike,
    target: ReplyTarget,
    question: UserQuestion,
  ): Promise<void> {
    const hint = record.scope === 'group' && this.config.requireMention === true;
    const keyboard = buildKeyboard(question);
    try {
      if (keyboard) {
        try {
          await this.sender.sendMarkdown(target, formatQuestion(question, hint, true), { keyboard });
          return;
        } catch (err) {
          this.logger.warn(`im-qqbot: keyboard send failed, fallback to text: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      await this.sender.sendMarkdown(target, formatQuestion(question, hint, false));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`im-qqbot: question send failed key=${record.sessionKey}: ${msg}`);
      throw new Error(`failed to deliver question to QQ: ${msg}`);
    }
  }

  private onTimeout(key: string): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    this.dismissPending(key, 'ask_user_question timed out before the user answered');
    void this.sender.sendMarkdown(entry.target, '⚠️ 提问已超时，未收到回答。').catch(() => {});
  }

  /**
   * waterfall 路由：QQ 与宿主 answerer（Web）race，先答先赢。
   *
   * - 问题持有私有 AbortController：turn signal 为本轮所有工具共享，透传会让
   *   撤卡误杀同轮其他工具；只转发真实取消进来。request 是 per-call 副本，
   *   替换 signal 使链上 answerer 与本问题共生命周期——QQ 先答时 abort 即撤宿主卡片。
   * - NO_PROVIDER / ASK_ABORTED 是预期态（无 Web answerer、撤卡），挂起等 QQ
   *   作答；其余宿主错误记 warn，问题在 QQ 保持可答。
   * - QQ 投递失败（普通 Error）不输掉 race：宿主仍可作答；宿主已败则透传其错误，
   *   避免双挂起。仲裁撤销（uninstall / superseded / 超时）穿透 race，让工具调用如实失败。
   *
   * 输方清理（finally，幂等）：宿主先答 → 撤 QQ pending（迟到按钮不再推进）；
   * QQ 先答 → abort 问题生命周期撤宿主卡片。
   */
  private async route(
    request: UserQuestionRequest,
    next: () => Promise<UserQuestionResult>,
  ): Promise<UserQuestionResult> {
    const sessionId = request?.agent?.id;
    const record = sessionId ? this.manager.findBySessionId(sessionId) : undefined;
    // 本回合按策略不投递到 QQ（如桌面发起的群会话回合）→ 委托宿主 answerer
    const target = record && sessionId ? this.resolveTarget(sessionId, record) : undefined;
    if (!record || !target) return next();

    const turnSignal = request.signal;
    if (turnSignal?.aborted) {
      throw new QuestionChannelError('ask_user_question was aborted before delivery', ASK_ABORTED);
    }

    const question = new AbortController();
    const forwardAbort = (): void => { question.abort(turnSignal?.reason); };
    turnSignal?.addEventListener('abort', forwardAbort, { once: true });
    request.signal = question.signal;

    const key = record.sessionKey;
    let imAvailable = true;
    let nativeError: unknown;
    const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
    const imPromise = this.askViaQQ(record, target, request).then(
      (value) => value,
      (err: unknown) => {
        if (err instanceof QuestionChannelError) throw err;
        imAvailable = false;
        if (nativeError !== undefined) throw nativeError;
        return new Promise<UserQuestionResult>(() => {});
      },
    );
    const native = Promise.resolve().then(() => next()).catch((err: unknown) => {
      nativeError = err;
      if (!imAvailable) throw err;
      const code = (err as { code?: string }).code;
      if (code !== 'NO_PROVIDER' && code !== 'ASK_ABORTED') {
        this.logger.warn(`im-qqbot: host question answerer failed, waiting for QQ answer: ${errorText(err)}`);
      }
      return new Promise<UserQuestionResult>(() => {});
    });

    let answeredByIm = false;
    try {
      return await Promise.race([
        native,
        imPromise.then((value) => { answeredByIm = true; return value; }),
      ]);
    } finally {
      this.dismissPending(key, 'another client answered this question');
      turnSignal?.removeEventListener('abort', forwardAbort);
      if (answeredByIm) {
        question.abort(new QuestionChannelError('the question was answered on QQ', ASK_ABORTED));
      }
    }
  }

  /** 撤销指定会话的待答问题（race 输方 / 仲裁复用）；幂等。 */
  private dismissPending(key: string, reason: string): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    this.clearTimer(entry);
    this.removeAbort(entry);
    entry.reject(new QuestionChannelError(reason, ASK_ABORTED));
  }

  /** 本回合的投递目标；未注入解析器时沿用会话 replyTarget */
  private resolveTarget(sessionId: string, record: QuestionSessionRecordLike): ReplyTarget | undefined {
    return this.targets ? this.targets.targetFor(sessionId) : record.replyTarget;
  }

  private resetTimer(entry: PendingEntry, key: string): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.onTimeout(key), this.config.askTimeoutMs);
  }

  private clearTimer(entry: PendingEntry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
  }

  private removeAbort(entry: PendingEntry): void {
    if (entry.onAbort && entry.request.signal) {
      entry.request.signal.removeEventListener('abort', entry.onAbort);
    }
  }
}
