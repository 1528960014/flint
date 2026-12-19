/**
 * MiniAppScene — standalone scene tab for a single Spark.
 * Mounts MiniAppRunner directly inside the main desktop WebView.
 */
import { Button, Icon, IconButton, Tooltip } from '@openbitfun/ui';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, AlertTriangle, MessageSquare, Columns2, PictureInPicture2 } from 'lucide-react';
import { sparkAPI } from '@/infrastructure/api/service-api/SparkAPI';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import type { Spark, SparkDraft } from '@/infrastructure/api/service-api/SparkAPI';
import { useAppearance } from '@/infrastructure/appearance';
import { useCurrentWorkspace } from '@/infrastructure/contexts/WorkspaceContext';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';

import { useSceneManager } from '@/app/hooks/useSceneManager';
import type { SceneTabId } from '@/app/components/SceneBar/types';
import { useMiniAppStore } from './miniAppStore';
import { openMiniAppConversation } from './miniAppConversation';
import { useI18n } from '@/infrastructure/i18n';
import { pickLocalizedString } from './utils/pickLocalizedString';
import MiniAppCustomizeEntry from './customization/MiniAppCustomizeEntry';
import MiniAppCustomizePanel from './customization/MiniAppCustomizePanel';
import MiniAppDraftPreview from './customization/MiniAppDraftPreview';
import { useMiniAppCustomizeHotspot } from './customization/useMiniAppCustomizeHotspot';
import MiniAppRunner from './components/MiniAppRunner';
import SparkPortalSlot from './components/SparkPortalSlot';
import { useSparkPortalStore } from './sparkPortalStore';
import './MiniAppScene.scss';
import { cleanupSparkSurfaces, isMiniAppClosing } from './miniAppLifecycle';
import { useSceneStore } from '@/app/stores/sceneStore';

import { SceneChromeContribution } from '@/app/components/SceneTopBar/SceneChrome';
import { MiniAppChromeActions } from './components/MiniAppChromeActions';
import { MiniAppActionTooltip } from './components/MiniAppActionTooltip';
import { openSparkInTile } from './sparkSurfaceLauncher';
import { openSparkPipWindow } from './sparkPipClient';

const log = createLogger('SparkScene');
const SPARK_REFRESH_EVENTS = [
  'spark-updated',
  'spark-recompiled',
  'spark-rolled-back',
  'spark-worker-restarted',
] as const;

interface MiniAppSceneProps {
  appId: string;
  isActive?: boolean;
}

const MiniAppScene: React.FC<MiniAppSceneProps> = ({ appId, isActive = true }) => {
  const notification = useNotification();
  const markCustomizationActive = useMiniAppStore((state) => state.markCustomizationActive);
  const markCustomizationIdle = useMiniAppStore((state) => state.markCustomizationIdle);
  const composerClaim = useMiniAppStore((state) => state.composerClaims[appId]);
  const { current: appearance } = useAppearance();
  const appearanceMode = appearance?.mode ?? 'dark';
  const { workspace, workspacePath } = useCurrentWorkspace();
  const initialPath = useRef(workspacePath || null).current;
  const { closeScene } = useSceneManager();
  const { t, currentLanguage } = useI18n('scenes/spark');

  const chromeActionRef = useRef<((actionId: string) => void) | null>(null);
  const [contentReady, setContentReady] = useState(false);
  const [app, setApp] = useState<Spark | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [strictRuntime, setStrictRuntime] = useState(false);
  const [key, setKey] = useState(0);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [customizeNotice, setCustomizeNotice] = useState<string | null>(null);
  const [customizePreview, setCustomizePreview] = useState<{
    draft: SparkDraft;
    previewKey: number;
  } | null>(null);

  useEffect(() => {
    return () => markCustomizationIdle(appId);
  }, [appId, markCustomizationIdle]);

  useEffect(() => {
    setCustomizePreview(null);
  }, [appId]);

  useEffect(() => {
    if (customizeOpen) {
      markCustomizationActive(appId);
      return;
    }

    markCustomizationIdle(appId);
  }, [appId, customizeOpen, markCustomizationActive, markCustomizationIdle]);

  const load = useCallback(async (id: string) => {
    const scope = getActiveSurfaceScope();
    if (isMiniAppClosing(id, scope) || !useSceneStore.getState().openTabs.some(tab => tab.id === `spark:${id}`)) return;
    setLoading(true);
    setContentReady(false);
    setError(null);
    try {
      const loaded = await sparkAPI.getSpark(id, appearanceMode, initialPath || undefined);
      if (!scope.isCurrent() || isMiniAppClosing(id, scope)) return;
      useMiniAppStore.getState().upsertApp(loaded);
      if (!loaded.compiled_html?.trim()) {
        log.error('Spark loaded without compiled_html', { appId: id });
        setError('Spark compiled_html is empty');
        setApp(null);
        return;
      }
      setStrictRuntime(loaded.runtime_profile === 'market_strict');
      setApp(loaded);
    } catch (err) {
      log.error('Failed to load spark', err);
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, [appearanceMode, initialPath]);

  const markReady = useCallback(() => {
    setContentReady(true);
  }, []);

  useEffect(() => {
    if (appId) {
      void load(appId);
    }
  }, [appId, load]);

  useEffect(() => {
    const tabId = `spark:${appId}` as SceneTabId;
    const shouldHandle = (payload?: { id?: string; sparkId?: string }) =>
      payload?.id === appId || payload?.sparkId === appId;
    const refresh = () => {
      setKey((value) => value + 1);
      useSparkPortalStore.getState().bumpReloadEpoch(appId);
      void load(appId);
    };

    const refreshUnlisteners = SPARK_REFRESH_EVENTS.map((eventName) =>
      api.listen<{ id?: string; sparkId?: string }>(eventName, (payload) => {
        if (shouldHandle(payload)) {
          refresh();
        }
      }),
    );
    const unlistenDeleted = api.listen<{ id?: string; sparkId?: string }>('spark-deleted', (payload) => {
      if (shouldHandle(payload)) {
        const store = useMiniAppStore.getState();
        store.setApps(store.apps.filter(candidate => candidate.id !== appId));
        cleanupSparkSurfaces(appId);
        closeScene(tabId);
      }
    });

    return () => {
      refreshUnlisteners.forEach((unlisten) => unlisten());
      unlistenDeleted();
    };
  }, [appId, closeScene, load]);

  const handleOpenCustomize = useCallback(() => {
    setCustomizeNotice(null);
    setCustomizeOpen(true);
  }, []);

  useMiniAppCustomizeHotspot({
    enabled: Boolean(app) && !customizeOpen,
    onOpen: handleOpenCustomize,
  });

  const appName = app ? pickLocalizedString(app, currentLanguage, 'name') : t('title');
  const hasConversation = Boolean(composerClaim || app?.permissions?.agent?.enabled
    && (!strictRuntime || app.permissions.host?.chat_composer));

  return (
    <div
      className="miniapp-scene"
      data-miniapp-id={appId}
      data-spark-id={appId}
      data-openbitfun-scene="miniapp"
      data-openbitfun-part="root"
      data-openbitfun-state={customizeOpen ? 'customizing' : undefined}
    >
      <SceneChromeContribution sceneId={`spark:${appId}`}>
        <div className="miniapp-scene__header-actions" data-openbitfun-scene="miniapp" data-openbitfun-part="header">
          <MiniAppChromeActions actions={app?.chrome?.titlebar?.actions ?? []} locale={currentLanguage}
            disabled={!contentReady || loading} onAction={actionId => chromeActionRef.current?.(actionId)} />
          {hasConversation && <MiniAppActionTooltip content={t('scene.conversation')} disabled={!composerClaim?.sessionId}>
            <IconButton size="xs" disabled={!composerClaim?.sessionId} aria-label={t('scene.conversation')}
              icon={<Icon glyph={MessageSquare} size="sm" />} onClick={() => openMiniAppConversation(appId)} />
          </MiniAppActionTooltip>}
          <MiniAppCustomizeEntry size="xs" disabled={!app || loading} onOpen={handleOpenCustomize} />
          <MiniAppActionTooltip content="塞进分屏 (Tile)" disabled={!app || loading}>
            <IconButton
              size="xs"
              disabled={!app || loading}
              aria-label="塞进分屏 (Tile)"
              icon={<Icon glyph={Columns2} size="sm" />}
              onClick={() => openSparkInTile(appId, { title: appName })}
            />
          </MiniAppActionTooltip>
          <MiniAppActionTooltip content="画中画 (PiP)" disabled={!app || loading}>
            <IconButton
              size="xs"
              disabled={!app || loading}
              aria-label="画中画 (PiP)"
              icon={<Icon glyph={PictureInPicture2} size="sm" />}
              onClick={() => void openSparkPipWindow({ appId, title: appName }).catch((err: unknown) => {
                notification.error(`画中画打开失败：${err instanceof Error ? err.message : String(err)}`);
              })}
            />
          </MiniAppActionTooltip>
        </div>
      </SceneChromeContribution>
      <div className={[
        'miniapp-scene__content',
        customizeOpen && app && 'miniapp-scene__content--customizing',
      ].filter(Boolean).join(' ')} data-openbitfun-scene="miniapp" data-openbitfun-part="content">
        {loading && !app && (
          <div className="miniapp-scene__loading" data-openbitfun-scene="miniapp" data-openbitfun-part="loading">
            <Loader2 size={28} className="miniapp-scene__spinning" strokeWidth={1.5} />
            <span>{t('scene.loading')}</span>
          </div>
        )}
        {error && !app && (
          <div className="miniapp-scene__error" data-openbitfun-scene="miniapp" data-openbitfun-part="error">
            <AlertTriangle size={32} strokeWidth={1.5} />
            <p>{t('scene.loadFailed', { error })}</p>
            <Button variant="outline" size="sm" onClick={() => void load(appId)}>
              {t('scene.retry')}
            </Button>
          </div>
        )}
        {app && (
          <div className="miniapp-scene__runner-shell" data-openbitfun-scene="miniapp" data-openbitfun-part="runner">
            {loading && (
              <div className="miniapp-scene__refresh-overlay" role="status" aria-live="polite">
                <Loader2 size={20} className="miniapp-scene__spinning" strokeWidth={1.5} />
              </div>
            )}
            {app.spark_surfaces?.background_audio ? (
              <SparkPortalSlot
                app={app}
                surface="stage"
                isActive={isActive && !customizePreview && !loading}
                strictRuntime={strictRuntime}
                workspacePath={initialPath}
                onReady={markReady}
                chromeActionRef={chromeActionRef}
              />
            ) : (
              <MiniAppRunner
                key={`${app.id}-${key}`}
                app={app}
                strictRuntime={strictRuntime}
                workspacePath={initialPath}
                onReady={markReady}
                chromeActionRef={chromeActionRef}
              />
            )}
            {customizePreview && (
              <div className="miniapp-scene__preview-stage" role="region" aria-label={t('customize.previewTitle')} data-openbitfun-scene="miniapp" data-openbitfun-part="preview">
                <div className="miniapp-scene__preview-stage-header">
                  <div>
                    <span className="miniapp-scene__preview-stage-title">{t('customize.previewTitle')}</span>
                    <small className="miniapp-scene__preview-stage-hint">{t('customize.previewHint')}</small>
                  </div>
                  <Tooltip content={t('customize.hidePreview')}>
                    <IconButton
                      size="sm"
                      onClick={() => setCustomizePreview(null)}
                      aria-label={t('customize.hidePreview')}
                      icon={<Icon name="xmark" size="lg" />}
                    />
                  </Tooltip>
                </div>
                <div className="miniapp-scene__preview-stage-body">
                  <MiniAppDraftPreview
                    draft={customizePreview.draft}
                    previewKey={customizePreview.previewKey}
                    strictRuntime={strictRuntime}
                  />
                </div>
              </div>
            )}
          </div>
        )}
        {customizeNotice && (
          <div className="miniapp-scene__customize-notice" role="status" data-openbitfun-scene="miniapp" data-openbitfun-part="notice">
            <Icon name="check-circle" size="md" />
            <span>{customizeNotice}</span>
          </div>
        )}
        {app && (
          <MiniAppCustomizePanel
            open={customizeOpen}
            app={app}
            appName={appName}
            appearanceMode={appearanceMode}
            workspaceId={workspace?.id}
            workspacePath={workspacePath || undefined}
            remoteConnectionId={workspace?.connectionId}
            remoteSshHost={workspace?.sshHost}
            previewOpen={Boolean(customizePreview)}
            onPreviewChange={setCustomizePreview}
            onClose={() => setCustomizeOpen(false)}
            onApplied={(updatedApp) => {
              setApp(updatedApp);
              setKey((value) => value + 1);
            useSparkPortalStore.getState().bumpReloadEpoch(appId);
              setCustomizeNotice(t('customize.applySaved'));
            }}
          />
        )}
      </div>
    </div>
  );
};

export default MiniAppScene;
