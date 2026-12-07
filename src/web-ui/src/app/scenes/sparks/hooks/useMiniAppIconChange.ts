import { useCallback, useState } from 'react';
import type { SparkMeta } from '@/infrastructure/api/service-api/SparkAPI';
import { sparkAPI } from '@/infrastructure/api/service-api/SparkAPI';
import { useI18n } from '@/infrastructure/i18n';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { useMiniAppStore } from '../miniAppStore';

const log = createLogger('useMiniAppIconChange');

export function useMiniAppIconChange(onChanged?: (updated: SparkMeta) => void) {
  const { t } = useI18n('scenes/spark');
  const notification = useNotification();
  const upsertApp = useMiniAppStore((state) => state.upsertApp);
  const [updatingIds, setUpdatingIds] = useState<string[]>([]);

  const changeIcon = useCallback(async (appId: string, nextIcon: string): Promise<SparkMeta | null> => {
    setUpdatingIds((prev) => (prev.includes(appId) ? prev : [...prev, appId]));
    try {
      const updated = await sparkAPI.setMiniAppIcon(appId, nextIcon);
      upsertApp(updated);
      onChanged?.(updated);
      return updated;
    } catch (error) {
      log.error('Failed to update Spark icon', { appId, nextIcon, error });
      notification.error(t('iconPicker.saveFailed', { error: String(error) }));
      return null;
    } finally {
      setUpdatingIds((prev) => prev.filter((id) => id !== appId));
    }
  }, [notification, onChanged, t, upsertApp]);

  return { changeIcon, updatingIds };
}
