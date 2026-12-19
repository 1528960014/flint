/**
 * MiniAppRunner — sandboxed iframe that runs a compiled Spark.
 * Injects the bridge script (already in compiledHtml from Rust compiler)
 * and handles all postMessage RPC via useMiniAppBridge.
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Spark, SparkSurfaceKind } from '@/infrastructure/api/service-api/SparkAPI';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { useMiniAppBridge } from '../hooks/useMiniAppBridge';
import type { MiniAppRunScope } from '../customization/miniAppCustomizationTypes';
import {
  registerMiniAppAgentSurface,
  updateMiniAppAgentSurfaceStatus,
} from '../agent/miniAppAgentSurfaceRegistry';
import { registerSparkSurfaceDispatcher, useSparkSurfaceStore } from '../sparkSurfaceStore';
import { registerSparkPortalSurfaceNotifier } from '../sparkPortalStore';

interface MiniAppRunnerProps {
  app: Spark;
  surface?: SparkSurfaceKind;
  portalManaged?: boolean;
  runScope?: MiniAppRunScope;
  strictRuntime?: boolean;
  workspacePath?: string | null;
  onReady?: () => void;
  chromeActionRef?: React.MutableRefObject<((actionId: string) => void) | null>;
}

const MiniAppRunner: React.FC<MiniAppRunnerProps> = ({
  app,
  surface = 'stage',
  portalManaged = false,
  runScope,
  strictRuntime = false,
  workspacePath,
  onReady,
  chromeActionRef,
}) => {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  // Each compiled document gets a fresh frame and bridge. Messages queued by
  // the retired window cannot answer requests for its replacement.
  const [surfaceFrame, setSurfaceFrame] = useState<HTMLIFrameElement | null>(null);
  const [loadedFrame, setLoadedFrame] = useState<HTMLIFrameElement | null>(null);
  const attachFrame = useCallback((node: HTMLIFrameElement | null) => {
    iframeRef.current = node;
    setSurfaceFrame(node);
  }, []);
  const runKind = runScope?.kind ?? 'active';
  const bridgeReady = useMiniAppBridge(
    iframeRef,
    app,
    runScope ?? { kind: 'active', appId: app.id },
    strictRuntime,
    workspacePath,
  );

  // Only the user-visible installed runner is Agent-controllable. A draft
  // preview shares the app id but is a different surface, and unmounting must
  // remove the surface so no stale handle answers for a closed tab.
  // 单实例常驻托管模式由各个 SparkPortalSlot 维护可见计数，避免重复计数。
  useEffect(() => {
    if (runKind !== 'active' || surface === 'island' || portalManaged) return undefined;
    return useSparkSurfaceStore.getState().registerVisibleSurface(app.id);
  }, [app.id, portalManaged, runKind, surface]);

  useEffect(() => {
    if (runKind !== 'active' || !surfaceFrame) return undefined;
    return registerMiniAppAgentSurface({
      appId: app.id,
      iframe: surfaceFrame,
      strictRuntime,
      ready: false,
    });
  }, [app.id, runKind, strictRuntime, surfaceFrame]);

  useEffect(() => {
    if (runKind !== 'active') return;
    updateMiniAppAgentSurfaceStatus(app.id, {
      ready: bridgeReady && surfaceFrame !== null && loadedFrame === surfaceFrame,
    });
  }, [app.id, bridgeReady, loadedFrame, runKind, surfaceFrame]);

  useEffect(() => {
    if (runKind !== 'active' || !surfaceFrame) return undefined;
    return registerSparkSurfaceDispatcher(app.id, (event) => {
      surfaceFrame.contentWindow?.postMessage(
        {
          type: 'openbitfun:event',
          event: 'spark:surface-action',
          payload: event,
        },
        '*',
      );
    });
  }, [app.id, runKind, surfaceFrame]);

  useEffect(() => {
    if (runKind !== 'active' || !portalManaged || !surfaceFrame) return undefined;
    return registerSparkPortalSurfaceNotifier(app.id, (nextSurface) => {
      surfaceFrame.contentWindow?.postMessage(
        {
          type: 'openbitfun:event',
          event: 'spark:surface-change',
          payload: { surface: nextSurface },
        },
        '*',
      );
    });
  }, [app.id, portalManaged, runKind, surfaceFrame]);

  useEffect(() => {
    if (!chromeActionRef) return;
    const invoke = (actionId: string) => {
      if (!app.chrome?.titlebar?.actions?.some(action => action.id === actionId && action.enabled !== false)) return;
      iframeRef.current?.contentWindow?.postMessage({ type: 'openbitfun:event', event: 'chrome:action', payload: { actionId } }, '*');
    };
    chromeActionRef.current = invoke;
    return () => { if (chromeActionRef.current === invoke) chromeActionRef.current = null; };
  }, [app.chrome, chromeActionRef]);
  const notified = useRef(false);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const notifyReady = useCallback(() => {
    setLoadedFrame(iframeRef.current);
    if (!notified.current) { notified.current = true; onReadyRef.current?.(); }
  }, []);
  const [documentUrl, setDocumentUrl] = useState<string>();
  const useIsolatedSparkOrigin =
    isDesktopRuntime()
    && runKind === 'active'
    && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(app.id);

  const sparkOriginBase = (() => {
    if (!useIsolatedSparkOrigin) return undefined;
    // Windows WebView2 serves Tauri UI over http://<scheme>.localhost/ and
    // reliably embeds isolated http://spark.<id>.localhost/ iframes via the
    // registered WebResourceRequested filter, whereas custom spark:// iframes
    // can fail to navigate inside an http:// parent document.
    const isWindowsHttpHost =
      typeof window !== 'undefined' && window.location?.protocol === 'http:';
    return isWindowsHttpHost
      ? `http://spark.${app.id}.localhost/`
      : `spark://${app.id}.localhost/`;
  })();

  useLayoutEffect(() => {
    const html = app.compiled_html;
    if (!bridgeReady) {
      setDocumentUrl(undefined);
      return undefined;
    }

    if (useIsolatedSparkOrigin && sparkOriginBase) {
      notified.current = false;
      const version = encodeURIComponent(String(app.updated_at ?? app.version ?? 1));
      const surfaceParam = encodeURIComponent(surface);
      setDocumentUrl(`${sparkOriginBase}?v=${version}&surface=${surfaceParam}`);
      return undefined;
    }

    if (!html?.trim()) {
      setDocumentUrl(undefined);
      return undefined;
    }

    // Non-Tauri / unsaved draft preview fallback: Blob navigation remains
    // opaque without allow-same-origin.
    notified.current = false;
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
    setDocumentUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [app.id, app.compiled_html, app.updated_at, app.version, bridgeReady, sparkOriginBase, surface, useIsolatedSparkOrigin]);

  const sandboxPermissions = useIsolatedSparkOrigin
    ? (strictRuntime
      ? 'allow-scripts allow-same-origin allow-downloads'
      : 'allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads')
    : (strictRuntime
      ? 'allow-scripts allow-downloads'
      : 'allow-scripts allow-forms allow-modals allow-popups allow-downloads');

  return (
    <iframe
      key={documentUrl ?? 'empty'}
      ref={attachFrame}
      src={documentUrl ?? 'about:blank'}
      onLoad={() => { if (documentUrl && bridgeReady) notifyReady(); }}
      data-app-id={app.id}
      data-run-scope={runScope?.kind ?? 'active'}
      data-spark-surface={surface}
      data-runtime-profile={strictRuntime ? 'market-strict' : undefined}
      data-spark-origin={sparkOriginBase}
      sandbox={sandboxPermissions}
      referrerPolicy="no-referrer"
      style={{ flex: '1 1 auto', width: '100%', minHeight: 0, border: 'none', display: 'block' }}
      title={app.name}
    />
  );
};

export default MiniAppRunner;
