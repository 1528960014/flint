import { SETTINGS_PAGE_MANIFESTS } from '../settingsRegistry';
import { createCatalog } from './index';

export const FLINT_SETTINGS_CATALOG = createCatalog(SETTINGS_PAGE_MANIFESTS);
export type CatalogRow = typeof FLINT_SETTINGS_CATALOG[number];
export const byId = new Map(FLINT_SETTINGS_CATALOG.map(row => [row.id, row]));
