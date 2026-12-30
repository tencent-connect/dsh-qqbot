import { decodeButtonData } from "../features/button-utils.js";
/** 平台 INTERACTION_CREATE 的互动类型（仅列出需要回应的两类） */
export const INTERACTION_TYPE = {
    /** 消息按钮回调 */
    BUTTON: 11,
    /** 单聊快捷菜单回调 */
    MENU: 12,
};
/** 回应接口的 code 取值 */
export const INTERACTION_ACK_CODE = {
    /** 成功 */
    OK: 0,
};
/**
 * 判定互动类别：按钮、快捷菜单，或无需回应（null）。
 *
 * 事件缺少 `type`（旧版载荷）时按按钮处理，保持原有行为。
 */
export function classifyInteraction(event) {
    const type = event.type ?? event.data?.type;
    if (type === INTERACTION_TYPE.MENU)
        return 'menu';
    if (type !== undefined && type !== INTERACTION_TYPE.BUTTON)
        return null;
    return 'button';
}
/**
 * 分发按钮点击：按 button_data 路由到问答/审批通道，命中返回 handled=true。
 *
 * 非按钮事件不处理。处理方抛错时带出 error 而不向外抛：此时事件已经回应，
 * 异常只需记录。
 */
export function dispatchInteraction(event, target) {
    if (classifyInteraction(event) !== 'button')
        return { handled: false };
    const raw = event.data?.resolved?.button_data;
    const button = raw ? decodeButtonData(raw) : null;
    if (!button)
        return { handled: false };
    try {
        if (button.t === 'question')
            return { handled: target.questionChannel?.handleInteraction(event) ?? false };
        if (button.t === 'approval')
            return { handled: target.approvalChannel?.handleInteraction(event) ?? false };
    }
    catch (error) {
        return { handled: false, error };
    }
    return { handled: false };
}
/**
 * 互动事件处理流程：先回应，再处理。
 *
 * 平台要求在有效时间内回应，否则客户端一直 loading，所以回应只依赖事件类别、
 * 不依赖处理结果；处理逻辑的耗时与异常都发生在回应之后。回应失败只记日志，
 * 不影响后续处理（客户端最多转圈到超时）。无需回应的类型直接返回。
 */
export async function handleInteractionEvent(event, deps) {
    const { ack, logger, target, fallthrough } = deps;
    const kind = classifyInteraction(event);
    if (kind === null)
        return;
    try {
        await ack(event.id, INTERACTION_ACK_CODE.OK);
    }
    catch (err) {
        logger.warn(`im-qqbot: interaction ack failed id=${event.id} kind=${kind}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (kind === 'menu') {
        // 快捷菜单回调没有 button_data，只带平台侧配置的 feature_id；暂无业务处理，留一条排障线索
        logger.info(`im-qqbot: menu interaction received (not handled) feature=${event.data?.resolved?.feature_id ?? ''}`);
        return;
    }
    const result = dispatchInteraction(event, target);
    if (!result.handled && result.error === undefined)
        fallthrough?.(event);
    if (result.error) {
        logger.error(`im-qqbot: interaction handler failed id=${event.id}: ${formatError(result.error)}`);
    }
}
/** 异常优先输出堆栈，非异常值转字符串 */
function formatError(err) {
    return err instanceof Error ? (err.stack ?? err.message) : String(err);
}
//# sourceMappingURL=interaction-router.js.map