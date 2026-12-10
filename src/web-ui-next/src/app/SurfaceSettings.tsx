import { lazy } from 'react';
import type { SettingsTabId } from '@/domains/contracts/navigation';
import { DesktopCardsSettingsPanel, VoiceSettingsPanel } from '@/scenes/desktop-surfaces';
const RemoteSettings = lazy(() => import('./RemoteSettings'));

const ParitySettings = lazy(() => import('@/scenes/settings/ParitySettings'));
const Plugins = lazy(() => import('@/scenes/parity-extras/PluginPanels').then(m => ({default:m.PluginPanels})));
export default function SurfaceSettings({tab}: {tab:SettingsTabId}) {
  if (tab === 'remote' || tab === 'devices') return <RemoteSettings devices={tab==='devices'}/>;
  if (tab === 'voice') return <VoiceSettingsPanel />;
  if (tab === 'cards') return <DesktopCardsSettingsPanel />;
  if (tab === 'tools.modules') return <Plugins />;
  return <ParitySettings tab={tab} />;
}
