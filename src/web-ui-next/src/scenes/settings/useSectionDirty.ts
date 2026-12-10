import { useEffect } from 'react';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';

export function useSectionDirty(key: string, dirty: boolean) {
  useEffect(() => {
    const store = useSettingsConfigStore.getState();
    if (!!store.dirtySections[key] !== dirty) store.setSectionDirty(key, dirty);
    return () => {
      if (useSettingsConfigStore.getState().dirtySections[key]) store.setSectionDirty(key, false);
    };
  }, [key, dirty]);
}
