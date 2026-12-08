import {
  Button,
  captureConfirmationAnchor,
  ConfirmDialog,
  type ConfirmationAnchor,
} from '@openbitfun/ui';
import { saveDesktopDialog } from '@/infrastructure/desktop-host';
import { Camera, Download, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { SparkMeta } from '@/infrastructure/api/service-api/SparkAPI';
import { getActiveSurfaceScope, LOCAL_SURFACE_ID } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { useI18n } from '@/infrastructure/i18n';
import { useNotification } from '@/shared/notification-system';
import { formatBytes } from '@/shared/utils/format';
import {
  buildSparkBundleExportRequest,
  sparkRuntimeApi,
  type SparkSnapshotSummary,
} from '@/features/sparks-runtime/sparkRuntimeApi';
import './SparkRuntimePanel.scss';

interface SparkRuntimePanelProps {
  app: SparkMeta;
  className?: string;
}

interface PendingRollback {
  versionId: string;
  revision: number;
  anchor: ConfirmationAnchor | undefined;
}

export function SparkRuntimePanel({ app, className }: SparkRuntimePanelProps) {
  const { t, formatDate } = useI18n('scenes/spark');
  const notification = useNotification();
  const titleId = useId();
  const requestSequence = useRef(0);
  const [snapshots, setSnapshots] = useState<SparkSnapshotSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [pendingRollback, setPendingRollback] = useState<PendingRollback | null>(null);
  const canExport = isDesktopRuntime() && getActiveSurfaceScope().surfaceId === LOCAL_SURFACE_ID;

  const loadSnapshots = useCallback(async () => {
    const sequence = ++requestSequence.current;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await sparkRuntimeApi.listSnapshots(app.id);
      if (sequence !== requestSequence.current) return;
      setSnapshots(next);
    } catch (error) {
      if (sequence !== requestSequence.current) return;
      setSnapshots([]);
      setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }, [app.id]);

  useEffect(() => {
    void loadSnapshots();
    return () => {
      requestSequence.current += 1;
    };
  }, [loadSnapshots]);

  const handleCapture = async () => {
    setCapturing(true);
    try {
      const version = await sparkRuntimeApi.captureSnapshot(app.id, 'manual');
      notification.success(t('runtime.captureSucceeded', { revision: version.revision }));
      await loadSnapshots();
    } catch (error) {
      notification.error(t('runtime.captureFailed', {
        error: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      setCapturing(false);
    }
  };

  const handleRollback = async () => {
    if (!pendingRollback) return;
    try {
      const result = await sparkRuntimeApi.rollbackSnapshot(app.id, pendingRollback.versionId);
      notification.success(t('runtime.rollbackSucceeded', {
        revision: pendingRollback.revision,
        restored: result.restoredFiles.length,
        removed: result.removedFiles.length,
      }));
      setPendingRollback(null);
      await loadSnapshots();
    } catch (error) {
      setPendingRollback(null);
      notification.error(t('runtime.rollbackFailed', {
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  };

  const handleExport = async () => {
    if (!canExport) return;
    let archivePath: string | null;
    try {
      archivePath = await saveDesktopDialog({
        title: t('runtime.exportTitle'),
        defaultPath: `${app.id}.spark`,
        filters: [{ name: t('runtime.bundleFilter'), extensions: ['spark'] }],
      });
    } catch (error) {
      notification.error(t('runtime.exportFailed', {
        error: error instanceof Error ? error.message : String(error),
      }));
      return;
    }
    if (!archivePath) return;

    setExporting(true);
    try {
      const result = await sparkRuntimeApi.exportBundle(
        buildSparkBundleExportRequest(app, archivePath),
      );
      notification.success(t('runtime.exportSucceeded', {
        path: result.archivePath,
        count: result.fileCount,
      }));
      if (result.warnings.length > 0) {
        notification.warning(t('runtime.exportWarnings', { count: result.warnings.length }));
      }
    } catch (error) {
      notification.error(t('runtime.exportFailed', {
        error: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      setExporting(false);
    }
  };

  return (
    <section
      className={`spark-runtime-panel${className ? ` ${className}` : ''}`}
      aria-labelledby={titleId}
      aria-busy={loading || undefined}
      data-openbitfun-component="spark-runtime-panel"
      data-openbitfun-part="root"
      data-testid="spark-runtime-panel"
    >
      <header className="spark-runtime-panel__header">
        <div className="spark-runtime-panel__intro">
          <h3 id={titleId} className="spark-runtime-panel__title">{t('runtime.title')}</h3>
          <p className="spark-runtime-panel__description">{t('runtime.description')}</p>
        </div>
        <div className="spark-runtime-panel__actions">
          <Button
            variant="outline"
            size="sm"
            loading={capturing}
            disabled={exporting}
            leadingIcon={<Camera size={15} />}
            onClick={() => void handleCapture()}
            data-testid="spark-snapshot-capture"
          >
            {t('runtime.capture')}
          </Button>
          {canExport && (
          <Button
            variant="outline"
            size="sm"
            loading={exporting}
            disabled={capturing}
            leadingIcon={<Download size={15} />}
            onClick={() => void handleExport()}
            data-testid="spark-snapshot-export"
          >
            {t('runtime.export')}
          </Button>
          )}
        </div>
      </header>

      {loadError ? (
        <p className="spark-runtime-panel__error" role="alert">
          {t('runtime.loadFailed', { error: loadError })}
        </p>
      ) : loading ? (
        <p className="spark-runtime-panel__empty" role="status">{t('runtime.loading')}</p>
      ) : snapshots.length === 0 ? (
        <p className="spark-runtime-panel__empty">{t('runtime.empty')}</p>
      ) : (
        <ul className="spark-runtime-panel__list">
          {snapshots.map(snapshot => (
            <li
              key={snapshot.versionId}
              className="spark-runtime-panel__item"
              data-testid={`spark-snapshot-row-${snapshot.versionId}`}
            >
              <div className="spark-runtime-panel__item-copy">
                <div className="spark-runtime-panel__item-heading">
                  <strong>{t('runtime.revision', { revision: snapshot.revision })}</strong>
                  <span className="spark-runtime-panel__reason">{snapshot.reason}</span>
                </div>
                <span className="spark-runtime-panel__meta">
                  {formatDate(snapshot.createdAtMs, { dateStyle: 'medium', timeStyle: 'short' })}
                  {' · '}
                  {t('runtime.snapshotMeta', {
                    files: snapshot.fileCount,
                    size: formatBytes(snapshot.totalBytes),
                  })}
                </span>
              </div>
              <Button
                variant="quiet"
                size="sm"
                leadingIcon={<RotateCcw size={14} />}
                onClick={event => setPendingRollback({
                  versionId: snapshot.versionId,
                  revision: snapshot.revision,
                  anchor: captureConfirmationAnchor(event.currentTarget),
                })}
                data-testid={`spark-snapshot-rollback-${snapshot.versionId}`}
              >
                {t('runtime.rollback')}
              </Button>
            </li>
          ))}
        </ul>
      )}

      <ConfirmDialog
        open={pendingRollback !== null}
        anchor={pendingRollback?.anchor}
        type="warning"
        confirmDanger
        title={t('runtime.rollbackTitle')}
        message={t('runtime.rollbackMessage', { revision: pendingRollback?.revision ?? 0 })}
        confirmText={t('runtime.rollbackConfirm')}
        cancelText={t('runtime.rollbackCancel')}
        onOpenChange={nextOpen => { if (!nextOpen) setPendingRollback(null); }}
        onConfirm={handleRollback}
        testId="spark-snapshot-rollback-confirm"
      />
    </section>
  );
}
