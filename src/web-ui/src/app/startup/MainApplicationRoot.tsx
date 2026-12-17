import { Component, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import App from '../App';
import { WorkspaceProvider } from '@/infrastructure/contexts/WorkspaceProvider';
import { createLogger } from '@/shared/utils/logger';
import { createModuleLoader } from '@/shared/utils/moduleLoader';
import { scheduleAfterStartupSignal } from '@/shared/utils/startupTaskScheduling';
import { isStartupOverlayPresent } from './startupOverlay';
import { STARTUP_OVERLAY_HIDDEN_EVENT } from './startupSignals';

const log = createLogger('MainApplicationRoot');
const MINI_APP_HOSTS_FALLBACK_TIMEOUT_MS = 10_000;

const loadMiniAppPresence = createModuleLoader(() =>
  import('@/app/scenes/sparks/MiniAppPresence').then(module => module.MiniAppPresence),
);
const loadMiniAppAgentSurface = createModuleLoader(() =>
  import('@/app/scenes/sparks/agent/MiniAppAgentSurface').then(module => module.MiniAppAgentSurface),
);

/**
 * Silent boundary for headless background hosts so a runtime/chunk error can
 * never render visible fallback chrome or displace `<App />`.
 */
class SilentHeadlessHostBoundary extends Component<
  { name: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error): void {
    log.warn(`Headless background host "${this.props.name}" failed silently`, {
      message: error.message,
    });
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

interface LoadedMiniAppHosts {
  MiniAppPresence?: ComponentType;
  MiniAppAgentSurface?: ComponentType;
}

/**
 * Mount Spark background hosts only after the startup overlay hands off so
 * Spark APIs, catalog sync, and agent router chunks never compete with first paint.
 * Loads asynchronously inside an effect (never via visible-fallback lazy wrappers) so a
 * failed chunk never renders visible error UI above `<App />`.
 */
function DeferredMiniAppHosts() {
  const [ready, setReady] = useState(() => !isStartupOverlayPresent());
  const [hosts, setHosts] = useState<LoadedMiniAppHosts>({});

  useEffect(() => {
    if (ready) return;
    if (!isStartupOverlayPresent()) {
      setReady(true);
      return;
    }
    return scheduleAfterStartupSignal(() => {
      setReady(true);
    }, {
      signalName: STARTUP_OVERLAY_HIDDEN_EVENT,
      fallbackTimeoutMs: MINI_APP_HOSTS_FALLBACK_TIMEOUT_MS,
      frameCount: 1,
    });
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    void loadMiniAppPresence()
      .then(MiniAppPresence => {
        if (!cancelled) {
          setHosts(prev => (prev.MiniAppPresence === MiniAppPresence ? prev : { ...prev, MiniAppPresence }));
        }
      })
      .catch(error => {
        log.warn('Failed to load headless MiniAppPresence host', { error });
      });
    void loadMiniAppAgentSurface()
      .then(MiniAppAgentSurface => {
        if (!cancelled) {
          setHosts(prev => (prev.MiniAppAgentSurface === MiniAppAgentSurface ? prev : { ...prev, MiniAppAgentSurface }));
        }
      })
      .catch(error => {
        log.warn('Failed to load headless MiniAppAgentSurface host', { error });
      });
    return () => {
      cancelled = true;
    };
  }, [ready]);

  if (!ready) return null;

  const { MiniAppPresence, MiniAppAgentSurface } = hosts;
  return (
    <>
      {MiniAppPresence ? (
        <SilentHeadlessHostBoundary name="MiniAppPresence">
          <MiniAppPresence />
        </SilentHeadlessHostBoundary>
      ) : null}
      {MiniAppAgentSurface ? (
        <SilentHeadlessHostBoundary name="MiniAppAgentSurface">
          <MiniAppAgentSurface />
        </SilentHeadlessHostBoundary>
      ) : null}
    </>
  );
}

/** Loaded only by the workbench window, never by the desktop companion. */
export default function MainApplicationRoot() {
  return (
    <WorkspaceProvider>
      <DeferredMiniAppHosts />
      <App />
    </WorkspaceProvider>
  );
}
