import {
  Button,
  ScrollArea,
  Dialog,
  DialogBody,
  DialogClose,
  DialogHeader,
  DialogHeading,
  DialogTitle,
} from '@openbitfun/ui';
import { AlertTriangle } from 'lucide-react';
import React from 'react';
import { useI18n } from '@/infrastructure/i18n';
import { formatBytes } from '@/shared/utils/format';
import type { SparkBundleInspectResponse } from '@/features/sparks-runtime/sparkRuntimeApi';
import './SparkBundleImportDialog.scss';

interface SparkBundleImportDialogProps {
  inspection: SparkBundleInspectResponse | null;
  importing?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export const SparkBundleImportDialog: React.FC<SparkBundleImportDialogProps> = ({
  inspection,
  importing = false,
  onCancel,
  onConfirm,
}) => {
  const { t } = useI18n('scenes/spark');
  const review = inspection?.review;
  const manifest = review?.manifest;

  return (
    <Dialog
      open={inspection !== null}
      onOpenChange={nextOpen => { if (!nextOpen && !importing) onCancel(); }}
      size="md"
      closeOnPointerOutside={!importing}
      data-testid="spark-import-dialog"
    >
      <DialogHeader>
        <DialogHeading>
          <DialogTitle>{t('bundleImport.title')}</DialogTitle>
        </DialogHeading>
        <DialogClose />
      </DialogHeader>
      <DialogBody className="spark-bundle-import">
        {review && manifest ? (
          <div
            className="spark-bundle-import__body"
            data-openbitfun-component="spark-bundle-import"
            data-openbitfun-part="root"
          >
            <div className="spark-bundle-import__notice">
              <AlertTriangle size={20} aria-hidden="true" />
              <p>{t('bundleImport.body')}</p>
            </div>

            <dl className="spark-bundle-import__summary">
              <div><dt>{t('bundleImport.name')}</dt><dd>{manifest.name}</dd></div>
              <div><dt>{t('bundleImport.id')}</dt><dd><code>{manifest.id}</code></dd></div>
              <div><dt>{t('bundleImport.version')}</dt><dd>{manifest.version}</dd></div>
              <div>
                <dt>{t('bundleImport.size')}</dt>
                <dd>{t('bundleImport.fileSummary', {
                  files: review.files.length,
                  size: formatBytes(review.totalBytes),
                })}</dd>
              </div>
              <div>
                <dt>{t('bundleImport.digest')}</dt>
                <dd title={review.archiveSha256}><code>{review.archiveSha256.slice(0, 16)}…</code></dd>
              </div>
            </dl>

            <section className="spark-bundle-import__section">
              <h4>{t('bundleImport.permissions')}</h4>
              {review.permissions.length === 0 ? (
                <p className="spark-bundle-import__none">{t('bundleImport.noPermissions')}</p>
              ) : (
                <ScrollArea className="spark-bundle-import__permission-list">
                  <ul className="spark-bundle-import__permissions">
                    {review.permissions.map(permission => (
                      <li
                        key={permission.permission}
                        data-testid={`spark-import-permission-${permission.permission}`}
                      >
                        <code>{permission.permission}</code>
                        <span>{permission.description}</span>
                      </li>
                    ))}
                  </ul>
                </ScrollArea>
              )}
            </section>

            {review.warnings.length > 0 ? (
              <section className="spark-bundle-import__section">
                <h4>{t('bundleImport.warnings')}</h4>
                <ul className="spark-bundle-import__warnings">
                  {review.warnings.map(warning => <li key={warning}>{warning}</li>)}
                </ul>
              </section>
            ) : null}

            <div className="spark-bundle-import__actions">
              <Button variant="fill" size="sm" onClick={onCancel} disabled={importing}>
                {t('bundleImport.cancel')}
              </Button>
              <Button
                variant="primary"
                tone="danger"
                size="sm"
                onClick={onConfirm}
                loading={importing}
                data-testid="spark-import-confirm"
              >
                {importing ? t('bundleImport.importing') : t('bundleImport.confirm')}
              </Button>
            </div>
          </div>
        ) : null}
      </DialogBody>
    </Dialog>
  );
};
