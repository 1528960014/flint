/**
 * File navigation actions for Modern FlowChat.
 */

import { useCallback } from 'react';
import path from 'path-browserify';
import { createLogger } from '@/shared/utils/logger';
import { notificationService } from '@/shared/notification-system';
import { fileTabManager } from '@/shared/services/FileTabManager';
import { type LineRange } from '@/shared/editor/LineRange';
import { hasNonFileUriScheme } from '@/shared/utils/pathUtils';
import {
  isSessionArtifactUriScheme,
  resolveSessionArtifactUri,
} from '@/infrastructure/markdown/sessionArtifactUri';
import { openFileThroughSession, sessionWorkspaceId } from '../../session-drivers/sessionFileNavigation';

const log = createLogger('useFlowChatFileActions');

interface UseFlowChatFileActionsOptions {
  sessionId?: string;
  workspacePath?: string;
  onFileViewRequest?: (filePath: string, fileName: string, lineRange?: LineRange) => void;
}

export function useFlowChatFileActions({
  sessionId,
  workspacePath,
  onFileViewRequest,
}: UseFlowChatFileActionsOptions) {
  const handleFileViewRequest = useCallback((
    filePath: string,
    fileName: string,
    lineRange?: LineRange,
  ) => {
    log.debug('File view request', {
      filePath,
      fileName,
      hasLineRange: !!lineRange,
      hasExternalCallback: !!onFileViewRequest,
    });

    if (openFileThroughSession(sessionId, filePath, fileName, lineRange)) {
      return;
    }

    const ownerWorkspaceId = sessionWorkspaceId(sessionId);
    let resolvedFilePath = filePath;
    if (isSessionArtifactUriScheme(filePath)) {
      const rewritten = resolveSessionArtifactUri(filePath, {
        workspaceId: ownerWorkspaceId,
        sessionId,
      });
      if (!rewritten) {
        log.warn('Rejected invalid or unresolved session artifact URI', {
          filePath,
          sessionId,
          workspaceId: ownerWorkspaceId,
        });
        notificationService.error(`Unable to resolve artifact URI: ${filePath}`);
        return;
      }
      resolvedFilePath = rewritten;
    }

    if (onFileViewRequest) {
      onFileViewRequest(resolvedFilePath, fileName, lineRange);
      return;
    }

    let absoluteFilePath = resolvedFilePath;
    const isWindowsAbsolutePath = /^[A-Za-z]:[\\/]/.test(resolvedFilePath);
    const isProtocolPath = hasNonFileUriScheme(resolvedFilePath);

    if (!isProtocolPath && !isWindowsAbsolutePath && !path.isAbsolute(resolvedFilePath) && workspacePath) {
      absoluteFilePath = path.join(workspacePath, resolvedFilePath);
      log.debug('Converted relative path to absolute', {
        relative: resolvedFilePath,
        absolute: absoluteFilePath,
      });
    }

    try {
      fileTabManager.openFile({
        filePath: absoluteFilePath,
        fileName,
        workspaceId: ownerWorkspaceId,
        workspacePath,
        jumpToRange: lineRange,
        mode: 'agent',
      });
    } catch (error) {
      log.error('File navigation failed', error);
      notificationService.error(`Unable to open file: ${absoluteFilePath}`);
    }
  }, [sessionId, onFileViewRequest, workspacePath]);

  return {
    handleFileViewRequest,
  };
}
