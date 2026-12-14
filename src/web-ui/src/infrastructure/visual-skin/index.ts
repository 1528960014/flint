import { useSyncExternalStore } from 'react';
import { skinRuntime } from './runtimeInstance';

export * from './types';
export * from './archive';
export * from './contract';
export * from './validator';
export * from './parser';
export * from './storage';
export * from './runtime';
export { skinRuntime };

export function useVisualSkin() {
  const snapshot = useSyncExternalStore(
    listener => skinRuntime.subscribe(listener),
    () => skinRuntime.getSnapshot(),
    () => skinRuntime.getSnapshot(),
  );
  return {
    ...snapshot,
    watchProjection: skinRuntime.watchProjection,
    skins: snapshot.catalog,
    activate: (id: string) => skinRuntime.activate(id),
    deactivate: () => skinRuntime.deactivate(),
    preview: (id: string) => skinRuntime.preview(id),
    cancelPreview: () => skinRuntime.cancelPreview(),
    importPackage: (source: ArrayBuffer) => skinRuntime.importPackage(source),
    remove: (id: IDBValidKey) => skinRuntime.remove(id),
  };
}
