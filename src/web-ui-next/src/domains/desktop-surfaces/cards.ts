/** The desktop surfaces have different capabilities. A card renderer opens
 * only the zero-id, role-checked client; the settings panel opens the manager.
 * No main-shell stores, general bridge, or bootstrap belongs in this module. */
export { createDesktopCardClient, createDesktopCardManager, getDesktopSurfaceRole } from '@/daemon-sdk/domains/desktop-surfaces/desktopCards';
export type { DesktopCardChangedPayload, DesktopCardClient, DesktopCardList, DesktopCardManager,
  DesktopCardRecord, DesktopSurfaceRole } from '@/daemon-sdk/domains/desktop-surfaces/desktopCards';
