import { AppWindow, PanelTopClose, PanelTopOpen, PictureInPicture2 } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import type { ToolbarModeController } from '@/domains/desktop-surfaces/toolbarMode';
import { Button, cn } from '@/ui/primitives';
import { MotionProvider, SpringPresence } from '@/ui/motion';

export interface ToolbarModeViewProps {
  /** Shell-owned, stable for the lifetime of the main window, not keyed by session. */
  controller: ToolbarModeController;
  sessionTitle?: string;
  /** The live session surface. If it already contains the composer, omit the separate slot. */
  session: ReactNode;
  composer?: ReactNode;
  compactSummary?: ReactNode;
  className?: string;
}

/** Mount once around the shared session, including in normal mode. No second chat tree or draft. */
export function ToolbarModeView({
  controller, sessionTitle, session, composer, compactSummary, className,
}: ToolbarModeViewProps) {
  const { mode, busy, available, error } = useSyncExternalStore(
    controller.listen, controller.getSnapshot, controller.getSnapshot,
  );
  const surfaceId = useId();
  const primary = useRef<HTMLButtonElement>(null);
  const expand = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const previousMode = useRef(mode);
  const compact = mode === 'compact';
  const floating = mode !== 'normal';
  const switchLabel = mode === 'recovery' ? '重试还原主窗口' : floating ? '还原主窗口' : '进入悬浮工具条';
  const expandLabel = compact ? '展开对话' : '收起对话';

  useLayoutEffect(() => {
    // Capture before IPC, also for an entry via a shell action outside this
    // component. React can batch all the intermediate busy renders together.
    const remember = () => {
      const state = controller.getSnapshot();
      const doc = primary.current?.ownerDocument;
      const node = doc?.activeElement;
      if (!returnFocus.current && state.busy && state.mode === 'normal' &&
          node instanceof HTMLElement && node !== doc?.body) returnFocus.current = node;
    };
    const unsubscribe = controller.listen(remember);
    remember();
    return () => {
      unsubscribe();
      returnFocus.current = null;
      // Release this view's layout, not the shell's controller. Effect replay
      // in StrictMode can mount it again; an idle cleanup issues no native IPC.
      void controller.exit();
    };
  }, [controller]);

  useLayoutEffect(() => {
    const active = primary.current?.ownerDocument.activeElement;
    if (mode === 'normal' && !busy) {
      const origin = returnFocus.current;
      if (origin || previousMode.current !== 'normal') {
        (origin?.isConnected && !origin.closest('[hidden], [inert], :disabled') ? origin : primary.current)
          ?.focus({ preventScroll: true });
      }
      returnFocus.current = null;
    } else if (mode !== previousMode.current &&
        (!active || active === active.ownerDocument.body || active.closest('[hidden], [inert]'))) {
      // Collapsing hides the session (and its tab stops), not its React state.
      (compact ? expand.current : primary.current)?.focus({ preventScroll: true });
    }
    previousMode.current = mode;
  }, [mode, busy, compact]);

  return (
    <section
      data-slot="toolbar-mode"
      data-mode={mode}
      aria-label="会话窗口"
      className={cn('flex h-full min-h-0 min-w-0 flex-col bg-canvas text-text', className)}
    >
      <header
        data-slot="toolbar-mode-header"
        className={cn(
          'flex min-h-11 shrink-0 items-center gap-2 border-b-[length:var(--flint-hairline)] border-border bg-sidebar px-2',
          floating && '[-webkit-app-region:drag]',
          floating && controller.hasInsetTitleBar && 'ps-20',
        )}
      >
        <span data-slot="toolbar-mode-title" className="min-w-0 flex-1 truncate text-sm font-medium">
          {sessionTitle || '当前会话'}
        </span>
        <div
          data-slot="toolbar-mode-actions" role="group" aria-label="窗口模式" aria-busy={busy}
          className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
        >
          {(compact || mode === 'expanded') && (
            <Button ref={expand} variant="ghost" size="icon" aria-label={expandLabel} title={expandLabel}
              aria-expanded={!compact} aria-controls={surfaceId} aria-disabled={busy}
              onClick={() => { if (!busy) void controller.setExpanded(compact); }}
            >
              {compact ? <PanelTopOpen size={16} aria-hidden /> : <PanelTopClose size={16} aria-hidden />}
            </Button>
          )}
          <Button ref={primary} variant="secondary" size="sm" disabled={!available}
            aria-disabled={!available || busy} aria-describedby={available ? undefined : `${surfaceId}-unavailable`}
            onClick={() => { if (!busy) void (floating ? controller.exit() : controller.enter()); }}
          >
            {floating ? <AppWindow size={16} aria-hidden /> : <PictureInPicture2 size={16} aria-hidden />}
            {switchLabel}
          </Button>
        </div>
      </header>
      {!available && (
        <p id={`${surfaceId}-unavailable`} data-slot="toolbar-mode-unavailable" className="px-3 py-1 text-xs text-text-muted">
          悬浮工具条仅适用于支持窗口控制的 Electron 主窗口。
        </p>
      )}
      {error && (
        <p role="alert" data-slot="toolbar-mode-error" className="break-words px-3 py-1 text-sm text-danger">
          窗口切换失败：{error}
        </p>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {/* The host already committed window geometry. Project only the summary
            over that rect, never move the live composer into a presence exit. */}
        {floating && <MotionProvider><SpringPresence present={compact} preset="thought"
          data-slot="toolbar-mode-summary" className="absolute inset-0 z-10 overflow-auto bg-canvas px-3 py-2 text-sm">
          {compactSummary ?? '展开对话以继续当前会话。'}
        </SpringPresence></MotionProvider>}
        <div id={surfaceId} data-slot="toolbar-mode-surface" hidden={compact} inert={compact}
          className={cn('min-h-0 min-w-0 flex-1 flex-col', compact ? 'hidden' : 'flex')}>
          <div data-slot="toolbar-mode-session" className="flex min-h-0 min-w-0 flex-1 flex-col">{session}</div>
          {composer != null && <div data-slot="toolbar-mode-composer" className="shrink-0">{composer}</div>}
        </div>
      </div>
    </section>
  );
}
