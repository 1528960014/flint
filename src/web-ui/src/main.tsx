import { useEffect } from "react";
import ReactDOM from "react-dom/client";
// Register the design-system layer order before any product module can import
// component CSS. CSS layers keep their first-seen order for the document.
import "@openbitfun/ui/styles.css";
import AppErrorBoundary from "./app/components/AppErrorBoundary";
import { isStartupOverlayPresent } from "./app/startup/startupOverlay";
import { STARTUP_OVERLAY_HIDDEN_EVENT } from "./app/startup/startupSignals";
import { I18nProvider } from "./infrastructure/i18n/providers/I18nProvider";
import { OpenBitFunDesignSystemProvider } from "./infrastructure/design-system";
import { skinRuntime } from './infrastructure/visual-skin/runtimeInstance';
import "./app/styles/index.scss";

// The build-selected font profile is linked from index.html before first paint.
// Apple uses system faces; non-Apple bundles HarmonyOS Sans and Fira Code.

import { bootstrapLogger, createLogger, initLogger } from './shared/utils/logger';
import { getDesktopHostKind } from './infrastructure/desktop-host/runtime';
import {
  installDiagnosticsDebugHandle,
  startWebPerformanceObservers,
} from './infrastructure/diagnostics';
import { elapsedMs, logElapsed, measureAsyncAndLog, nowMs } from './shared/utils/timing';
import { startupTrace } from './shared/utils/startupTrace';
import { scheduleAfterStartupPaint, scheduleAfterStartupSignal } from './shared/utils/startupTaskScheduling';
import { installInteractionModalityTracking } from './shared/utils/motionPreference';
import { installTextInputGuard } from '../../shared/text-input/textInputGuard';
import { installGlobalErrorHandlers } from './shared/utils/globalErrorHandlers';

// Expose the active desktop host kind on the root element so host-specific CSS
// (such as Electron frameless titlebar `-webkit-app-region: drag`) applies cleanly
// without affecting Tauri or web builds.
document.documentElement.setAttribute('data-openbitfun-desktop-host', getDesktopHostKind());

// Install console forwarding before app startup so early console output is persisted too.
bootstrapLogger();
installDiagnosticsDebugHandle();
startWebPerformanceObservers();

const log = createLogger('App');
startupTrace.markPhase('first_script_eval', {
  viteMode: import.meta.env.MODE,
  isDev: import.meta.env.DEV,
});

async function traceStartupStep<T>(
  phase: string,
  step: string,
  run: () => Promise<T>
): Promise<T> {
  const startedAt = nowMs();
  startupTrace.markPhase(`${phase}_start`, { step });
  try {
    const value = await run();
    startupTrace.markPhase(`${phase}_end`, {
      step,
      durationMs: elapsedMs(startedAt),
    });
    return value;
  } catch (error) {
    startupTrace.markPhase(`${phase}_failed`, {
      step,
      durationMs: elapsedMs(startedAt),
    });
    throw error;
  }
}

installGlobalErrorHandlers({ logger: log });
installInteractionModalityTracking();
const removeTextInputGuard = installTextInputGuard(document);
if (import.meta.hot) import.meta.hot.dispose(removeTextInputGuard);

// Disable Tab-key focus traversal globally (IDE-style chrome).
// Allow Tab where it has semantic meaning: Monaco, xterm, and modal/dialog forms
// (SSH connect, account login, settings dialogs, etc. — Modal focus trap keeps focus inside).
document.addEventListener(
  'keydown',
  (e: KeyboardEvent) => {
    if (e.key !== 'Tab') return;
    const target = e.target as Element | null;
    if (
      target?.closest(
        '.monaco-editor, .xterm, [role="dialog"], [aria-modal="true"]'
      )
    ) {
      return;
    }
    e.preventDefault();
  },
  true
);

/** Logger, appearance, and minimal deps must finish before the first React paint. */
async function initializeBeforeRender(): Promise<void> {
  const phaseStartedAt = nowMs();
  startupTrace.markPhase('before_render_start');
  await traceStartupStep('before_render_step', 'init_logger', async () => {
    await measureAsyncAndLog(log, 'Startup step completed', () => initLogger(), {
      data: { step: 'initLogger' },
    });
  });

  log.info('Initializing OpenBitFun');

  const appearanceInitializePromise = traceStartupStep('before_render_step', 'appearance_initialize', async () => {
    await measureAsyncAndLog(log, 'Startup step completed', async () => {
      const { appearanceService } = await import('./infrastructure/appearance');
      await appearanceService.initialize({ deferCatalog: true });
    }, {
      data: { step: 'appearanceService.initialize' },
    });
  });
  const skinInitializePromise = traceStartupStep('before_render_step', 'visual_skin_initialize', async () => {
    await measureAsyncAndLog(log, 'Startup step completed', () => skinRuntime.initialize({
      afterAppearance: appearanceInitializePromise,
      deferCatalog: true,
    }), { data: { step: 'skinRuntime.initialize' } });
  });
  // A failed skin read must not release React while appearance is still applying.
  const results = await Promise.allSettled([appearanceInitializePromise, skinInitializePromise]);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
  logElapsed(log, 'Startup phase completed', phaseStartedAt, {
    data: { phase: 'initializeBeforeRender' },
  });
  startupTrace.markPhase('before_render_end', {
    durationMs: elapsedMs(phaseStartedAt),
  });
}

function DeferredAppearanceCatalogs() {
  useEffect(() => {
    const discover = async () => {
      const { appearanceService, localSkinFiles } = await import('./infrastructure/appearance');
      await Promise.all([
        appearanceService.hydrateCatalog(),
        skinRuntime.hydrateCatalog(),
        localSkinFiles.start(),
      ]);
    };
    const onError = (error: unknown) => log.warn('Deferred appearance discovery failed', { error });
    // App may first commit a hidden layout fallback. Wait for visible shell
    // pixels, not just that commit. Desktop cards have no splash signal.
    const schedule = () => scheduleAfterStartupPaint(discover, { onError });
    if (!isStartupOverlayPresent()) return schedule();
    let cancelPaint: (() => void) | undefined;
    const onHidden = () => { cancelPaint = schedule(); };
    window.addEventListener(STARTUP_OVERLAY_HIDDEN_EVENT, onHidden, { once: true });
    return () => {
      window.removeEventListener(STARTUP_OVERLAY_HIDDEN_EVENT, onHidden);
      cancelPaint?.();
    };
  }, []);
  return null;
}

/** Rest of startup runs after the shell is interactive so first-screen latency stays reasonable. */
async function initializeAfterRender(): Promise<void> {
  const phaseStartedAt = nowMs();
  startupTrace.markPhase('after_render_start');
  const { fontPreferenceService } = await import('./infrastructure/font-preference');
  await fontPreferenceService.initialize();
  log.info('Font preference initialized at startup');

  const initResults = await Promise.allSettled([
    (async () => {
      const { backgroundTaskScheduler } = await import('./shared/utils/backgroundTaskScheduler');
      backgroundTaskScheduler.schedule(async () => {
        const { configManager } = await import('./infrastructure/config/services/ConfigManager');
        await configManager.getConfig('editor');
        log.info('Editor configuration preloaded');
      }, {
        idle: true,
        inFlightKey: 'startup:editor-config-preload',
        priority: 'low',
      });
    })(),
    (async () => {
      const {
        initializeFrontendLogLevelSync,
        installFrontendLogLevelConfigWatcher,
      } = await import('./infrastructure/config/services/FrontendLogLevelSync');
      await initializeFrontendLogLevelSync();
      await installFrontendLogLevelConfigWatcher();
    })(),
    (async () => {
      const { ensureSettingsAppliedListener } = await import(
        './infrastructure/account/settingsAppliedListener'
      );
      ensureSettingsAppliedListener();
    })(),
    (async () => {
      const { registerDefaultContextTypes } = await import('./shared/context-system/core/registerDefaultTypes');
      registerDefaultContextTypes();
    })(),
    (async () => {
      const { initRecommendationProviders } = await import('./flow_chat/components/smart-recommendations');
      initRecommendationProviders();
    })(),
    (async () => {
      const { initializeAllTools } = await import('./tools/initializeTools');
      await initializeAllTools();
    })(),
    (async () => {
      const { initContextMenuSystem } = await import('./shared/context-menu-system');
      initContextMenuSystem({
        registerBuiltinCommands: true,
        registerBuiltinProviders: true,
        debug: false,
      });

      const { registerNotificationContextMenu } = await import('./shared/notification-system');
      registerNotificationContextMenu();
    })(),
  ]);

  initResults.forEach((result, index) => {
    const names = [
      'EditorConfigPreload',
      'LogLevelConfigWatcher',
      'SettingsAppliedListener',
      'DefaultContextTypes',
      'RecommendationProviders',
      'Tools',
      'ContextMenu',
    ];
    if (result.status === 'rejected') {
      log.warn('Initialization failed', { module: names[index], error: result.reason });
    }
  });

  log.info('OpenBitFun core systems initialized successfully');
  logElapsed(log, 'Startup phase completed', phaseStartedAt, {
    data: { phase: 'initializeAfterRender' },
  });
  startupTrace.markPhase('after_render_end', {
    durationMs: elapsedMs(phaseStartedAt),
  });
}

async function startApplication(): Promise<void> {
  const appStartedAt = nowMs();
  startupTrace.markPhase('start_application_start');
  const windowKind = new URLSearchParams(window.location.search).get('openbitfunWindow');
  const isDesktopCardWindow = windowKind === 'desktop-card';
  // Select the dependency graph before importing either window. Start loading
  // alongside appearance initialization, avoiding another startup waterfall.
  // Keep separate import statements: a conditional import expression can be
  // folded into one Vite preload call carrying dependencies from both windows.
  let windowModule;
  if (isDesktopCardWindow) {
    windowModule = import('./app/components/DesktopCard/DesktopCardWindow');
  } else {
    windowModule = import('./app/startup/MainApplicationRoot');
  }
  void windowModule.catch(() => {}); // Observed below after pre-render initialization.
  try {
    await initializeBeforeRender();
  } catch (error) {
    log.error('Failed to initialize OpenBitFun (pre-render)', error);
  }

  startupTrace.markPhase('startup_step_start', { step: 'load_i18n_provider', mode: 'static' });
  startupTrace.markPhase('startup_step_end', {
    step: 'load_i18n_provider',
    durationMs: 0,
    mode: 'static',
  });
  const { default: WindowContent } = await windowModule;
  const renderStartedAt = nowMs();
  ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
    <AppErrorBoundary>
      <I18nProvider>
        <OpenBitFunDesignSystemProvider>
          <WindowContent />
          <DeferredAppearanceCatalogs />
        </OpenBitFunDesignSystemProvider>
      </I18nProvider>
    </AppErrorBoundary>
  );
  if (isDesktopCardWindow) {
    const windowStep = 'scheduleDesktopCardRender';
    const windowPhase = 'desktop_card_render_scheduled';
    logElapsed(log, 'Startup step completed', renderStartedAt, {
      data: {
        step: windowStep,
        sinceStartupMs: elapsedMs(appStartedAt),
      },
    });
    startupTrace.markPhase(windowPhase, {
      sinceStartupMs: elapsedMs(appStartedAt),
    });
    startupTrace.flushSummary(windowPhase);
    return;
  }

  logElapsed(log, 'Startup step completed', renderStartedAt, {
    data: {
      step: 'scheduleInitialRender',
      sinceStartupMs: elapsedMs(appStartedAt),
    },
  });
  startupTrace.markPhase('react_render_scheduled', {
    sinceStartupMs: elapsedMs(appStartedAt),
  });

  startupTrace.markPhase('non_critical_init_scheduled', {
    signalName: STARTUP_OVERLAY_HIDDEN_EVENT,
    fallbackTimeoutMs: 10000,
    frameCount: 1,
  });
  scheduleAfterStartupSignal(async () => {
    const nonCriticalStartedAt = nowMs();
    try {
      await initializeAfterRender();
      startupTrace.markPhase('non_critical_init_done', {
        durationMs: elapsedMs(nonCriticalStartedAt),
      });
      startupTrace.flushSummary('non_critical_init_completed');
    } catch (error) {
      log.error('Failed to complete post-render initialization', error);
      startupTrace.markPhase('non_critical_init_failed', {
        durationMs: elapsedMs(nonCriticalStartedAt),
      });
    }
  }, {
    signalName: STARTUP_OVERLAY_HIDDEN_EVENT,
    fallbackTimeoutMs: 10000,
    frameCount: 1,
    onError: error => {
      log.error('Failed to schedule post-render initialization', error);
    },
  });

  logElapsed(log, 'Startup phase completed', appStartedAt, {
    data: { phase: 'startApplication' },
  });
  startupTrace.markPhase('start_application_end', {
    durationMs: elapsedMs(appStartedAt),
  });
  startupTrace.flushSummary('start_application_completed');
}

void startApplication();
