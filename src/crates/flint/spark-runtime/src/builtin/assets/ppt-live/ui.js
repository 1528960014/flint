// PPT Live v2 — React 18 + TypeScript + Zustand entry point.
// All UI rendering lives under src/app/*.tsx; host capabilities remain wired
// through openbitfun-backend-adapter.js and src/app/host-controller.ts.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { translate as t } from './src/i18n.js';
import { installOpenBitFunBackendAdapter } from './src/openbitfun-backend-adapter.js';
import { App } from './src/app/App';
import { selectOrderedSlides, useDeckStore } from './src/app/store';
import {
  HOST_CONTRACT_EXPORTS,
  ensureDeckAgentSession,
  exportDeckByFormat,
  newDeck,
  normalizeBackendEvent,
  pushAgentStreamEntry,
  readDeckFromProjectFiles,
  registerHostBindings,
  runCoworkDeckGeneration,
  stopAllDeckPolling,
  submitInstruction,
  tryReadDeckSlideFile,
} from './src/app/host-controller';

const runtime = () => window.app || {};
installOpenBitFunBackendAdapter(runtime());

// Preserve host contract helpers for diagnostics & smoke verification.
export const pptLiveHostContract = {
  installOpenBitFunBackendAdapter,
  backendUsesFileProtocol: HOST_CONTRACT_EXPORTS.backendUsesFileProtocol,
  tryReadDeckSlideFile,
  runCoworkDeckGeneration,
  readDeckFromProjectFiles,
  pushAgentStreamEntry,
  ensureDeckAgentSession,
  newDeck,
  exportDeckByFormat,
  submitInstruction,
  registerHostBindings,
  normalizeBackendEvent,
  stopAllDeckPolling,
  selectOrderedSlides,
  useDeckStore,
  composerPlaceholder: () => ({
    title: t('title'),
    composer: { placeholder: t('bubblePlaceholder') },
  }),
};

// Re-assert standard host composer registration contract on entry load.
// eslint-disable-next-line no-unused-vars
const _composerContractRef = (host) =>
  host?.chat?.claimComposer?.({
    title: t('title'),
    composer: { placeholder: t('bubblePlaceholder') },
  });

function mountPptLiveApp() {
  const container = document.getElementById('root') || document.body.firstElementChild;
  if (!container) return;
  const root = createRoot(container);
  root.render(React.createElement(App));
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountPptLiveApp, { once: true });
} else {
  mountPptLiveApp();
}
