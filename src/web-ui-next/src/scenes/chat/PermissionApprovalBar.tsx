import { ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import {
  respondToPermission,
  type PermissionUserDecision,
} from '@/domains/chat-engine';
import {
  useChatInteractionStore,
  type PendingPermissionItem,
} from '@/domains/stores/chatInteractionStore';
import { Button } from '@/ui';

export interface PermissionApprovalBarProps {
  sessionId: string;
}

export function PermissionApprovalBar({ sessionId }: PermissionApprovalBarProps) {
  const permissionOrder = useChatInteractionStore(state => state.permissionOrder);
  const pendingPermissionsById = useChatInteractionStore(state => state.pendingPermissionsById);
  const [submittingId, setSubmittingId] = useState<string | null>(null);

  const activePermission: PendingPermissionItem | null = (() => {
    for (const id of permissionOrder) {
      const item = pendingPermissionsById[id];
      if (item && item.sessionId === sessionId) {
        return item;
      }
    }
    return null;
  })();

  if (!activePermission) return null;

  const isBusy = submittingId === activePermission.requestId;

  const handleDecision = (decision: PermissionUserDecision): void => {
    setSubmittingId(activePermission.requestId);
    void respondToPermission(activePermission, decision)
      .catch(() => {})
      .finally(() => {
        setSubmittingId(prev => (prev === activePermission.requestId ? null : prev));
      });
  };

  return (
    <div
      role="region"
      aria-label="工具执行权限审批"
      className="mx-auto mb-2 w-full max-w-3xl px-5"
    >
      <div className="rounded-xl border border-warning/40 bg-warning/10 p-3 text-xs text-text shadow-sm">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            <div className="min-w-0 space-y-1">
              <div className="font-medium text-text">
                需要确认执行工具：<span className="font-mono text-accent">{activePermission.toolName}</span>
              </div>
              {activePermission.description ? (
                <p className="m-0 text-text-muted">{activePermission.description}</p>
              ) : null}
              {activePermission.commandPreview || activePermission.filePath ? (
                <pre className="m-0 max-h-24 overflow-auto rounded-lg bg-code-bg px-2.5 py-1.5 font-mono text-[11px] text-text border-[length:var(--flint-hairline)] border-code-border">
                  {activePermission.commandPreview ?? activePermission.filePath}
                </pre>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              variant="danger"
              size="sm"
              disabled={isBusy}
              onClick={() => handleDecision('deny')}
            >
              Deny
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={isBusy}
              onClick={() => handleDecision('allow_always')}
            >
              Allow Always
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={isBusy}
              onClick={() => handleDecision('allow_once')}
            >
              Allow Once
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
