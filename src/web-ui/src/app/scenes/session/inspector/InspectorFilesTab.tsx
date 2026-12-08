import React, { Suspense, lazy } from 'react';
import { FolderOpen } from 'lucide-react';
import { Button, OverflowText } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import type { WorkspaceInfo } from '@/shared/types';

const LazyFilesPanel = lazy(() => import('@/app/components/panels/FilesPanel'));

export interface InspectorFilesTabProps {
  workspace: WorkspaceInfo | null;
  workspaceName: string;
  canOpen: boolean;
  onBrowseFiles: () => void;
}

export const InspectorFilesTab: React.FC<InspectorFilesTabProps> = ({
  workspace,
  workspaceName,
  canOpen,
  onBrowseFiles,
}) => {
  const { t } = useI18n('components');
  const displayName = (workspace && workspaceName) || t('canvas.empty.title');
  const showEmbeddedTree = Boolean(canOpen && workspace && isDesktopRuntime());

  return (
    <div className="flint-conductor-inspector__files-pane" data-testid="inspector-files-pane">
      <div className="flint-conductor-inspector__files-strip">
        <div className="flint-conductor-inspector__files-strip-meta">
          <OverflowText className="flint-conductor-inspector__info-value">
            {displayName}
          </OverflowText>
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={!canOpen}
          onClick={onBrowseFiles}
          leadingIcon={<FolderOpen size={12} aria-hidden="true" />}
        >
          {t('canvas.empty.browseFiles')}
        </Button>
      </div>

      {showEmbeddedTree ? (
        <div className="flint-conductor-inspector__files-tree-host">
          <Suspense
            fallback={(
              <div className="flint-conductor-inspector__empty-note">
                <span>{t('inspector.loadingFiles')}</span>
              </div>
            )}
          >
            <LazyFilesPanel
              workspace={workspace}
              workspacePath={workspace?.rootPath}
              searchStateKey={workspace ? `inspector-files:${workspace.id}` : undefined}
              hideHeader
            />
          </Suspense>
        </div>
      ) : (
        <div className="flint-conductor-inspector__panel-section">
          {workspace?.rootPath && (
            <div className="flint-conductor-inspector__path-preview" title={workspace.rootPath}>
              {workspace.rootPath}
            </div>
          )}
          {!canOpen && (
            <p className="flint-conductor-inspector__muted-copy">
              {t('inspector.filesUnavailable')}
            </p>
          )}
        </div>
      )}
    </div>
  );
};

export default InspectorFilesTab;
