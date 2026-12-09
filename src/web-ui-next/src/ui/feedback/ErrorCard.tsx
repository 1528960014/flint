import { AlertCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../primitives/cn';

export interface ErrorCardProps {
  title: string;
  detail?: string;
  action?: ReactNode;
  className?: string;
}

export function ErrorCard({ title, detail, action, className }: ErrorCardProps) {
  return (
    <div
      role="alert"
      className={cn(
        'flex items-start gap-3 rounded-xl border border-danger/35 bg-danger/10 px-4 py-3 text-text',
        className,
      )}
    >
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="text-sm font-medium text-text">{title}</div>
        {detail ? <p className="text-xs text-text-muted break-words">{detail}</p> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
