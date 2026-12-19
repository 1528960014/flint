/**
 * SparkTilePanel — mounts a Spark inside any Workbench / AuxPane split tile (`surface=tile`).
 */
import React, { useCallback, useEffect, useState } from 'react';
import { Icon, IconButton, Tooltip } from '@openbitfun/ui';
import {
  AlertTriangle,
  Loader2,
  Maximize2,
  PictureInPicture2,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { sparkAPI, type Spark } from '@/infrastructure/api/service-api/SparkAPI';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { useAppearance } from '@/infrastructure/appearance';
import { useCurrentWorkspace } from '@/infrastructure/contexts/WorkspaceContext';
import { useI18n } from '@/infrastructure/i18n';
import { createLogger } from '@/shared/utils/logger';
import MiniAppRunner from './MiniAppRunner';
import SparkPortalSlot from './SparkPortalSlot';
import { useSparkPortalStore } from '../sparkPortalStore';
import { useMiniAppStore } from '../miniAppStore';
import { cleanupSparkSurfaces } from '../miniAppLifecycle';
import { pickLocalizedString } from '../utils/pickLocalizedString';
import { openSparkInStage } from '../sparkSurfaceLauncher';
import { openSparkPipWindow } from '../sparkPipClient';
import './SparkTilePanel.scss';

const log = createLogger('SparkTilePanel');

export interface SparkTilePanelProps {
  appId: string;
  isActive?: boolean;
  workspacePath?: string | null;
}

const SparkTilePanel: React.FC<SparkTilePanelProps> = ({
  appId,
  isActive = true,
  workspacePath: boundWorkspacePath,
}) => {
  const { current: appearance } = useAppearance();
  const appearanceMode = appearance?.mode ?? 'dark';
  const { workspacePath } = useCurrentWorkspace();
  const { currentLanguage } = useI18n('scenes/spark');

  const [app, setApp] = useState<Spark | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const effectiveWorkspacePath = boundWorkspacePath ?? workspacePath ?? undefined;

  const loadApp = useCallback(async () => {
    if (!appId) return;
    setLoading(true);
    setError(null);
    try {
      const loaded = await sparkAPI.getMiniApp(appId, appearanceMode, effectiveWorkspacePath);
      useMiniAppStore.getState().upsertApp(loaded);
      if (!loaded.compiled_html?.trim()) {
        setError('Spark compiled HTML is empty');
        setApp(null);
        return;
      }
      setApp(loaded);
    } catch (err) {
      log.error('Failed to load Spark for tile surface', { appId, err });
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, [appId, appearanceMode, effectiveWorkspacePath]);

  useEffect(() => {
    void loadApp();
  }, [loadApp]);

  useEffect(() => {
    const matches = (payload?: { id?: string; sparkId?: string }) =>
      payload?.id === appId || payload?.sparkId === appId;
    const refreshEvents = ['spark-updated', 'spark-recompiled', 'spark-rolled-back'] as const;
    const unlisteners = refreshEvents.map((eventName) =>
      api.listen<{ id?: string; sparkId?: string }>(eventName, (payload) => {
        if (matches(payload)) {
          setReloadKey((k) => k + 1);
          useSparkPortalStore.getState().bumpReloadEpoch(appId);
          void loadApp();
        }
      }),
    );
    const unlistenDeleted = api.listen<{ id?: string; sparkId?: string }>('spark-deleted', (payload) => {
      if (matches(payload)) {
        setApp(null);
        setError('Spark has been removed');
        cleanupSparkSurfaces(appId);
      }
    });
    return () => {
      unlisteners.forEach((unlisten) => unlisten());
      unlistenDeleted();
    };
  }, [appId, loadApp]);

  const title = app
    ? app.display_name?.trim() || pickLocalizedString(app, currentLanguage, 'name')
    : appId;

  const handleOpenPip = useCallback(() => {
    void openSparkPipWindow({
      appId,
      title,
    });
  }, [appId, title]);

  return (
    <div
      className="spark-tile-panel"
      data-openbitfun-component="spark-surfaces"
      data-openbitfun-part="tilePanel"
      data-spark-id={appId}
      data-spark-surface="tile"
    >
      <div className="spark-tile-panel__header" data-openbitfun-component="spark-surfaces" data-openbitfun-part="tileHeader">
        <div className="spark-tile-panel__title-group">
          <Sparkles size={14} className="spark-tile-panel__icon" />
          <span className="spark-tile-panel__title" title={title}>
            {title}
          </span>
          <span className="spark-tile-panel__badge">Spark</span>
        </div>
        <div className="spark-tile-panel__actions" data-openbitfun-component="spark-surfaces" data-openbitfun-part="tileActions">
          <Tooltip content="弹出画中画 (PiP)">
            <IconButton
              size="xs"
              aria-label="弹出画中画 (PiP)"
              icon={<Icon glyph={PictureInPicture2} size="sm" />}
              onClick={handleOpenPip}
            />
          </Tooltip>
          <Tooltip content="在主舞台打开">
            <IconButton
              size="xs"
              aria-label="在主舞台打开"
              icon={<Icon glyph={Maximize2} size="sm" />}
              onClick={() => openSparkInStage(appId)}
            />
          </Tooltip>
          <Tooltip content="刷新">
            <IconButton
              size="xs"
              aria-label="刷新"
              icon={<Icon glyph={RefreshCw} size="sm" />}
              onClick={() => {
                setReloadKey((k) => k + 1);
                useSparkPortalStore.getState().bumpReloadEpoch(appId);
                void loadApp();
              }}
            />
          </Tooltip>
        </div>
      </div>

      <div className="spark-tile-panel__body" data-openbitfun-component="spark-surfaces" data-openbitfun-part="tileBody">
        {loading && !app && (
          <div className="spark-tile-panel__state">
            <Loader2 size={20} className="spark-tile-panel__spin" />
            <span>正在加载 Spark…</span>
          </div>
        )}
        {error && !app && (
          <div className="spark-tile-panel__state spark-tile-panel__state--error">
            <AlertTriangle size={20} />
            <span>{error}</span>
          </div>
        )}
        {app && (
          app.spark_surfaces?.background_audio ? (
            <SparkPortalSlot
              app={app}
              surface="tile"
              isActive={isActive}
              strictRuntime={app.runtime_profile === 'market_strict'}
              workspacePath={effectiveWorkspacePath ?? null}
            />
          ) : (
            <MiniAppRunner
              key={`${app.id}-tile-${reloadKey}`}
              app={app}
              surface="tile"
              strictRuntime={app.runtime_profile === 'market_strict'}
              workspacePath={effectiveWorkspacePath ?? null}
            />
          )
        )}
      </div>
    </div>
  );
};

export default SparkTilePanel;
