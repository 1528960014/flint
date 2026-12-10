import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { DesktopCardWindowRoot } from '@/scenes/desktop-surfaces/cards/DesktopCardWindowRoot';

export function mount(container: HTMLElement) {
  const root = createRoot(container);
  root.render(<StrictMode><DesktopCardWindowRoot /></StrictMode>);
  import.meta.hot?.dispose(() => root.unmount());
}
