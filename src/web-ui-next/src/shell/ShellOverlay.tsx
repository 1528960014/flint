import { Suspense, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { SpringPill } from '@/ui/motion';
import { OverlayPresentation } from '@/ui/primitives/DialogSurface.scope';
import { getLazySceneComponent } from './sceneRegistry';
import { SceneBoundary } from './SceneBoundary';

// The search domain owns filtering, keyboard navigation and ARIA. Project
// only a decoration into its committed result. No second selection index,
// event interception or update per keypress when the active ID hasn't changed.
function CommandHighlight({ host }: { host: HTMLElement }) {
  const id = useId();
  const box = host.querySelector('[data-slot="command-input"]');
  const read = useCallback(() => {
    const id = box?.getAttribute('aria-activedescendant');
    const row = id ? host.ownerDocument.getElementById(id) : null;
    return row && host.contains(row) && row.matches('[data-slot="command-item"][data-highlighted]') ? row : null;
  }, [host, box]);
  const subscribe = useCallback((sync: () => void) => {
    const observer = new MutationObserver(sync);
    // Observe result replacement as well as navigation (an id can be reused
    // for a new row after filtering). No react update for unchanged identity.
    observer.observe(host, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['aria-activedescendant', 'data-highlighted'] });
    return () => observer.disconnect();
  }, [host]);
  const row = useSyncExternalStore(subscribe, read, () => null);
  return row && createPortal(<SpringPill layoutId={id} data-slot="command-highlight" className="bg-selection" />, row);
}

export function ShellOverlay({ name, open, superseded, dismiss, onCreateSession, onToggleSidebar }: {
  name: 'search' | 'settings'; open: boolean; superseded: boolean; dismiss: () => void;
  onCreateSession?: () => Promise<void> | void; onToggleSidebar?: () => void;
}) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const faceRef = useRef<HTMLDivElement | null>(null);
  const onNode = useCallback((node: HTMLDivElement | null) => { faceRef.current = node; setHost(node); }, []);
  const command = name === 'search';
  const origin = useRef<HTMLElement | null>(null);
  // Capture before the opening commit makes a temporary rail inert. On a
  // quick reversal preserve the original caller, not its closing input.
  useLayoutEffect(() => useAppShellStore.subscribe(s => command ? s.searchOpen : s.settingsOpen, next => {
    const el = document.activeElement;
    if (el === document.body && origin.current) return;
    if (next && el instanceof HTMLElement && !el.closest('[data-scene="' + name + '"]')) origin.current = el;
  }), [name, command]);
  const finalFocus = useCallback(() => {
    const state = useAppShellStore.getState();
    if (command ? state.settingsOpen : state.searchOpen) { origin.current = null; return false; }
    if (state.settingsOpen || state.searchOpen) return false; // A reversal already owns focus.
    const from = origin.current;
    origin.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active !== from && !faceRef.current?.contains(active)) return false;
    if (from && from !== document.body && from.isConnected && !from.closest('[inert],[hidden]') && !from.matches(':disabled')) return from;
    return document.querySelector<HTMLElement>('[data-shell-entry="' + name + '"]') ?? true;
  }, [command, name]);
  const scope = useMemo(() => ({ command, onNode, finalFocus }), [command, onNode, finalFocus]);
  // No import before the first open, no closed scene subscriptions after exit.
  // A different modal takes over immediately (no two active focus scopes).
  const Scene = open || (host && !superseded) ? getLazySceneComponent(name) : null;
  // Registering the popup ref changes only the decoration. The catalog
  // (or settings form) should not render a second time on its first paint.
  const content = useMemo(() => Scene && <Scene onCreateSession={onCreateSession} onToggleSidebar={onToggleSidebar} />,
    [Scene, onCreateSession, onToggleSidebar]);
  return Scene && <OverlayPresentation.Provider value={scope}>
    <SceneBoundary label={command ? '搜索加载失败' : '设置加载失败'} onDismiss={dismiss}>
      <Suspense fallback={null}>{content}</Suspense>
    </SceneBoundary>
    {command && host && <CommandHighlight host={host} />}
  </OverlayPresentation.Provider>;
}
