/**
 * 端内绑定协议 —— 宿主路由与客户端面板的共享契约
 *
 * 类型唯一事实源：宿主（setup/bind-routes.ts 的 RPC 处理器）与浏览器
 * （client/bind-page.ts）各自 import，杜绝两端协议漂移。
 * 传输走宿主 Connection 通道（shared/rpc-protocol.ts 的端点与方法名）。
 * 本模块必须保持纯类型 + 纯常量（零 node 依赖、零副作用）：
 * 客户端 tsdown 构建会将其内联进 bundle。
 */

/**
 * 机器人网关（QQ WebSocket）连接状态。
 * - connecting：首次连接 / 重新 IDENTIFY（含自动重连等待与握手）
 * - resuming：断线后 RESUME 恢复会话中
 * - connected：READY 或 RESUMED
 * - disconnected：启动失败或放弃重连（SDK 默认重连次数不限，只有致命关闭码才会到这里）
 */
export type BotConnectionState = 'connecting' | 'resuming' | 'connected' | 'disconnected';

/** 网关连接详情：状态之外，把「重试了几次、为什么、要做什么」一并交给设置页 */
export interface BotConnectionInfo {
  state: BotConnectionState;
  /**
   * 当前这段状态的起点（epoch ms）：在线时是本次连上的时间，
   * 异常时是自上次在线以来的起点（connecting ⇄ resuming 之间不变）。
   */
  since: number;
  /** 最近一次心跳 ACK 延迟（毫秒）；未连接或尚未收到 ACK 时不带 */
  ping?: number;
  /** 自上次在线以来发起的重连次数；只在异常状态下、且至少发起过一次时带 */
  attempts?: number;
  /** 断连或启动失败的原因（服务端已转成用户可读文案） */
  reason?: string;
  /** 需要用户处理的动作：rebind = 凭据失效，解绑后重新扫码 */
  action?: 'rebind';
}

/** 线上协议（RPC 方法返回的序列化形态） */
export type BindStateWire =
  | { phase: 'starting' }
  | { phase: 'waiting'; url: string; qrSvg?: string; issuedAt: number }
  | { phase: 'saving' }
  | { phase: 'failed'; reason: string }
  | {
    phase: 'bound';
    appId: string;
    /** 网关连接详情；未提供时不展示（兼容旧服务端 / 非运行时 fiber） */
    connection?: BotConnectionInfo;
  };

/** manual / unbind 操作的统一响应值 */
export interface BindActionResponse {
  ok: boolean;
  message?: string;
  error?: string;
}
