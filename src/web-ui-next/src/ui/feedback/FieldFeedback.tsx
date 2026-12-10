import { CircleAlert } from 'lucide-react';
import { useId, type AriaAttributes, type ReactNode } from 'react';
import { cn } from '../primitives/cn';
import { BusyMark } from './BusyMark';

type FieldState = Pick<AriaAttributes, 'aria-invalid' | 'aria-busy' | 'aria-describedby'>;
export interface FieldFeedbackProps {
  children: (state: FieldState) => ReactNode;
  error?: string | null;
  /** Pass a boolean throughout validation to reserve the inline indicator track. */
  loading?: boolean;
  loadingLabel?: string;
  describedBy?: string;
  className?: string;
}

/** Host-owned validation. A pending validation must not disable text selection
 * or reset an uncontrolled value. The caller locks write actions if needed. */
export function FieldFeedback({ children, error, loading, loadingLabel = '正在校验…', describedBy, className }: FieldFeedbackProps) {
  const id = useId();
  const description = [describedBy, error || loading ? id : null].filter(Boolean).join(' ') || undefined;
  return <div data-slot="field-feedback" className={cn('grid min-w-0 gap-1', className)}>
    <div data-slot="field-control" className="flex min-w-0 items-center gap-2">
      {children({ 'aria-invalid': error ? true : undefined, 'aria-busy': loading || undefined, 'aria-describedby': description })}
      {loading !== undefined && <span data-slot="field-indicator" aria-hidden className="grid size-4 shrink-0 place-items-center text-text-muted">
        {loading && <BusyMark />}
      </span>}
    </div>
    {error ? <p id={id} data-slot="field-error" role="alert" className="flex items-start gap-1.5 text-xs text-danger">
      <CircleAlert aria-hidden className="flint-error-mark mt-px size-3.5 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{error}</span>
    </p> : loading ? <span id={id} role="status" className="sr-only">{loadingLabel}</span> : null}
  </div>;
}
