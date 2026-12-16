/**
 * 目录清单字段 — 已添加的目录逐条展示，底部单行输入追加。
 *
 * 相比多行文本框：一条目录一行、可单独移除，不必在长文本里定位；
 * 格式错误在输入处就地提示，不用等到保存才被服务端拒绝。
 *
 * 交互：输入后回车或点「添加」追加；输入框内的回车只做追加，不会触发表单保存。
 * 校验规则与服务端一致（见 config-form-state.ts 的 extraRootError）。
 */
import {
  createElement,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives';
import { addExtraRoot, isBroadRoot } from './config-form-state.ts';

export interface PathListFieldProps {
  id: string;
  label: string;
  values: readonly string[];
  placeholder?: string;
  disabled?: boolean;
  /** 常驻说明（无输入错误时展示） */
  help?: ReactNode;
  /** 列表里存在覆盖面过大的目录（~ 或 /）时的警示，优先于 help */
  broadWarning?: ReactNode;
  onChange: (values: string[]) => void;
}

export function PathListField({
  id,
  label,
  values,
  placeholder = '',
  disabled = false,
  help,
  broadWarning,
  onChange,
}: PathListFieldProps): ReactNode {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const errorId = useId();

  const add = (): void => {
    const value = draft.trim();
    // 空输入交给表单：不追加也不报错
    if (value === '') return;
    const next = addExtraRoot(values, value);
    if (next.error !== null) {
      setError(next.error);
      return;
    }
    onChange(next.roots);
    setDraft('');
    setError(null);
    // 连续添加时焦点留在输入框
    inputRef.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter') return;
    // 清单内回车只做追加，不能触发表单保存
    event.preventDefault();
    add();
  };

  const hasBroad = values.some(isBroadRoot);
  return createElement('div', { className: 'imqb-cfg-field' },
    createElement('label', { className: 'imqb-cfg-label', htmlFor: id }, label),
    values.length === 0 ? null : createElement('ul', { className: 'imqb-list', 'aria-label': label },
      values.map((path) => createElement('li', { className: 'imqb-listItem', key: path },
        createElement('code', { className: 'imqb-listItemPath', title: path }, path),
        createElement(Button, {
          variant: 'ghost', size: 'sm', type: 'button', disabled, className: 'imqb-listRemove',
          'aria-label': `移除目录 ${path}`, title: '移除',
          onClick: () => { onChange(values.filter((entry) => entry !== path)); setError(null); },
        }, '移除'))),
    ),
    createElement('div', { className: 'imqb-listAdd' },
      createElement(Input, {
        ref: inputRef,
        id,
        value: draft,
        placeholder,
        disabled,
        className: 'imqb-listInput',
        autoComplete: 'off',
        spellCheck: false,
        'aria-invalid': error === null ? undefined : true,
        'aria-describedby': error === null ? undefined : errorId,
        onChange: (event: { target: { value: string } }) => {
          setDraft(event.target.value);
          if (error !== null) setError(null);
        },
        onKeyDown,
      }),
      createElement(Button, {
        variant: 'outline', size: 'sm', type: 'button', disabled: disabled || draft.trim() === '',
        onClick: add,
      }, '添加'),
    ),
    error === null ? null : createElement('p', { className: 'imqb-listError', id: errorId, role: 'alert' }, error),
    hasBroad && broadWarning !== undefined
      ? createElement('p', { className: 'imqb-cfg-hint imqb-listWarning', role: 'alert' }, broadWarning)
      : help === undefined ? null : createElement('p', { className: 'imqb-cfg-hint' }, help),
  );
}
