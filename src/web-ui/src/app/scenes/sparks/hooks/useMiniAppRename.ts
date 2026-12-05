import { useCallback, useState } from 'react';
import type { MiniAppMeta } from '@/infrastructure/api/service-api/MiniAppAPI';
import { miniAppAPI } from '@/infrastructure/api/service-api/MiniAppAPI';
import { useI18n } from '@/infrastructure/i18n';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { useMiniAppStore } from '../miniAppStore';

const log = createLogger('useMiniAppRename');

export function useMiniAppRename(onRenamed?: (updated: MiniAppMeta) => void) {
  const { t } = useI18n('scenes/spark');
  const notification = useNotification();
  const upsertApp = useMiniAppStore((state) => state.upsertApp);
  const [renamingIds, setRenamingIds] = useState<string[]>([]);

  const renameApp = useCallback(async (appId: string, nextName: string | null): Promise<MiniAppMeta | null> => {
    setRenamingIds((prev) => (prev.includes(appId) ? prev : [...prev, appId]));
    try {
      const updated = await miniAppAPI.renameMiniApp(appId, nextName);
      upsertApp(updated);
      onRenamed?.(updated);
      return updated;
    } catch (error) {
      log.error('Failed to rename Spark', { appId, error });
      notification.error(t('card.renameFailed', { error: String(error) }));
      return null;
    } finally {
      setRenamingIds((prev) => prev.filter((id) => id !== appId));
    }
  }, [notification, onRenamed, t, upsertApp]);

  return { renameApp, renamingIds };
}
