import { useCallback } from 'react';
import { systemAPI } from '@/infrastructure/api/service-api/SystemAPI';
import { createLogger } from '@/shared/utils/logger';
import { parsePullRequestUrl } from '@/shared/utils/pullRequestLinks';

const log = createLogger('FlowChatHttpLink');

export function useFlowChatHttpLinkClick(_workspaceId?: string, _workspacePath?: string) {
  return useCallback((url: string, _event: React.MouseEvent<HTMLAnchorElement>): boolean => {
    const target = parsePullRequestUrl(url);
    if (!target) return false;

    void systemAPI.openExternal(url).catch(error => {
      log.error('Failed to open pull request URL', { url, error });
    });
    return true;
  }, []);
}
