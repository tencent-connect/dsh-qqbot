/**
 * 会话闲置超时 `sessionIdleTimeout`（毫秒）在设置页可编辑的取值范围。
 *
 * `<=0` 表示不回收；设置页的开关关闭时只提交 `0`。
 * 上限 365 天：防止把分钟数等误填成过大的值，也避免超时比较失去意义。
 */
export const MAX_SESSION_IDLE_TIMEOUT_MS = 365 * 24 * 60 * 60 * 1000;
/**
 * 取值校验：有限、非负且不超过上限。
 * 服务端 configSet 校验使用；设置页草稿对已保存配置放宽为「有限数字」（见 config-form-state.ts）。
 */
export function isSessionIdleTimeoutMs(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_SESSION_IDLE_TIMEOUT_MS;
}
//# sourceMappingURL=session-idle-timeout.js.map