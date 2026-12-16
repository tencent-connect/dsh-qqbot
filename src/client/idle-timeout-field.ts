/**
 * 闲置回收字段 — 开关 + 时长下拉 + 悬浮说明。
 *
 * 配置值 sessionIdleTimeout 以毫秒保存，`<=0` 表示不回收；设置页用开关表达「是否回收」，
 * 打开后从预设时长中选择。说明入口沿用宿主设置表单的写法：标签后的信息图标按钮
 * （宿主 IconInfoOutlineRegular），文字放在宿主 Tooltip 的悬浮气泡里（触屏点按也可打开）。
 */
import { createElement, useEffect, useRef, type ChangeEvent, type ReactNode } from 'react';
import { IconChevronDownOutlineRegular, IconInfoOutlineRegular, Switch, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives';
import { DEFAULT_IDLE_TIMEOUT_MS, idleTimeoutOptions } from './config-form-state.ts';

const HELP_TEXT = '默认关闭，会话会一直保留。\n开启后，长时间没有新消息的会话会被自动收起，以减少内存占用。收起后，它会从 DSH 的会话列表中消失，收到新消息时自动恢复；尚未处理的提问和审批会一并取消。';

export interface IdleTimeoutFieldProps {
  id: string;
  /** 当前配置值（毫秒）；`<=0` 表示不回收 */
  valueMs: number;
  disabled?: boolean;
  onChange: (ms: number) => void;
}

export function IdleTimeoutField({ id, valueMs, disabled = false, onChange }: IdleTimeoutFieldProps): ReactNode {
  const enabled = valueMs > 0;
  // 记住最近一次开启时的时长：关掉再打开时沿用，而不是每次回到初始值
  const lastEnabledMs = useRef(enabled ? valueMs : DEFAULT_IDLE_TIMEOUT_MS);
  useEffect(() => {
    if (enabled) lastEnabledMs.current = valueMs;
  }, [enabled, valueMs]);

  return createElement('div', { className: 'imqb-cfg-field' },
    createElement('div', { className: 'imqb-cfg-head' },
      // 与宿主设置表单一致：说明按钮紧跟标签文字
      createElement('span', { className: 'imqb-cfg-labelGroup' },
        createElement('span', { className: 'imqb-cfg-label' }, '回收闲置会话'),
        // Tooltip 要求必须有锚点元素，按宿主签名通过 children 传入
        createElement(Tooltip, { label: HELP_TEXT, side: 'top', portal: true, openOnClick: true, maxWidth: 280,
          children: createElement('button', { type: 'button', className: 'imqb-cfg-helpButton',
            'aria-label': '回收闲置会话说明', disabled }, createElement(IconInfoOutlineRegular, { size: 12 })) })),
      createElement(Switch, { label: '回收闲置会话', checked: enabled, disabled,
        onChange: () => onChange(enabled ? 0 : lastEnabledMs.current) }),
    ),
    enabled ? createElement('div', { className: 'imqb-cfg-inline' },
      createElement('label', { className: 'imqb-cfg-inlineLabel', htmlFor: id }, '闲置时长'),
      // 去掉原生外观后箭头由宿主图标绘制，颜色跟随主题
      createElement('span', { className: 'imqb-cfg-selectWrap' },
        createElement('select', { id, className: 'imqb-cfg-select', value: valueMs, disabled,
          onChange: (event: ChangeEvent<HTMLSelectElement>) => onChange(Number(event.target.value)) },
          ...idleTimeoutOptions(valueMs).map((option) => createElement('option', { key: option.value, value: option.value }, option.label))),
        createElement(IconChevronDownOutlineRegular, { size: 12, className: 'imqb-cfg-selectChevron' })),
    ) : null,
  );
}
