import { useSyncExternalStore } from 'react';
import { moduleRegistry } from './modules';

export function useFlintModules() {
  return useSyncExternalStore(moduleRegistry.subscribe, moduleRegistry.getSnapshot, moduleRegistry.getSnapshot);
}
