/**
 * 网关组装 — 创建 bot、编排中间件、注册事件、出站、生命周期
 *
 * 将 QQ 消息平台作为 dsh 前端协议驱动：入站消息 → handleInbound → dsh agent，
 * dsh session/event → createOutboundHandler → QQ 出站。
 */
import type { Context } from '@deepseek-ai/cordis';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import type { GatewayDisconnect, InteractionEvent, MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { SessionManager, type DshAgentRegistry } from '../session/index.ts';
import { handleInbound, createOutboundHandler, createTurnTracker } from '../transport/index.ts';
import { QqInputRegistry, inputOriginTtlMs } from '../transport/qq-input-origin.ts';
import { parseStreamFrame } from '../transport/events.ts';
import { ReplyLimiter } from '../transport/reply-limiter.ts';
import { cacheMsgId, cacheEventId } from '../transport/msgid-cache.ts';
import { resolveReplyTarget, sendResolvedMarkdown } from '../transport/reply-target.ts';
import type { ToolsRegistryLike } from '../transport/tool-presenter.ts';
import type { QQBotSender } from '../transport/outbound-buffer.ts';
import { QuestionChannel } from '../features/question-channel.ts';
import { ApprovalChannel, type ApprovalChannelContext } from '../features/approval-channel.ts';
import { handleInteractionEvent } from './interaction-router.ts';
import { buildUserAgent, resolvePrefsPath } from '../shared/index.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { ChatScope, Logger } from '../types.ts';
import { AccountAccessService } from '../runtime/account-service.ts';
import { createAccountRpcHandler } from '../runtime/account-routes.ts';
import { createConfigRpcHandler } from '../runtime/config-routes.ts';
import { createModelOptionsProvider } from '../runtime/model-options.ts';
import { registerPluginRpc } from '../rpc-carrier.ts';
import { ACCOUNT_RPC_ENDPOINT, CONFIG_RPC_ENDPOINT } from '../shared/rpc-protocol.ts';
import { describeCommands } from '../commands/index.ts';
import { setupMiddlewares } from './middleware-setup.ts';
import { startMediaCleanup } from '../media/media-cleaner.ts';
import type { ConnectionStatus } from './connection-status.ts';
import { ensureVisionInputModal, registerDescribeImageTool } from '../media/vision-tool.ts';
import { registerSendFileTool, type MediaSenderLike } from '../media/send-file-tool.ts';
import { DeliverablesDeliverer } from '../transport/deliverables.ts';

export async function bootstrapGateway(
  ctx: Context,
  agents: DshAgentRegistry,
  config: ImQQBotConfig,
  logger: Logger,
  /** 连接状态持有者：由 fiber 创建并同时交给 bind 端点回显 */
  connection?: ConnectionStatus,
): Promise<void> {
  // 多 bot 模式：本实例状态文件命名空间（单 bot 为 undefined → 落 legacy 共享路径，
  // 存量用户数据零迁移）。sessionKey/history 本就带 appId，唯一需要命名空间的
  // 共享可变资源是 prefs 文件：per-appId 之后「实例持有该会话」的判定
  // （manager.findBySessionId + 各自 prefs）即天然完成全局事件流的归属过滤。
  const prefsPath = resolvePrefsPath(config.appId, config.multiBot);
  const manager = new SessionManager(ctx, agents, config, logger, prefsPath);

  manager.accountAccess = new AccountAccessService(config, logger);
  // 配置端点：配置读写 + 配置页候选数据（命令清单、模型/预设）
  registerPluginRpc(ctx, CONFIG_RPC_ENDPOINT, createConfigRpcHandler(logger, {
    currentConfig: () => config as unknown as Record<string, unknown>,
    boundAppId: () => config.appId || null,
    commands: () => describeCommands({ manager, config, logger }),
    modelOptions: createModelOptionsProvider(ctx, logger),
  }));
  // 访问控制端点：配对码与名单
  registerPluginRpc(ctx, ACCOUNT_RPC_ENDPOINT, createAccountRpcHandler(manager.accountAccess));
  // ── 回合归属：入站登记 + 回合跟踪，出站/提问/审批/发文件共享同一投递目标解析 ──
  const qqInputs = new QqInputRegistry({ ttlMs: inputOriginTtlMs(config.processingTimeoutMs) });
  const turnTracker = createTurnTracker(manager, config, logger, qqInputs);

  // ── 初始化 QQ Bot SDK ──
  const userAgent = buildUserAgent();
  const bot = new QQBot({
    appId: config.appId,
    appSecret: config.appSecret,
    transport: 'websocket',
    baseUrl: process.env.QQBOT_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
    tokenBaseUrl: process.env.QQBOT_TOKEN_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
    userAgent,
    logger,
  } as ConstructorParameters<typeof QQBot>[0]);
  logger.info(`QQBot SDK initialized (UA: ${userAgent})`);

  // 状态迁移轨迹：排障时从日志即可还原断线/恢复时间线（设置页展示的连接详情见 connection-status.ts）
  bot.on('connection', (state, previous) => {
    logger.info(`gateway connection: ${previous} → ${state}`);
  });

  // ── 中间件链 ──
  setupMiddlewares(bot, config, manager, logger);

  // ── 入站：经过中间件链后的消息交给 dsh agent ──
  bot.on('message', async (mCtx: MiddlewareContext) => {
    const msg = mCtx.message;
    // 记录最近 msgId，供无上下文的出站发送（文件发送显式 target、主动推送等）获取被动回复目标
    cacheMsgId(mCtx.replyTarget.scope, mCtx.replyTarget.targetId, mCtx.replyTarget.msgId);
    if (config.debug) {
      logger.debug(`← message (post-middleware): ${JSON.stringify(msg, null, 2).slice(0, 500)}`);
    }
    await handleInbound(mCtx, manager, config, logger, qqInputs);
  });

  // ── 出站：dsh session/event → QQ 消息 ──
  // 获取 tools 服务（工具结果结构化展示），可选
  let toolsRegistry: ToolsRegistryLike | undefined;
  try {
    toolsRegistry = ctx.get('tools') as ToolsRegistryLike | undefined;
  } catch {
    toolsRegistry = undefined;
  }

  // 发送适配器：将 QQBot 实例适配为 QQBotSender（openStream 参数形态不同）。
  // sendMarkdown 统一做被动回复限额管控：同一 msgId 超限/过期时降级主动推送。
  const replyLimiter = new ReplyLimiter({ limit: 4 });
  const sender: QQBotSender = {
    sendMarkdown: (target, content, opts) => sendResolvedMarkdown(bot, resolveReplyTarget(target, replyLimiter, true), content, opts),
    openStream: (target) => bot.openStream({
      target: {
        scope: target.scope,
        targetId: target.targetId,
        msgId: target.msgId as string,
      },
    }),
  };

  // ── 附件发送适配器（qqbot_send_file 工具与交付物投递共用） ──
  // 包装 bot：让文件发送也走 msgId 兜底 + 被动回复限额管控。
  // 注意：SDK 文件发送暂不支持 event_id，故 allowEvent=false，跳过 event 候选。
  const mediaSender: MediaSenderLike = {
    sendImage: (target, source) => bot.sendImage(resolveReplyTarget(target, replyLimiter, false), source),
    sendVideo: (target, source) => bot.sendVideo(resolveReplyTarget(target, replyLimiter, false), source),
    sendVoice: (target, source) => bot.sendVoice(resolveReplyTarget(target, replyLimiter, false), source),
    sendFile: (target, source, opts) => bot.sendFile(resolveReplyTarget(target, replyLimiter, false), source, opts),
  };

  // 交付物投递：present 声明的文件在轮末发送到当前会话（outbound 路由触发）
  const deliverablesDeliverer = new DeliverablesDeliverer(sender, mediaSender, config, logger);

  const outbound = createOutboundHandler(
    manager, sender, config, logger, toolsRegistry, deliverablesDeliverer, turnTracker,
  );
  // session/event 按会话作用域派发。根作用域监听不带 global 收不到
  // 桌面恢复出来的 agent，主动回合的 user/message 会直接丢。
  // 全局监听下非 QQ 会话在 TurnTracker.begin 即被过滤，不进入回合状态表。
  (ctx as unknown as { on(event: string, handler: (...args: unknown[]) => void, options?: { global?: boolean }): void })
    .on('session/event', outbound.routeSessionEvent as (...args: unknown[]) => void, { global: true });

  // ── 出站流式：agent/assistant-stream → 流式帧路由 ──
  // 实时流式走瞬态 agent/assistant-stream（chunk 不进 session log）。
  // 该事件按 agent 作用域派发，根作用域监听器不带 global 会被过滤（同
  // approval/request），帧到达后自行按 agent.id 路由，非 QQ 会话在 router 内忽略。
  (ctx as unknown as { on(event: string, handler: (...args: unknown[]) => void, options?: { global?: boolean }): void })
    .on('agent/assistant-stream', (payload: unknown) => {
      const parsed = parseStreamFrame(payload);
      if (parsed !== undefined) outbound.routeStreamFrame(parsed.agentId, parsed.delta);
    }, { global: true });

  // ── 问答通道（ask_user_question → QQ 文本 + 按钮，waterfall answerer）──
  const questionChannel = new QuestionChannel(manager, sender, config, logger, turnTracker);
  manager.questionChannel = questionChannel;
  questionChannel.install(ctx as unknown as Parameters<typeof questionChannel.install>[0]);

  // ── 审批通道（approval/request → QQ 两按钮审批） ──
  const approvalChannel = new ApprovalChannel(manager, sender, config, logger, turnTracker);
  manager.approvalChannel = approvalChannel;
  approvalChannel.install(ctx as unknown as ApprovalChannelContext);

  // ── 互动事件（按钮点击 / 快捷菜单）：先回应，再处理（流程与顺序见 interaction-router）──
  bot.on('interaction', async (_iCtx: unknown, event: InteractionEvent) => {
    // scope/targetId 推导对齐消息事件（inbound.ts）：按 scene 判定类型，群用 group_openid，私聊用 user_openid
    const scope: ChatScope = event.scene === 'group' ? 'group' : 'c2c';
    const targetId = scope === 'group' ? (event.group_openid ?? event.user_openid) : event.user_openid;
    // 记录互动事件 id，作为后续被动回复候选（event_id）
    cacheEventId(scope, targetId, event.id);

    await handleInteractionEvent(event, {
      ack: (interactionId, code) => bot.acknowledgeInteraction(interactionId, code),
      logger,
      target: {
        questionChannel: manager.questionChannel,
        approvalChannel: manager.approvalChannel,
      },
    });
  });

  bot.on('error', (err: unknown) => {
    logger.error(`bot error: ${err instanceof Error ? err.message : String(err)}`);
  });

  // 掉线可观测：willReconnect=false 表示不会再重连（随后 bot.start() 的 Promise 会失败）。
  // 连接状态本身由 SDK 的 connectionState 维护，这里只负责日志。
  bot.on('disconnected', (event: GatewayDisconnect) => {
    const detail = `code=${event.code}${event.reason ? ` reason=${event.reason}` : ''}`;
    if (event.willReconnect) {
      logger.warn(`Bot disconnected (${detail}), reconnecting...`);
    } else {
      logger.error(`Bot disconnected permanently (${detail}), giving up`);
    }
  });

  bot.on('ready', () => {
    console.log(`[im-qqbot] Bot ready! appId=${config.appId}`);
  });

  // ── 进程级全局注册：仅 primary 实例执行 ──
  // 媒体清理定时器、视觉 modal、qqbot_* 工具都挂在宿主共享注册表上，多实例
  // 重复注册会撞名（同名工具重复注册），而媒体目录与视觉描述本身与 bot 身份无关。
  // 已知限制：qqbot_send_file 绑定 primary 的 sender，多 bot 下其他 bot 的会话
  // 调用该工具会经 primary 出站（正确路由需要 per-session 实例注册表，见 README）。
  if (config.primaryBot !== false) {
    // ── 富媒体过期清理 ──
    if (config.media.enabled) {
      startMediaCleanup(ctx, config.media.ttlHours, logger);
    }

    // ── 宿主工具注册：tools 服务可能晚于本插件就绪，经 ctx.inject 等它生效后再注册（0.5.6） ──
    // 视觉工具（qqbot_describe_image，复用 dsh llm + attachments）
    ensureVisionInputModal(config.vision, logger);
    ctx.inject(['tools', 'llm', 'attachments'], (scoped: Context) => {
      registerDescribeImageTool(scoped, config.vision, logger);
    });

    // 附件发送工具（qqbot_send_file，发送器见上方 mediaSender）
    ctx.inject(['tools'], (scoped: Context) => {
      registerSendFileTool(scoped, mediaSender, manager, config, logger, turnTracker);
    });
  }

  // ── 生命周期 ──
  // effect 名按实例区分：cordis 的 label 只用于诊断/卸载追踪，但同 fiber 内多个
  // 实例挂同名生命周期会让「谁 start/stop 了哪个 bot」在日志与 fiber 元数据里
  // 无法区分。单 bot 保留原名（不产生任何可观察差异）。
  const lifecycleName = config.multiBot === true ? `im-qqbot.lifecycle:${config.appId}` : 'im-qqbot.lifecycle';
  (ctx as unknown as { effect(fn: () => (() => Promise<void>) | void, name?: string): void })
    .effect(() => {
      logger.info(`Starting bot (appId=${config.appId})`);
      // 紧挨着 start()：两者之间没有 await，轮询不会读到「已 attach 但尚未启动」的 idle（否则会闪一下离线）
      connection?.attach(bot);
      bot.start().catch((err: unknown) => {
        logger.error(`Bot start failed: ${err instanceof Error ? err.message : String(err)}`);
        // 启动失败时 SDK 直接置为 disconnected 并抛错，不发 disconnected 事件：原因在这里补进设置页
        connection?.recordStartFailure(err);
      });

      return async () => {
        logger.info('Shutting down');
        questionChannel.uninstall();
        await manager.disposeAll();
        bot.stop();
      };
    }, lifecycleName);
}
