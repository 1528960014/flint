import { useSyncExternalStore } from 'react';

const query = '(prefers-reduced-motion: reduce)';
const attribute = 'data-flint-reduced-motion';
const listeners = new Set<() => void>();
let media: MediaQueryList | undefined;
let disconnect: (() => void) | undefined;

function getMedia() {
  return document.defaultView?.matchMedia?.(query);
}

function getSnapshot(): boolean {
  return typeof document === 'undefined' || document.hidden ||
    document.documentElement.getAttribute(attribute) === 'reduce' ||
    (media ?? getMedia())?.matches === true;
}

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!disconnect && typeof document !== 'undefined') {
    media = getMedia();
    const observer = new MutationObserver(notify);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: [attribute] });
    media?.addEventListener('change', notify);
    document.addEventListener('visibilitychange', notify);
    disconnect = () => {
      observer.disconnect();
      media?.removeEventListener('change', notify);
      document.removeEventListener('visibilitychange', notify);
      media = undefined;
    };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      disconnect?.();
      disconnect = undefined;
    }
  };
}

// SSR and the first hydration pass show the static end state, independent of client settings.
const getServerSnapshot = () => true;

/** Effective policy for recipes, including a background tab. No provider is required. */
export function useMotionReduced(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
