import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const mobileGatewaySettingsAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'mobile-gateway-settings',
  parts: [
    { id: 'root' },
    { id: 'headerActions' },
    { id: 'devices' },
    { id: 'qrModal' },
  ],
};
