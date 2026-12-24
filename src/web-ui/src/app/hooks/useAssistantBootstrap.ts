import { useEffect } from 'react';
import { workspaceAPI } from '@/infrastructure/api/service-api/WorkspaceAPI';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { useI18n } from '@/infrastructure/i18n';
import { sessionComposerStore } from '@/flow_chat/store/sessionComposerStore';
import { isProjectedSessionEmpty } from '@/flow_chat/utils/flowChatTurnIdentity';
import type { Session } from '@/flow_chat/types/flow-chat';
import { sessionWorkspaceId } from '@/flow_chat/utils/sessionWorkspace';
import { createLogger } from '@/shared/utils/logger';

const log = createLogger('AssistantBootstrap');

function extractBootstrapErrorReason(filePath: string, message: string): string {
  // 剔除包含 BOOTSTRAP.md 的完整路径片段（兼顾前缀错误如 "Remote file does not exist: /.../BOOTSTRAP.md"
  // 与后缀错误如 "Failed to read '/abs/ENOENT/BOOTSTRAP.md': Permission denied"），防止路径中的 ENOENT 干扰判定
  let reason = message
    .replace(/(['"])[^'"]*BOOTSTRAP\.md\1/g, '')
    .replace(/(?:[A-Za-z]:)?(?:[\\/][^\r\n:'"]*)*[\\/]?BOOTSTRAP\.md/g, '');
  const variants = new Set<string>([
    filePath,
    filePath.replace(/\\/g, '/'),
    filePath.replace(/\//g, '\\'),
  ]);
  for (const variant of variants) {
    if (variant) {
      reason = reason.split(variant).join('');
    }
  }
  return reason;
}

function isMissingBootstrapError(filePath: string, message: string): boolean {
  const reason = extractBootstrapErrorReason(filePath, message);
  if (/permission denied|access is denied|\beacces\b|\beperm\b|os error (?:5|13)\b/i.test(reason)) {
    return false;
  }
  return /does not exist|no such file|file not found|cannot find the file|os error 2\b|\benoent\b/i.test(reason);
}

/** Offer bootstrap as an editable draft. Only the composer may submit it. */
export function useAssistantBootstrap(
  session: Session | undefined,
  onDraftReady: (value: string) => void,
  isAssistantWorkspace: boolean,
): void {
  const { t } = useI18n('common');
  const scope = getActiveSurfaceScope();
  const sessionId = session?.sessionId;
  // The session's workspace ID owns the read; the root is only used to build
  // the BOOTSTRAP.md path inside it.
  const workspaceId = sessionWorkspaceId(session);
  const workspacePath = session?.workspacePath;
  const needsBootstrap = isAssistantWorkspace && session
    && isProjectedSessionEmpty(session)
    && !session.lastSubmittedMode
    && !session.config.dispatchTarget
    && !session.config.dispatchJobId;

  useEffect(() => {
    if (!needsBootstrap || !sessionId || !workspaceId || !workspacePath) return;
    const composer = sessionComposerStore.getState();
    const draft = composer.getDraft(sessionId);
    // An edited or explicitly cleared draft belongs to the user, including on reopen.
    if (draft.updatedAt || draft.value || draft.contexts.length) return;

    let cancelled = false;
    const requestScope = getActiveSurfaceScope();
    const bootstrapPath = `${workspacePath.replace(/[\\/]+$/, '')}/BOOTSTRAP.md`;
    void (async () => {
      try {
        // 先轻量探测存在性，避免已删除 BOOTSTRAP.md 的助理触发 read_file_content 报错
        const exists = await workspaceAPI.workspacePathExists(workspaceId, bootstrapPath);
        if (!exists || cancelled || !requestScope.isCurrent()) return;
        // 区分普通文件与目录/特殊条目，避免将同名目录误判为引导模板；携带 assistantBootstrapProbe 消除 TOCTOU 静默窗口
        const metadata = await workspaceAPI.getWorkspaceFileMetadata(workspaceId, bootstrapPath, {
          assistantBootstrapProbe: true,
        });
        if (cancelled || !requestScope.isCurrent()) return;
        if (!metadata.isFile) {
          log.warn('Skipping assistant bootstrap because BOOTSTRAP.md is not a regular file', {
            sessionId,
            workspaceId,
            isDir: metadata.isDir,
          });
          return;
        }
        // 仅在确认是普通文件后验证可读性（不可读/权限错误会抛出并保留诊断日志）
        await workspaceAPI.readWorkspaceFile(workspaceId, bootstrapPath, undefined, undefined, {
          assistantBootstrapProbe: true,
        });
        if (cancelled || !requestScope.isCurrent()) return;
        const latest = sessionComposerStore.getState().getDraft(sessionId);
        if (latest.updatedAt !== draft.updatedAt || latest.value || latest.contexts.length) return;
        onDraftReady(t('nav.sessions.assistantBootstrapDraft'));
        sessionComposerStore.getState().setPrefill(
          sessionId, t('nav.sessions.assistantBootstrapDraft'), 'assistant-bootstrap', requestScope.surfaceId,
        );
      } catch (error) {
        if (cancelled || !requestScope.isCurrent()) return;
        // Completed assistants no longer have BOOTSTRAP.md (including TOCTOU deletion). Other failures remain diagnosable.
        const message = error instanceof Error ? error.message : String(error);
        if (!isMissingBootstrapError(bootstrapPath, message)) {
          log.warn('Failed to prepare assistant bootstrap draft', { sessionId, workspaceId, error });
        }
      }
    })();
    return () => { cancelled = true; };
  }, [needsBootstrap, onDraftReady, scope.epoch, sessionId, t, workspaceId, workspacePath]);
}
