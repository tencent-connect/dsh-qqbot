/**
 * 内置 qqbot_send_file 工具 — 将本地文件发送给 QQ 用户或群。
 *
 *   - 发送目标默认自动定位（exec.agent → SessionManager.findByAgent → replyTarget），
 *     无需模型手动传 openid；显式 target 只能是当前会话的对端。
 *   - 按扩展名分发到 SDK 的 sendImage / sendVideo / sendVoice / sendFile。
 *   - 路径白名单：默认只允许访问 media 目录 + agent cwd，可开关 + 扩展白名单。
 */
import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { ImQQBotConfig } from '../config.ts';
import type { DshAgent, SessionManager } from '../session/index.ts';
import type { Logger, ReplyTarget } from '../types.ts';
import { isPathAllowed, resolveAgentCwd, sendMediaFile, type MediaSenderLike } from './send-media.ts';
import type { DeliveryTargetResolver } from '../transport/turn-tracker.ts';

/** 工具名（qqbot 前缀避免与其他通道的同名工具冲突） */
export const SEND_FILE_TOOL_NAME = 'qqbot_send_file';

const DESCRIPTION =
  'Send a local file (image, video, voice, or generic file) to the QQ user or group '
  + 'of the current conversation. Pass the absolute path of a file that already exists on disk. '
  + 'Use this when the user asks you to deliver a generated file (chart, report, exported data, '
  + 'screenshot, etc.) or to send an existing media/file back to them.';

/** 发送器与分类发送的共享实现见 send-media.ts（扩展名分发 + 白名单为单一事实源） */
export type { MediaSenderLike, MediaSendResult } from './send-media.ts';

/** tools 服务最小接口 */
interface ToolsRegistryLike {
  register(definition: unknown): unknown;
}

/** qqbot_send_file 的合法参数 */
interface SendFileArgs {
  file_path: string;
  target?: string;
}

/** 解析显式 target（"c2c:openid" / "group:openid"），非法返回 undefined */
function parseTarget(input: string): ReplyTarget | undefined {
  const idx = input.indexOf(':');
  if (idx <= 0) return undefined;
  const scope = input.slice(0, idx);
  const targetId = input.slice(idx + 1);
  if (!targetId || (scope !== 'c2c' && scope !== 'group')) return undefined;
  return { scope, targetId };
}

/**
 * 当前会话的发送目标：优先回合投递解析（覆盖桌面恢复、不在会话表里的 agent，
 * 以及主动推送回合），否则回退到会话表里的 replyTarget。
 */
function currentTarget(
  agent: unknown,
  manager: SessionManager,
  targets: DeliveryTargetResolver | undefined,
): ReplyTarget | undefined {
  const agentId = (agent as { id?: unknown } | undefined)?.id;
  if (targets !== undefined && typeof agentId === 'string' && agentId !== '') {
    return targets.targetFor(agentId);
  }
  return manager.findByAgent(agent as DshAgent)?.replyTarget;
}

/** 注册 qqbot_send_file 工具（tools 服务缺失时优雅降级，不阻断插件启动） */
export function registerSendFileTool(
  ctx: Context,
  bot: MediaSenderLike,
  manager: SessionManager,
  config: ImQQBotConfig,
  logger: Logger,
  targets?: DeliveryTargetResolver,
): void {
  const tools = ctx.get('tools') as ToolsRegistryLike | undefined;
  if (!tools?.register) {
    logger.warn('im-qqbot: tools 服务不可用，qqbot_send_file 工具未注册');
    return;
  }

  const cwd = resolveAgentCwd(config.cwd);

  const definition = {
    name: SEND_FILE_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: 'Absolute path to the local file to send (image/video/voice/generic file).',
        },
        target: {
          type: 'string',
          description: 'Optional send target as "c2c:openid" or "group:openid". Omit to send to the current conversation.',
        },
      },
      required: ['file_path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          fileName: { type: 'string' },
          fileSize: { type: 'integer' },
          target: { type: 'string' },
          fileUuid: { type: 'string' },
          messageId: { type: 'string' },
        },
        required: ['fileName', 'fileSize', 'target', 'fileUuid'],
        additionalProperties: false,
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => {
        const v = value as { fileName: string; target: string };
        return [{ type: 'text', text: `已发送 ${v.fileName} → ${v.target}` }];
      },
    },
    async execute(args: unknown, exec: { signal: AbortSignal; agent?: unknown }): Promise<Record<string, unknown>> {
      const { file_path, target } = args as SendFileArgs;
      if (typeof file_path !== 'string' || file_path.length === 0) {
        throw new Error('qqbot_send_file: `file_path` must be a non-empty string');
      }

      // 0. 外发门禁（本条 PR 的 fix(media) 提交）：只有当前桥接会话可以把文件发到 QQ。
      //    切走之后旧会话、以及 web 端另开的对话也可能调用这个工具——它们的结果
      //    只应留在网页端。这里在解析目标之前就拦下，避免误发到手机上。
      //
      //    上游 cb7add7 的「显式 target 必须是当前会话的对端」只校验显式 target；
      //    自动定位路径（exec.agent → currentTarget）仍可能落在已解绑的会话上，
      //    所以这条门禁与上游校验互补，两道都要。
      //
      //    判据只在能取到会话 id 时生效：连 id 都取不到（无 agent、无记录）时交给
      //    下面那道上游校验报「当前会话不是 QQ 会话」，不抢它的文案。
      const liveRecord = exec.agent === undefined ? undefined : manager.findByAgent(exec.agent as DshAgent);
      const sessionId =
        liveRecord?.sessionId ??
        (exec.agent as { session?: { header?: { id?: string } } } | undefined)?.session?.header?.id;
      if (sessionId !== undefined && !manager.isCurrentBinding(sessionId)) {
        throw new Error(
          'qqbot_send_file: 当前对话没有桥接到 QQ，文件不会外发（只在网页端可见）。不要重试或换 target，直接在回复里给出文件路径即可。',
        );
      }

      // 1. 解析发送目标：显式 target 必须是当前会话的对端
      const own = exec.agent !== undefined ? currentTarget(exec.agent, manager, targets) : undefined;
      let replyTarget: ReplyTarget | undefined;
      if (target !== undefined && target !== '') {
        const parsed = parseTarget(target);
        if (parsed === undefined) {
          throw new Error(`qqbot_send_file: target 格式错误，需要 c2c:openid 或 group:openid，收到: ${target}`);
        }
        if (own === undefined) {
          logger.warn(`im-qqbot: qqbot_send_file 拒绝显式 target：当前会话不是 QQ 会话 → ${target}`);
          throw new Error('qqbot_send_file: 当前会话不是 QQ 会话，不能用 target 指定发送目标');
        }
        if (parsed.scope !== own.scope || parsed.targetId !== own.targetId) {
          logger.warn(`im-qqbot: qqbot_send_file 拒绝显式 target：不是当前会话的对端 → ${target} (当前会话 ${own.scope}:${own.targetId})`);
          throw new Error(
            `qqbot_send_file: target 必须是当前会话的对端（${own.scope}:${own.targetId}），不能发送给其他用户或群`,
          );
        }
        replyTarget = parsed;
      } else {
        replyTarget = own;
      }
      if (replyTarget === undefined) {
        throw new Error('qqbot_send_file: 无法确定发送目标：当前会话不是 QQ 会话');
      }

      // 2. 校验文件 + 路径白名单
      const absPath = resolve(file_path);
      if (!isPathAllowed(absPath, config.sendFile, cwd)) {
        throw new Error(`qqbot_send_file: file_path 不在允许的目录内: ${absPath}`);
      }
      if (!existsSync(absPath)) {
        throw new Error(`qqbot_send_file: 文件不存在: ${absPath}`);
      }

      // 3. 按扩展名分类发送（与交付物投递共用 send-media 的分发实现）
      const fileName = basename(absPath);
      const result = await sendMediaFile(bot, replyTarget, absPath);
      if (result.outcome === 'missing') {
        throw new Error(`qqbot_send_file: 文件不存在或不可读: ${absPath}`);
      }
      if (result.outcome === 'failed') {
        throw new Error(`qqbot_send_file: 发送失败: ${result.error}`);
      }

      logger.info(`im-qqbot: qqbot_send_file 发送 ${fileName} (${result.size} bytes) → ${replyTarget.scope}:${replyTarget.targetId}`);

      return {
        fileName,
        fileSize: result.size,
        target: `${replyTarget.scope}:${replyTarget.targetId}`,
        fileUuid: result.fileUuid ?? '',
        ...(result.messageId !== undefined ? { messageId: result.messageId } : {}),
      };
    },
  };

  tools.register(definition);
  logger.info('im-qqbot: qqbot_send_file 工具已注册');
}
