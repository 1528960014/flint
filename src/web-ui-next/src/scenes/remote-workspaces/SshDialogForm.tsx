import { createContext, useContext, useId, useRef, type ReactNode } from 'react';
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle, Input, NativeSelect,
  type InputProps, type NativeSelectProps } from '@/ui/primitives';
import type { SshDialogAction } from './SshDialogAction';
import type { SshDialogProps } from './SshDialogInputs';
import { control } from './SshFormModel';

const InvalidField = createContext<{ name?: string; id: string }>({ id: '' });
function useErrorFor(name: string) {
  const error = useContext(InvalidField);
  return error.name === name ? { 'aria-invalid': true, 'aria-describedby': error.id } as const : {};
}

export type SshInputProps = InputProps & { name: string; label: string };
export function SshInput({ name, label, ...props }: SshInputProps) {
  const error = useErrorFor(name);
  return <label data-slot="ssh-input-field" className="grid min-w-0 gap-1 text-sm">
    <span>{label}</span>
    <Input name={name} autoComplete="off" spellCheck={false} {...props} invalid={error['aria-invalid']} {...error} />
  </label>;
}
export type SshChoiceProps = NativeSelectProps & { name: string; label: string };
export function SshChoice({ name, label, ...props }: SshChoiceProps) {
  const error = useErrorFor(name);
  return <label data-slot="ssh-choice-field" className="grid min-w-0 gap-1 text-sm">
    <span>{label}</span><NativeSelect name={name} className="w-full" {...props} {...error} />
  </label>;
}

/** Keep the native value out of React props/HTML attributes and erase even
 * detached controls (external close, endpoint change, auth-method change). */
const credentialRef = (node: HTMLInputElement | null) => {
  if (node) return () => { node.value = ''; };
};
export function SshSecret({ name, label }: { name: string; label: string }) {
  return <SshInput name={name} label={label} ref={credentialRef} type="password" autoCapitalize="none" />;
}

const progress: Record<NonNullable<SshDialogAction['busy']>, string> = {
  save: '正在保存配置…', auth: '正在重新认证…', test: '正在测试连接…', hosts: '正在读取 SSH config…',
  docker: '正在读取容器列表…', wsl: '正在读取发行版…', path: '正在选择路径…',
};
export interface SshDialogFormProps {
  action: SshDialogAction;
  title: string;
  description: string;
  initialField: string;
  returnFocusRef?: SshDialogProps['returnFocusRef'];
  onChange?: (name: string) => void;
  onSubmit: () => void;
  submitLabel: string;
  submitDisabled?: boolean;
  actions?: ReactNode;
  children: ReactNode;
}
export function SshDialogForm({ action, title, description, initialField, returnFocusRef, onChange,
  onSubmit, submitLabel, submitDisabled, actions, children }: SshDialogFormProps) {
  const errorId = useId();
  const composing = useRef(false);
  return <Dialog open onOpenChange={open => { if (!open) action.close(); }} canClose={action.canClose}>
    <DialogContent className="space-y-4 p-4 sm:p-6"
      initialFocus={() => control(action.formRef.current, initialField) ?? true} finalFocus={returnFocusRef}>
      <DialogTitle>{title}</DialogTitle>
      <DialogDescription>{description}</DialogDescription>
      <form ref={action.formRef} data-slot="ssh-dialog-form" autoComplete="off" noValidate className="space-y-4"
        onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
        onKeyDownCapture={e => {
          if ((e.key === 'Enter' || e.key === 'Escape') &&
              (composing.current || e.nativeEvent.isComposing || e.keyCode === 229)) {
            e.preventDefault(); e.stopPropagation();
          }
        }}
        onSubmit={e => { e.preventDefault(); if (!composing.current && !action.busy && !submitDisabled) onSubmit(); }}
        onChange={e => {
          action.resetIssue();
          const el = e.target;
          if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement) onChange?.(el.name);
        }}>
        <InvalidField.Provider value={{ id: errorId, name: action.issue?.field }}>
          <fieldset className="grid min-w-0 gap-3" disabled={!!action.busy}>{children}</fieldset>
        </InvalidField.Provider>
        {action.issue && <p role="alert" id={errorId} className="text-sm text-danger">{action.issue.message}</p>}
        {action.busy && <p role="status" className="text-sm text-text-muted">{progress[action.busy]}</p>}
        <div data-slot="ssh-dialog-actions" className="flex flex-wrap justify-end gap-2">
          <Button disabled={!action.canClose()} onClick={action.close}>取消</Button>
          {actions}
          <Button type="submit" variant="primary" disabled={!!action.busy || submitDisabled}>{submitLabel}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}
