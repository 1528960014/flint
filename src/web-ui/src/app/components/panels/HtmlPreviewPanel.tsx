import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { AlertTriangle } from 'lucide-react';
import { LoadingState } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { isElectronDesktopHost } from '@/infrastructure/desktop-host/runtime';
import { htmlPreviewApi, type HtmlPreviewCreateResponse } from '@/infrastructure/api/htmlPreviewApi';
import {
  getActiveSurfaceScope,
  isSurfaceChangedError,
  onSurfaceActivated,
} from '@/infrastructure/peer-device/deviceSurface';
import { createLogger } from '@/shared/utils/logger';

const log = createLogger('HtmlPreviewPanel');

export interface HtmlPreviewPanelProps {
  isActive: boolean;
  filePath: string;
  workspaceId: string;
}

const HtmlPreviewContent: React.FC<HtmlPreviewPanelProps> = ({
  filePath,
  workspaceId,
}) => {
  const { t } = useTranslation('common');
  const [allowScripts, setAllowScripts] = useState(false);
  const [preview, setPreview] = useState<HtmlPreviewCreateResponse>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let cancelled = false;
    let sessionId: string | undefined;
    const release = (id: string) => {
      void htmlPreviewApi
        .release(id)
        .catch((reason) => log.warn('Failed to release HTML preview', reason));
    };
    setPreview(undefined);
    setError(undefined);
    void htmlPreviewApi
      .create({ filePath, workspaceId, ...(allowScripts ? { allowScripts: true } : {}) })
      .then((result) => {
        if (cancelled) {
          release(result.sessionId);
          return;
        }
        sessionId = result.sessionId;
        setPreview(result);
      })
      .catch((reason: unknown) => {
        if (!cancelled && !isSurfaceChangedError(reason)) {
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      });

    return () => {
      cancelled = true;
      if (sessionId) release(sessionId);
    };
  }, [filePath, workspaceId, allowScripts]);

  if (error) {
    return (
      <div className="openbitfun-html-preview__error" style={{ padding: 16, display: 'flex', gap: 8, alignItems: 'center' }}>
        <AlertTriangle size={16} />
        <span>{error}</span>
      </div>
    );
  }
  if (!preview) {
    return (
      <div className="openbitfun-html-preview__loading" style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <LoadingState size="md">{t('loading.scenes')}</LoadingState>
      </div>
    );
  }
  if (isElectronDesktopHost() && preview.confinedPreview !== true) {
    return <div role="alert">{t('htmlPreview.updateRequired')}</div>;
  }
  // An older gateway cannot opt into scripts; the response must acknowledge
  // this specific confined session. Never relax an already loaded iframe.
  const scriptsEnabled = allowScripts && preview.confinedPreview === true && preview.scriptsAllowed === true;
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      {preview.confinedPreview === true && <label>
        <input type="checkbox" checked={allowScripts} onChange={event => {
          setPreview(undefined);
          setAllowScripts(event.target.checked);
        }} />
        {t('htmlPreview.allowScripts')}
      </label>}
      <iframe
        key={preview.sessionId}
        src={preview.url}
        title={filePath || 'HTML Preview'}
        style={{ width: '100%', height: '100%', border: 'none', background: '#ffffff' }}
        sandbox={scriptsEnabled ? 'allow-scripts' : ''}
        referrerPolicy="no-referrer"
      />
    </div>
  );
};

const HtmlPreviewPanel: React.FC<HtmlPreviewPanelProps> = (props) => {
  const surface = useSyncExternalStore(
    onSurfaceActivated,
    getActiveSurfaceScope,
    getActiveSurfaceScope,
  );
  return (
    <HtmlPreviewContent
      key={surface.key(surface.epoch, props.workspaceId, props.filePath)}
      {...props}
    />
  );
};

export default HtmlPreviewPanel;
