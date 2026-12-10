// Safe to consult before bootstrap: no app/provider, main RPC client, event
// listener or media capture is constructed by importing this entry.
import { lazy } from 'react';

export { getDesktopSurfaceRole, type DesktopSurfaceRole } from '@/domains/desktop-surfaces/cards';
export type { VoiceCaptureSettings, VoiceIntent, VoiceTarget } from '@/domains/desktop-surfaces/voice/dictation';
export type { DesktopCardWindowRootProps } from './cards/DesktopCardWindowRoot';
export type { DesktopCardsSettingsPanelProps } from './cards/DesktopCardsSettingsPanel';
export type { ToolbarModeViewProps } from './toolbar/ToolbarModeView';
export type { VoiceComposerSlotProps } from './voice/VoiceComposerSlot';
export type { VoiceSettingsPanelProps } from './voice/VoiceSettingsPanel';
export type { VoiceRecordingBarProps } from './voice/VoiceRecordingBar';
export type { VoiceWaveformProps } from './voice/VoiceWaveform';

export const loadDesktopCardWindow = () => import('./cards/DesktopCardWindowRoot');
export const loadDesktopCardsSettings = () => import('./cards/DesktopCardsSettingsPanel');
export const loadToolbarMode = () => import('./toolbar');
export const loadVoiceComposer = () => import('./voice/VoiceComposerSlot');
export const loadVoiceSettings = () => import('./voice/VoiceSettingsPanel');

export const DesktopCardWindowRoot = lazy(() => loadDesktopCardWindow().then(m => ({ default: m.DesktopCardWindowRoot })));
export const DesktopCardsSettingsPanel = lazy(() => loadDesktopCardsSettings().then(m => ({ default: m.DesktopCardsSettingsPanel })));
export const ToolbarModeView = lazy(() => loadToolbarMode().then(m => ({ default: m.ToolbarModeView })));
export const VoiceComposerSlot = lazy(() => loadVoiceComposer().then(m => ({ default: m.VoiceComposerSlot })));
export const VoiceSettingsPanel = lazy(() => loadVoiceSettings().then(m => ({ default: m.VoiceSettingsPanel })));
export const VoiceRecordingBar = lazy(() => import('./voice/VoiceRecordingBar').then(m => ({ default: m.VoiceRecordingBar })));
export const VoiceWaveform = lazy(() => import('./voice/VoiceWaveform').then(m => ({ default: m.VoiceWaveform })));
