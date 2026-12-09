import '@/tokens/tailwind.css';
import '@/ui/markdown/shikiTheme.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '@/app/App';
import { AppProviders } from '@/app/AppProviders';
import { initializeNextAppBootstrap } from '@/app/bootstrap';

initializeNextAppBootstrap();
const container = document.getElementById('root');

if (container) {
  createRoot(container).render(
    <StrictMode>
      <AppProviders>
        <App />
      </AppProviders>
    </StrictMode>,
  );
}
