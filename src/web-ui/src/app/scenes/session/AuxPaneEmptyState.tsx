import { ConductorInspector } from './ConductorInspector';

export function AuxPaneEmptyState({ workspacePath, sessionId }: { workspacePath?: string; sessionId: string | null }) {
  return (
    <div className="openbitfun-aux-pane__empty-state" data-openbitfun-component="aux-pane" data-openbitfun-part="emptyState">
      <ConductorInspector workspacePath={workspacePath} sessionId={sessionId} />
    </div>
  );
}
