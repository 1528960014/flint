import { useMiniAppCatalogSync } from './hooks/useMiniAppCatalogSync';

/** Hydrates and keeps the Spark catalog synchronized in the main Flint window. */
export function MiniAppPresence() {
  useMiniAppCatalogSync();
  return null;
}
