import { useMemo, useRef, useSyncExternalStore } from 'react';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { configManager } from '../services/ConfigManager';

/** Seed a form only from a complete, trusted snapshot for the active device scope. */
export function useConfigSeed(paths: readonly string[]) {
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  const pathsKey = paths.join('\0');
  const snapshotRef = useRef<{
    epoch: number;
    pathsKey: string;
    seed: { loaded: boolean; get<T>(path: string, fallback: T): T };
  } | null>(null);

  return useMemo(() => {
    if (snapshotRef.current && snapshotRef.current.epoch === scope.epoch && snapshotRef.current.pathsKey === pathsKey) {
      return snapshotRef.current.seed;
    }
    const loaded = paths.every(path => configManager.hasCachedConfig(path));
    const values = new Map(paths.map(path => [path, loaded ? configManager.getCachedConfig(path) : undefined]));
    const seed = {
      loaded,
      get<T>(path: string, fallback: T): T {
        const value = values.get(path);
        return value === undefined ? fallback : value as T;
      },
    };
    snapshotRef.current = { epoch: scope.epoch, pathsKey, seed };
    return seed;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.epoch, pathsKey]);
}
