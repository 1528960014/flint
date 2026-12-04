import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const channelSyncPanelAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'channel-sync-panel',
  parts: [
    { id: 'root' },
    { id: 'header' },
    { id: 'status' },
    { id: 'notice' },
    { id: 'form' },
    { id: 'field' },
    { id: 'actions' },
    { id: 'models' },
    { id: 'modelList' },
    { id: 'modelItem' },
    { id: 'targets' },
    { id: 'targetList' },
    { id: 'targetItem' },
    { id: 'preview' },
    { id: 'previewItem' },
    { id: 'diff' },
    { id: 'apply' },
    { id: 'applied' },
  ],
  facets: [
    {
      id: 'status',
      attribute: 'data-openbitfun-status',
      values: ['idle', 'fetching', 'testing', 'previewing', 'applying'],
    },
  ],
};
