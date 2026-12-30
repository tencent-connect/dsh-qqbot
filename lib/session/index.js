/**
 * 会话管理层
 *
 * 管理 QQ peer → dsh Agent 的映射和生命周期。
 */
export { SessionManager } from "./session-manager.js";
export { IdleEvictor } from "./idle-evictor.js";
export { SessionArchivedError, classifySessionError } from "./errors.js";
export { qqChannelOf, registerQqChannelProjection, } from "./channel-declaration.js";
//# sourceMappingURL=index.js.map