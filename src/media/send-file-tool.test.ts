import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImQQBotConfig } from '../config.ts';
import type { DshAgent, SessionManager } from '../session/index.ts';
import type { Logger, ReplyTarget } from '../types.ts';
import { registerSendFileTool, type MediaSenderLike } from './send-file-tool.ts';
import type { DeliveryTargetResolver } from '../transport/turn-tracker.ts';

// ---------------------------------------------------------------------------
// 发送目标校验（#105）：显式 target 只能是当前会话的对端
// ---------------------------------------------------------------------------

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
  const dir = tempDir();
  const filePath = join(dir, 'report.txt');
  writeFileSync(filePath, 'x');
  // 路径白名单以文件所属 agent 的工作区为准：这里统一指向 tempDir
  const manager = {
    findByAgent: (agent: DshAgent) => (agent === ownAgent && own !== undefined ? { replyTarget: own } : undefined),
    findBySessionId: () => undefined,
    workspacePathForPeer: () => dir,
  } as unknown as SessionManager;
  let registered: RegisteredTool | undefined;
  const tools = {
    register(definition: unknown) {
      registered = definition as RegisteredTool;
    },
  };
  const ctx = { get: (name: string) => (name === 'tools' ? tools : undefined) } as unknown as Parameters<typeof registerSendFileTool>[0];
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

// ---------------------------------------------------------------------------
// 路径白名单：跟随文件所属 agent 的工作区（per-peer），而非注册时固定的 cwd
// ---------------------------------------------------------------------------

const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const TARGET = 'c2c:u';
/** 发起文件发送的 agent：经 manager.findByAgent 定位到其所在会话 */
const OWN_AGENT = { id: 'session-own' };

interface ToolDefinition {
  execute(
    args: { file_path: string; target?: string },
    exec: { signal: AbortSignal; agent?: unknown },
  ): Promise<Record<string, unknown>>;
}

function createMediaBot(): MediaSenderLike {
  return {
    sendImage: vi.fn().mockResolvedValue({ upload: { file_uuid: 'u1' } }),
    sendVideo: vi.fn().mockResolvedValue({ upload: { file_uuid: 'u2' } }),
    sendVoice: vi.fn().mockResolvedValue({ upload: { file_uuid: 'u3' } }),
    sendFile: vi.fn().mockResolvedValue({ upload: { file_uuid: 'u4' }, message: { id: 'm1' } }),
  };
}

function createConfig(cwd: string): ImQQBotConfig {
  return {
    cwd,
    sendFile: { restrictPaths: true, extraRoots: [], sendPresentedFiles: true, maxFiles: 4 },
  } as unknown as ImQQBotConfig;
}

/**
 * 注册工具。owner 是文件所属 agent 的会话记录：peerId 决定路径白名单，
 * replyTarget 决定显式 target 的合法取值（#105：只能是当前会话的对端）。
 */
function createHarness(
  defaultCwd: string,
  currentWorkspace: () => string,
  owner: { scope: 'c2c' | 'group'; peerId: string } = { scope: 'c2c', peerId: 'u' },
) {
  const register = vi.fn();
  const ctx = {
    get: vi.fn().mockReturnValue({ register }),
  } as unknown as Parameters<typeof registerSendFileTool>[0];
  const workspacePathForPeer = vi.fn((_scope: string, _peerId: string) => currentWorkspace());
  const sourceRecord = { ...owner, replyTarget: { scope: owner.scope, targetId: owner.peerId } };
  const manager = {
    findByAgent: vi.fn(() => sourceRecord),
    findBySessionId: vi.fn(() => sourceRecord),
    workspacePathForPeer,
  } as unknown as Parameters<typeof registerSendFileTool>[2];
  const mediaBot = createMediaBot();

  registerSendFileTool(ctx, mediaBot, manager, createConfig(defaultCwd), logger);

  expect(register).toHaveBeenCalledTimes(1);
  const definition = register.mock.calls[0][0] as ToolDefinition;
  return { definition, mediaBot, workspacePathForPeer };
}

/** 以文件所属 agent 身份执行；显式 target 默认指向该 agent 所在会话的对端 */
function execute(definition: ToolDefinition, filePath: string, target: string = TARGET) {
  return definition.execute(
    { file_path: filePath, target },
    { signal: new AbortController().signal, agent: OWN_AGENT },
  );
}

describe('qqbot_send_file peer workspace paths', () => {
  it('切换到工作区 B 后允许 B 内绝对路径并按 B 解析相对路径', async () => {
    const workspaceA = await mkdtemp(join(tmpdir(), 'dsh-qqbot-send-a-'));
    const workspaceB = await mkdtemp(join(tmpdir(), 'dsh-qqbot-send-b-'));
    const absoluteB = join(workspaceB, 'absolute.txt');
    const relativeB = join(workspaceB, 'relative.txt');
    await Promise.all([writeFile(absoluteB, 'b'), writeFile(relativeB, 'r')]);

    let currentWorkspace = workspaceA;
    const { definition, mediaBot, workspacePathForPeer } = createHarness(
      workspaceA, () => currentWorkspace,
    );
    expect(workspacePathForPeer).not.toHaveBeenCalled(); // 注册时不固定 cwd
    currentWorkspace = workspaceB;

    await execute(definition, absoluteB);
    await execute(definition, 'relative.txt');

    expect(workspacePathForPeer).toHaveBeenCalledWith('c2c', 'u');
    expect(mediaBot.sendFile).toHaveBeenCalledTimes(2);
    expect(mediaBot.sendFile).toHaveBeenNthCalledWith(
      1, { scope: 'c2c', targetId: 'u' }, { localPath: absoluteB }, { fileName: 'absolute.txt' },
    );
    expect(mediaBot.sendFile).toHaveBeenNthCalledWith(
      2, { scope: 'c2c', targetId: 'u' }, { localPath: relativeB }, { fileName: 'relative.txt' },
    );
  });

  it('显式 target 等于当前对端时，路径按文件所属 agent 的工作区而非默认 cwd 校验', async () => {
    const workspaceA = await mkdtemp(join(tmpdir(), 'dsh-qqbot-send-a-')); // config.cwd，不含源文件
    const sourceWorkspace = await mkdtemp(join(tmpdir(), 'dsh-qqbot-send-source-'));
    const sourceFile = join(sourceWorkspace, 'source.txt');
    await writeFile(sourceFile, 'source');
    const { definition, mediaBot, workspacePathForPeer } = createHarness(
      workspaceA,
      () => workspaceA,
      { scope: 'c2c', peerId: 'source-peer' },
    );
    workspacePathForPeer.mockImplementation((scope: string, peerId: string) =>
      peerId === 'source-peer' ? sourceWorkspace : workspaceA,
    );

    await execute(definition, sourceFile, 'c2c:source-peer');

    expect(workspacePathForPeer).toHaveBeenCalledWith('c2c', 'source-peer');
    expect(mediaBot.sendFile).toHaveBeenCalledWith(
      { scope: 'c2c', targetId: 'source-peer' },
      { localPath: sourceFile },
      { fileName: 'source.txt' },
    );
  });

  it('切换后默认目录 A 不再放行，其它越界路径仍拒绝', async () => {
    const workspaceA = await mkdtemp(join(tmpdir(), 'dsh-qqbot-send-a-'));
    const workspaceB = await mkdtemp(join(tmpdir(), 'dsh-qqbot-send-b-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'dsh-qqbot-send-out-'));
    const defaultFile = join(workspaceA, 'default.txt');
    const outside = join(outsideDir, 'outside.txt');
    await Promise.all([writeFile(defaultFile, 'a'), writeFile(outside, 'x')]);
    const { definition, mediaBot } = createHarness(workspaceA, () => workspaceB);

    await expect(execute(definition, defaultFile)).rejects.toThrow('不在允许的目录内');
    await expect(execute(definition, outside)).rejects.toThrow('不在允许的目录内');
    expect(mediaBot.sendFile).not.toHaveBeenCalled();
  });
});
