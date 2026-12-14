import React from 'react';
import { lazyWithRecovery } from '@/shared/utils/lazyWithRecovery';

const ConductorInspector = lazyWithRecovery(() =>
  import('./ConductorInspector').then(module => ({ default: module.ConductorInspector }))
);

export function AuxPaneEmptyState({ workspacePath, sessionId }: { workspacePath?: string; sessionId: string | null }) {
  return (
    <div className="openbitfun-aux-pane__empty-state" data-openbitfun-component="aux-pane" data-openbitfun-part="emptyState">
      <React.Suspense fallback={null}>
        <ConductorInspector workspacePath={workspacePath} sessionId={sessionId} />
      </React.Suspense>
    </div>
  );
}
