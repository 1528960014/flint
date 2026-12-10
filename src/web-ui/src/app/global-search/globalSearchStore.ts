import { create } from 'zustand';

interface GlobalSearchOverlayState {
  open: boolean;
  initialQuery: string;
  returnFocusTo: HTMLElement | null;
  openSearch: (initialQuery?: string) => void;
  closeSearch: (reason?: 'dismiss') => void;
  toggleSearch: () => void;
}

// Capture at the opening action, before a lazy/portalled child can take focus.
function captureOpener(previous: HTMLElement | null): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const target = document.activeElement;
  if (!(target instanceof HTMLElement) || target === document.body
    || target.closest('.global-search-dialog, [inert]')) return previous;
  return target;
}

export const useGlobalSearchStore = create<GlobalSearchOverlayState>((set, get) => ({
  open: false,
  initialQuery: '',
  returnFocusTo: null,
  openSearch: (initialQuery = '') => set(state => ({
    open: true,
    initialQuery,
    returnFocusTo: state.open ? state.returnFocusTo : captureOpener(state.returnFocusTo),
  })),
  closeSearch: reason => set(state => ({
    open: false,
    initialQuery: '',
    // Activation/programmatic navigation owns its destination's focus.
    returnFocusTo: reason === 'dismiss' ? state.returnFocusTo : null,
  })),
  toggleSearch: () => {
    const state = get();
    if (state.open) state.closeSearch('dismiss');
    else state.openSearch();
  },
}));

export const openGlobalSearch = (initialQuery = ''): void => {
  useGlobalSearchStore.getState().openSearch(initialQuery);
};
export const closeGlobalSearch = (): void => {
  useGlobalSearchStore.getState().closeSearch();
};
