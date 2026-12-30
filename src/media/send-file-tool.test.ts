import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImQQBotConfig } from '../config.ts';
import type { DshAgent, SessionManager } from '../session/index.ts';
import type { Logger, ReplyTarget } from '../types.ts';
import { registerSendFileTool, type MediaSenderLike } from './send-file-tool.ts';
import type { DeliveryTargetResolver } from '../transport/turn-tracker.ts';

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qqbot-send-file-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const PEER = { scope: 'c2c', targetId: 'user-openid' } as const;
const OTHER_USER = 'c2c:another-user-openid';
const OTHER_GROUP = 'group:some-group-openid';

/** 记录发送调用的假发送器 */
function fakeBot() {
  const calls: ReplyTarget[] = [];
  const bot: MediaSenderLike = {
    sendImage: async (target) => {
      calls.push(target);
      return { upload: { file_uuid: 'uuid' } };
    },
    sendVideo: async (target) => {
      calls.push(target);
      return { upload: { file_uuid: 'uuid' } };
    },
    sendVoice: async (target) => {
      calls.push(target);
      return { upload: { file_uuid: 'uuid' } };
    },
    sendFile: async (target) => {
      calls.push(target);
      return { upload: { file_uuid: 'uuid' } };
    },
  };
  return { bot, calls };
}

interface RegisteredTool {
  execute(args: unknown, exec: { signal: AbortSignal; agent?: unknown }): Promise<Record<string, unknown>>;
}

/** 注册工具并取出 execute；manager 只认识 ownAgent 对应的那一个 QQ 会话 */
function setup(own: ReplyTarget | undefined, targets?: DeliveryTargetResolver) {
  const { bot, calls } = fakeBot();
  const ownAgent = { id: 'session-1' } as DshAgent;
  const manager = {
    findByAgent: (agent: DshAgent) =>
      (agent === ownAgent && own !== undefined ? { sessionId: 'session-1', replyTarget: own } : undefined),
    // 0 号外发门禁（本 PR 的 fix(media) 提交）：只有当前桥接会话可以发文件到 QQ。
    // 上游 #105 的发送目标校验用例本意是测 target 合法性；本替身让 isCurrentBinding
    // 对 setup 里注册的那个会话返回 true，那些用例继续只测自己的目的。
    isCurrentBinding: (sessionId: string) => sessionId === 'session-1',
  } as unknown as SessionManager;
  let registered: RegisteredTool | undefined;
  const tools = {
    register(definition: unknown) {
      registered = definition as RegisteredTool;
    },
  };
  const ctx = { get: (name: string) => (name === 'tools' ? tools : undefined) } as unknown as Parameters<typeof registerSendFileTool>[0];
  const dir = tempDir();
  const filePath = join(dir, 'report.txt');
  writeFileSync(filePath, 'x');
  const config = { cwd: dir, sendFile: { restrictPaths: false, extraRoots: [], sendPresentedFiles: true, maxFiles: 4 } } as ImQQBotConfig;
  const logger: Logger = { info() {}, warn() {}, error() {}, debug() {} };
  registerSendFileTool(ctx, bot, manager, config, logger, targets);
  if (registered === undefined) throw new Error('tool not registered');
  return {
    calls,
    filePath,
    ownAgent,
    run: (args: Record<string, unknown>, agent: unknown = ownAgent) =>
      registered!.execute(args, { signal: new AbortController().signal, agent }),
    runWithoutAgent: (args: Record<string, unknown>) =>
      registered!.execute(args, { signal: new AbortController().signal }),
  };
}

describe('qqbot_send_file 的发送目标校验（#105）', () => {
  it('QQ 会话不传 target → 发给当前会话的对端', async () => {
    const { run, calls, filePath } = setup({ ...PEER, msgId: 'm1' });
    const result = await run({ file_path: filePath });
    expect(calls).toEqual([{ ...PEER, msgId: 'm1' }]);
    expect(result.target).toBe('c2c:user-openid');
  });

  it('QQ 会话显式 target 等于当前会话的对端 → 放行', async () => {
    const { run, calls, filePath } = setup({ ...PEER, msgId: 'm1' });
    const result = await run({ file_path: filePath, target: 'c2c:user-openid' });
    expect(calls).toEqual([{ scope: 'c2c', targetId: 'user-openid' }]);
    expect(result.target).toBe('c2c:user-openid');
  });

  it('QQ 会话显式 target 指向其他用户或群 → 拒绝，不发送', async () => {
    for (const target of [OTHER_USER, OTHER_GROUP]) {
      const { run, calls, filePath } = setup({ ...PEER });
      await expect(run({ file_path: filePath, target })).rejects.toThrow(/当前会话的对端/);
      expect(calls).toEqual([]);
    }
  });

  it('群聊会话显式 target 指向其中某个成员的私聊 → 拒绝，不发送', async () => {
    const { run, calls, filePath } = setup({ scope: 'group', targetId: 'group-openid' });
    await expect(run({ file_path: filePath, target: 'c2c:member-openid' })).rejects.toThrow(/当前会话的对端/);
    expect(calls).toEqual([]);
  });

  it('非 QQ 会话显式传 target → 拒绝，不发送（#105 复现路径）', async () => {
    for (const target of [OTHER_USER, OTHER_GROUP, 'c2c:user-openid']) {
      const { run, calls, filePath } = setup(undefined);
      await expect(run({ file_path: filePath, target })).rejects.toThrow(/当前会话不是 QQ 会话/);
      expect(calls).toEqual([]);
    }
  });

  it('非 QQ 会话不传 target → 拒绝，提示里不再引导补 target', async () => {
    const { run, calls, filePath } = setup(undefined);
    const error = await run({ file_path: filePath }).catch((err: unknown) => err as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/当前会话不是 QQ 会话/);
    expect((error as Error).message).not.toMatch(/请显式传 target/);
    expect(calls).toEqual([]);
  });

  it('调用方不带 agent（如子代理）时显式传 target → 拒绝，不发送', async () => {
    const { runWithoutAgent, calls, filePath } = setup({ ...PEER });
    await expect(runWithoutAgent({ file_path: filePath, target: OTHER_USER })).rejects.toThrow(/当前会话不是 QQ 会话/);
    expect(calls).toEqual([]);
  });

  it('target 格式错误 → 拒绝', async () => {
    const { run, calls, filePath } = setup({ ...PEER });
    await expect(run({ file_path: filePath, target: 'channel:abc' })).rejects.toThrow(/格式错误/);
    expect(calls).toEqual([]);
  });

  it('会话不在会话表、由回合投递解析出地址 → 以解析出的地址为当前对端', async () => {
    const own = { scope: 'group', targetId: 'group-openid' } as const;
    const targets: DeliveryTargetResolver = {
      targetFor: (sessionId) => (sessionId === 'session-1' ? own : undefined),
    };
    const allowed = setup(undefined, targets);
    await expect(allowed.run({ file_path: allowed.filePath })).resolves.toMatchObject({ target: 'group:group-openid' });
    expect(allowed.calls).toEqual([own]);

    const denied = setup(undefined, targets);
    await expect(denied.run({ file_path: denied.filePath, target: OTHER_USER })).rejects.toThrow(/当前会话的对端/);
    expect(denied.calls).toEqual([]);
  });
});
