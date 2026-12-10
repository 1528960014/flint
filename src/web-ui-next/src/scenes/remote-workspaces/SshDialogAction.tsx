import { useLayoutEffect, useRef, useState } from 'react';
import { clearCredentials, control, safePath, SshFieldIssue } from './SshFormModel';
import type { SshDialogProps } from './SshDialogInputs';

const failed = {
  save: '未确认配置已保存。请检查连接列表后再试。',
  test: '连接测试未完成。请检查端点和宿主是否支持所选认证方式。',
  auth: '重新认证未得到确认。请检查凭据后再试。',
  hosts: '无法读取宿主的 SSH config，请重试或手动填写。',
  docker: '无法从所选宿主读取容器列表，也可手动输入容器名称。',
  wsl: '无法读取宿主的 WSL 发行版，请重试。',
  path: '没有取得有效的密钥文件路径，可手动填写。',
};
type Operation = keyof typeof failed;

/** A single flight per open dialog. Aborting stops delivery, not a host write
 * already in flight; this is why save/auth cannot be dismissed as "cancelled". */
export function useSshDialogAction(onClose: () => void, picker?: SshDialogProps['onPickKeyPath'], onPathChanged?: () => void) {
  const formRef = useRef<HTMLFormElement>(null);
  const flight = useRef<{ op: Operation; controller: AbortController } | null>(null);
  const [busy, setBusy] = useState<Operation | null>(null);
  const [issue, setIssue] = useState<SshFieldIssue | null>(null);
  useLayoutEffect(() => () => { flight.current?.controller.abort(); }, []);
  useLayoutEffect(() => {
    if (!busy && issue?.field) control(formRef.current, issue.field)?.focus();
  }, [issue, busy]);

  async function run<T>(op: Operation, request: (signal: AbortSignal) => Promise<T>, accept: (value: T) => void) {
    if (flight.current) return;
    const controller = new AbortController();
    flight.current = { op, controller };
    setIssue(null);
    setBusy(op);
    try {
      const result = await request(controller.signal);
      if (!controller.signal.aborted) accept(result);
    } catch (cause) {
      if (!controller.signal.aborted) setIssue(cause instanceof SshFieldIssue ? cause : new SshFieldIssue('', failed[op]));
    } finally {
      if (!controller.signal.aborted) { flight.current = null; setBusy(null); }
    }
  }
  function canClose() { return flight.current?.op !== 'save' && flight.current?.op !== 'auth'; }
  function close() {
    if (!canClose()) return;
    flight.current?.controller.abort();
    flight.current = null;
    setBusy(null);
    clearCredentials(formRef.current);
    onClose();
  }
  const pick = picker && ((kind: Parameters<typeof picker>[0], field: string) => {
    void run('path', signal => picker(kind, signal), path => {
      if (path === null) return;
      if (!path.trim() || !safePath(path)) throw new SshFieldIssue(field, failed.path);
      const el = control(formRef.current, field);
      if (el && el.value !== path) {
        el.value = path;
        onPathChanged?.();
      }
    });
  });
  return { formRef, busy, issue, resetIssue: () => setIssue(null), run, close, canClose, pick };
}

export type SshDialogAction = ReturnType<typeof useSshDialogAction>;
