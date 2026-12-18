import { getScopePeer, sendMarkdownChunked } from "../shared/index.js";
import { renderCmdInput } from "./cmd-input.js";
const USAGE = '用法: /model provider/model [推理强度]\n示例: /model deepseek-official/deepseek-v4-flash high';
/**
 * 按提供方分组模型列表。同名模型可能由多个提供方同时提供，只有分组展示才能看出区别。
 * 顺序沿用宿主给出的顺序。
 */
function groupByProvider(models) {
    const groups = new Map();
    for (const entry of models) {
        const group = groups.get(entry.provider) ?? { provider: entry.provider, models: [] };
        if (entry.providerName !== undefined)
            group.name = entry.providerName;
        group.models.push(entry);
        groups.set(entry.provider, group);
    }
    return [...groups.values()];
}
/** 提供方标题：有显示名称时写成「名称 (id)」，否则只写 id */
function providerTitle(group) {
    return group.name === undefined ? group.provider : `${group.name} (${group.provider})`;
}
/** 路由的展示文字：提供方/模型，带推理强度时一并标出 */
function routeText(route) {
    return `${route.provider}/${route.model}${route.reasoningEffort === undefined ? '' : `，推理强度 ${route.reasoningEffort}`}`;
}
/** 按实际切换结果如实回复：偏好总已保存，区别在于新模型是否已对当前会话生效 */
function switchedMessage(route, outcome) {
    switch (outcome.kind) {
        case 'in-place':
            return `✅ 模型已切换: ${routeText(route)}\n对下一条消息生效，对话上下文保留。`;
        case 'fork':
            return `✅ 模型已切换: ${routeText(route)}\n会话已重建以应用新模型，历史已保留；进行中的任务已被中止。`;
        case 'reset':
            return `✅ 模型偏好已保存: ${routeText(route)}\n当前会话已重置，下一条消息会新建会话并使用新模型。`;
        case 'deferred':
            return `✅ 模型偏好已保存: ${routeText(route)}\n当前没有进行中的会话，下一条消息起使用新模型。`;
        case 'unrecorded':
            return `⚠️ 模型偏好已保存: ${routeText(route)}\n但新模型未能写入当前会话，接下来可能仍使用旧模型；重启插件后生效。`;
    }
}
export function modelCommand({ manager, config }) {
    return {
        name: 'model',
        category: 'agent',
        scope: 'all',
        description: '查看或切换模型（用法: /model [provider/model [推理强度]]）',
        handler: async (cmdCtx) => {
            const { scope, peerId } = getScopePeer(cmdCtx);
            const args = (cmdCtx.command?.raw ?? '').trim();
            // 无参数：显示当前模型、推理强度 + 可用模型列表（可点击）
            if (!args) {
                const current = manager.getEffectiveModel(scope, peerId);
                const models = await manager.listAvailableModels();
                // 当前模型展示：优先用别名（name），找不到别名时回退到 provider/model id
                let currentDisplay = '宿主默认配置';
                if (current) {
                    const matched = models.find((m) => m.provider === current.provider && m.id === current.model);
                    currentDisplay = `${matched?.name ?? current.model} (${current.provider})`;
                }
                const lines = [
                    '### 🤖 模型配置',
                    '',
                    `**当前模型:** ${currentDisplay}`,
                ];
                // 推理强度：只有当前模型支持调节时才展示，并提供可点击的切换项
                if (current !== undefined) {
                    const info = await manager.listReasoningEfforts(current);
                    if (info !== undefined && info.efforts.length > 0) {
                        const effortId = current.reasoningEffort ?? info.defaultEffort;
                        const effortName = effortId === undefined
                            ? '模型默认'
                            : info.efforts.find((entry) => entry.id === effortId)?.name ?? effortId;
                        const modelPath = `${current.provider}/${current.model}`;
                        lines.push(`**推理强度:** ${effortName}`);
                        lines.push('', '**可切换的推理强度（点击切换）:**');
                        for (const entry of info.efforts) {
                            lines.push(renderCmdInput(`/model ${modelPath} ${entry.id}`, `/model ${entry.name}`));
                        }
                    }
                }
                if (models.length > 0) {
                    lines.push('', '**可用模型（点击切换）:**');
                    for (const group of groupByProvider(models)) {
                        lines.push('', `**${providerTitle(group)}**`);
                        for (const m of group.models) {
                            const modelPath = `${m.provider}/${m.id}`;
                            lines.push(renderCmdInput(`/model ${modelPath}`, `/model ${m.name ?? modelPath}`));
                        }
                    }
                }
                lines.push('', '手动指定: `/model provider/model [推理强度]`');
                await sendMarkdownChunked(cmdCtx, lines.join('\n'), config.textChunkLimit);
                return { kind: 'noop' };
            }
            // 解析 [provider/model] [推理强度]
            const [target, effortArg, ...extra] = args.split(/\s+/);
            if (target === undefined || extra.length > 0)
                return USAGE;
            let provider;
            let model;
            if (target.includes('/')) {
                const parts = target.split('/');
                provider = parts[0] ?? '';
                model = parts.slice(1).join('/');
            }
            else {
                // 仅指定 model 名，provider 从当前路由继承
                const current = manager.getEffectiveModel(scope, peerId);
                provider = current?.provider ?? 'deepseek-official';
                model = target;
            }
            if (!provider || !model)
                return USAGE;
            const base = { provider, model };
            const route = effortArg === undefined ? base : { ...base, reasoningEffort: effortArg };
            // 与宿主桌面端一致：切换前校验，避免把不可用的选择写进会话记录（之后每一轮都会失败）
            const models = await manager.listAvailableModels();
            if (models.length > 0 && !models.some((m) => m.provider === provider && m.id === model)) {
                return `⚠️ 模型不可用: ${provider}/${model}，未切换。\n用 /model 查看可用模型列表。`;
            }
            if (route.reasoningEffort !== undefined) {
                const info = await manager.listReasoningEfforts(base);
                if (info === undefined) {
                    return `⚠️ 无法确认 ${provider}/${model} 支持哪些推理强度，未切换。\n可以不带推理强度重试: /model ${provider}/${model}`;
                }
                // 推理强度可按 id 或显示名指定，统一归一为 id
                const matched = info.efforts.find((entry) => entry.id === route.reasoningEffort || entry.name === route.reasoningEffort);
                if (matched === undefined) {
                    const supported = info.efforts.length === 0
                        ? '该模型不支持调节推理强度'
                        : `可选: ${info.efforts.map((entry) => entry.id).join(', ')}`;
                    return `⚠️ 推理强度不可用: ${route.reasoningEffort}\n${supported}。`;
                }
                route.reasoningEffort = matched.id;
            }
            let outcome;
            try {
                outcome = await manager.setModelOverride(scope, peerId, route);
            }
            catch (err) {
                return `⚠️ 模型偏好已保存: ${routeText(route)}\n但切换当前会话失败: ${err instanceof Error ? err.message : String(err)}\n重启插件后生效。`;
            }
            return switchedMessage(route, outcome);
        },
    };
}
//# sourceMappingURL=model.js.map