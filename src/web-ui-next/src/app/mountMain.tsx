import '@/ui/markdown/shikiTheme.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { AppProviders } from './AppProviders';
import { initializeNextAppBootstrap } from './bootstrap';

export function mount(container: HTMLElement) {
  const bootstrap = initializeNextAppBootstrap();
  const root = createRoot(container);
  root.render(<StrictMode><AppProviders><App /></AppProviders></StrictMode>);
  import.meta.hot?.dispose(() => { root.unmount(); bootstrap.dispose(); });
}
