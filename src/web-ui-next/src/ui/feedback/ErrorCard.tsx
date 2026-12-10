import { AlertCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import { Card } from '../primitives/Card';
import { cn } from '../primitives/cn';
import './feedback.css';

const copy = {
  generic: { title: '操作未完成', hint: undefined },
  connection: { title: '暂时无法连接服务', hint: '请检查网络和服务状态，恢复连接后再试。' },
  permission: { title: '没有访问权限', hint: '请确认当前账号有权访问此资源。' },
};
export interface ErrorCardProps {
  title?: string;
  kind?: keyof typeof copy;
  detail?: string;
  action?: ReactNode;
  className?: string;
}

export function ErrorCard({ title, kind = 'generic', detail, action, className }: ErrorCardProps) {
  const message = copy[kind];
  return <Card variant="outlined" data-slot="error-card" className={cn(
    'flex min-w-0 flex-wrap items-start gap-3 border-danger/35 bg-danger/5 px-4 py-3 text-text', className)}>
    <AlertCircle aria-hidden className="flint-error-mark mt-0.5 size-4 shrink-0 text-danger" />
    <div role="alert" className="min-w-0 flex-[1_1_12rem] space-y-1 [overflow-wrap:anywhere]">
      <h3 className="text-sm font-semibold">{title ?? message.title}</h3>
      {detail && <p className="select-text whitespace-pre-wrap text-xs leading-relaxed text-text-muted">{detail}</p>}
      {message.hint && <p className="text-xs leading-relaxed text-text-muted">{message.hint}</p>}
    </div>
    {action && <div data-slot="error-card-action" className="flex max-w-full flex-wrap gap-2">{action}</div>}
  </Card>;
}
