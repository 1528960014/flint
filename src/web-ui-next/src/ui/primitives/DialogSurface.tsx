import { Dialog as Base } from '@base-ui/react/dialog';
import { useCallback, useContext, useState, type ComponentPropsWithRef } from 'react';
import { DialogActions, DialogPresentation } from './DialogSurface.scope';
import { surfaceRender } from './DialogSurface.motion';
import { cn } from './cn';
import { partClass } from './styles';

export type SurfaceProps = ComponentPropsWithRef<typeof Base.Popup> & {
  backdropClassName?: string;
  /** Retain a frequently reused drawer without exposing its closed actions. */
  keepMounted?: boolean;
};

type SurfaceKind = 'dialog' | 'sheet' | 'alert-dialog';

/** The three modal recipes share one portal, one focus scope and one scrim. */
export function DialogSurface({ kind, side = 'end', backdropClassName, className, render, keepMounted, ...props }:
  SurfaceProps & { kind: SurfaceKind; side?: 'start' | 'end' }) {
  const drawer = kind === 'sheet';
  const presentation = useContext(DialogPresentation);
  const owner = kind === 'dialog' ? presentation : null;
  const actions = useContext(DialogActions);
  const [exit, setExit] = useState<Animation>();
  const closeScope = useCallback((effect?: Animation) => {
    // This runs on the committed open → closed edge, never a close request
    // which a guard/controlled owner may refuse. Base removes its focus
    // guards and restores finalFocus now. Only the inert pixels live on.
    setExit(effect);
    actions?.current?.unmount();
    if (effect) {
      const release = () => setExit(current => current === effect ? undefined : current);
      void effect.finished.then(release, release); // finished, reduced, or reversed
    }
  }, [actions]);
  const paintExit = exit ? { hidden: false } : undefined;
  return (
    <Base.Portal keepMounted={keepMounted || !!exit}>
      <Base.Backdrop {...paintExit} render={surfaceRender('scrim')} data-slot={`${kind}-backdrop`} className={cn(
        'fixed inset-0 z-50 bg-[var(--flint-scrim)]',
        backdropClassName,
      )} />
      <Base.Viewport {...paintExit} data-slot={`${kind}-viewport`} className={cn(
        'fixed inset-0 z-50 flex',
        drawer ? (side === 'start' ? 'justify-start' : 'justify-end') : 'items-center justify-center p-4',
      )}>
        <Base.Popup {...paintExit} finalFocus={owner?.finalFocus} render={surfaceRender(drawer ? 'sheet' : owner?.command ? 'command' : 'dialog', render, owner?.onNode, actions ? closeScope : undefined)} data-slot={`${kind}-content`} data-side={drawer ? side : undefined}
          className={partClass(cn(
            'relative overflow-auto border-[length:var(--flint-hairline)] border-border bg-surface-elevated text-text shadow-modal outline-none',
            drawer ? 'h-full w-[min(420px,100%)]'
              : 'max-h-[calc(100dvh-64px)] w-full max-w-lg rounded-2xl',
          ), className)} {...props} />
      </Base.Viewport>
    </Base.Portal>
  );
}

