import { Toast as Base } from '@base-ui/react/toast';
import { MotionProvider } from '../motion/MotionProvider';
import { ToastFace } from './Toast.motion';
import { X } from 'lucide-react';
import { useLayoutEffect, useRef, type ComponentPropsWithRef, type ReactNode } from 'react';
import type { Tone } from './Badge';
import { cn } from './cn';
import { partClass } from './styles';

export interface ToastNotice {
  id: string;
  title: string;
  description?: string;
  tone?: Tone;
  priority?: 'low' | 'high';
  /** Zero means persistent (also use when the upstream owner times dismissal). */
  timeoutMs?: number;
  action?: { label: string; onClick: () => void };
}
export interface ToastProviderProps {
  notices: readonly ToastNotice[];
  onDismiss: (id: string) => void;
  limit?: number;
  timeoutMs?: number;
  children?: ReactNode;
}
type ToastData = { notice: ToastNotice };
type Entry = { notice: ToastNotice; timeout: number; dismissed: boolean };

function sameNotice(a: ToastNotice, b: ToastNotice) {
  return a.title === b.title && a.description === b.description && a.priority === b.priority &&
    a.tone === b.tone && a.action?.label === b.action?.label && a.action?.onClick === b.action?.onClick;
}

/** Reconcile external identities into Base; never install another timer,
 * live region or keyboard listener for the same notification. */
function NoticeBridge({ notices, onDismiss, timeoutMs = 5000 }: ToastProviderProps) {
  const { add, update, close } = Base.useToastManager<ToastData>();
  const seen = useRef(new Map<string, Entry>());
  const dismiss = useRef(onDismiss);
  useLayoutEffect(() => {
    dismiss.current = onDismiss;
    const next = new Map(notices.map(notice => [notice.id, notice]));
    for (const id of seen.current.keys()) {
      if (!next.has(id)) {
        seen.current.delete(id); // The owner removed it; don't echo a dismissal.
        close(id);
      }
    }
    for (const [id, notice] of next) {
      const persistent = notice.action || notice.priority === 'high' || notice.tone === 'danger' || notice.tone === 'warning';
      const timeout = Math.max(0, notice.timeoutMs ?? (persistent ? 0 : timeoutMs));
      const old = seen.current.get(id);
      if (old?.dismissed || (old && sameNotice(old.notice, notice) && old.timeout === timeout)) continue;
      const entry = { notice, timeout, dismissed: false };
      seen.current.set(id, entry);
      const content = { title: notice.title, description: notice.description, type: notice.tone,
        priority: notice.priority ?? 'low', data: { notice } } as const;
      if (old) {
        // Including timeout resets Base's clock, even if the number is unchanged.
        update(id, old.timeout === timeout ? content : { ...content, timeout });
      } else {
        add({ id, ...content, timeout, onClose: () => {
          const current = seen.current.get(id);
          if (!current || current.dismissed) return;
          current.dismissed = true;
          dismiss.current(id);
        } });
      }
    }
  }, [notices, timeoutMs, onDismiss, add, update, close]);
  return null;
}

export function ToastProvider({ children, limit = 3, timeoutMs = 5000, ...props }: ToastProviderProps) {
  return <MotionProvider features="max"><Base.Provider limit={limit} timeout={timeoutMs}>
    <NoticeBridge {...props} timeoutMs={timeoutMs} />{children}
  </Base.Provider></MotionProvider>;
}

const tones: Record<Tone, string> = {
  neutral: 'border-s-border-strong', accent: 'border-s-accent', success: 'border-s-success',
  warning: 'border-s-warning', danger: 'border-s-danger', info: 'border-s-info',
};

export type ToastProps = Omit<ComponentPropsWithRef<typeof Base.Root>, 'toast' | 'children'> & {
  notice: ToastNotice;
  closeLabel?: string;
};
function ToastView({ notice, toast, closeLabel = 'Close', className, render, ...props }: ToastProps & {
  toast: Base.Root.ToastObject<ToastData>;
}) {
  return <Base.Root render={(dom, state) => <ToastFace dom={dom} state={state} delegate={render} />} toast={toast} data-slot="toast" data-tone={notice.tone ?? 'neutral'} className={partClass(cn(
    'flint-focus pointer-events-auto flex items-start gap-2 rounded-xl border-[length:var(--flint-hairline)] border-s-2 border-border bg-surface-elevated p-3 text-text shadow-popup data-[limited]:hidden',
    tones[notice.tone ?? 'neutral'],
  ), className)} {...props}>
    <div className="min-w-0 flex-1">
      <Base.Title data-slot="toast-title" className="text-sm font-semibold" />
      {notice.description && <Base.Description data-slot="toast-description" className="mt-1 text-sm text-text-muted" />}
      {notice.action && <Base.Action data-slot="toast-action" className="flint-focus mt-1 min-h-6 rounded text-sm font-medium underline"
        onClick={notice.action.onClick}>{notice.action.label}</Base.Action>}
    </div>
    <Base.Close data-slot="toast-close" aria-label={closeLabel} className="flint-focus grid size-6 shrink-0 place-items-center rounded text-text-muted hover:bg-hover">
      <X aria-hidden className="size-3.5" />
    </Base.Close>
  </Base.Root>;
}

/** Optional explicit composition; the viewport renders managed notices by default. */
export function Toast({ notice, ...props }: ToastProps) {
  const { toasts } = Base.useToastManager<ToastData>();
  const toast = toasts.find(item => item.id === notice.id);
  return toast && <ToastView toast={toast} notice={notice} {...props} />;
}

export type ToastViewportProps = ComponentPropsWithRef<typeof Base.Viewport> & { label: string; closeLabel?: string };
export function ToastViewport({ label, closeLabel, className, children, onFocus, onKeyDown, ...props }: ToastViewportProps) {
  const { toasts } = Base.useToastManager<ToastData>();
  const origin = useRef<HTMLElement>(null);
  return <Base.Portal>
    <Base.Viewport data-slot="toast-viewport" aria-label={label} className={partClass(
      'flint-focus pointer-events-none fixed end-4 bottom-4 z-50 flex w-[min(22rem,calc(100%-2rem))] flex-col gap-2', className,
    )} {...props} onFocus={event => {
      onFocus?.(event);
      if (event.relatedTarget instanceof HTMLElement && !event.currentTarget.contains(event.relatedTarget)) origin.current = event.relatedTarget;
    }} onKeyDown={event => {
      onKeyDown?.(event);
      if (!event.defaultPrevented && event.key === 'F6' && origin.current?.isConnected) {
        event.preventDefault();
        event.stopPropagation();
        origin.current.focus();
      }
    }}>
      {children ?? toasts.map(toast => toast.data &&
        <ToastView key={toast.id} toast={toast} notice={toast.data.notice} closeLabel={closeLabel} />)}
    </Base.Viewport>
  </Base.Portal>;
}
