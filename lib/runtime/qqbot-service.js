const SCOPES = new Set(['c2c', 'group']);
/**
 * 目标在边界处校验。返回值只带 `scope` / `targetId`，调用方即使传进带
 * `msgId` 的旧回复目标，也不会把被动回复窗口带进主动发送。
 */
function assertTarget(target) {
    if (target === null || typeof target !== 'object' || Array.isArray(target)) {
        throw new TypeError('qqbot: target must be an object');
    }
    const { scope, targetId } = target;
    if (typeof scope !== 'string' || !SCOPES.has(scope)) {
        throw new TypeError('qqbot: target.scope must be "c2c" or "group"');
    }
    if (typeof targetId !== 'string' || targetId === '') {
        throw new TypeError('qqbot: target.targetId must be a non-empty string');
    }
    return { scope: scope, targetId };
}
/** 组装服务对象；调用方通常只把结果交给 `ctx.provide`。 */
export function createQQBotService(deps) {
    const service = {
        contractVersion: 1,
        botId: deps.appId,
        describe(sessionId) {
            if (typeof sessionId !== 'string' || sessionId === '')
                return null;
            try {
                const address = deps.addressOf(sessionId);
                return address === undefined || address === null ? null : assertTarget(address);
            }
            catch {
                // 反查是尽力而为：会话已归档、prefs 损坏都不该把调用方打崩。
                return null;
            }
        },
        async send(target, text) {
            const address = assertTarget(target);
            if (typeof text !== 'string' || text === '') {
                throw new TypeError('qqbot: text must be a non-empty string');
            }
            await deps.sendMarkdown(address, text);
        },
    };
    return Object.freeze(service);
}
//# sourceMappingURL=qqbot-service.js.map