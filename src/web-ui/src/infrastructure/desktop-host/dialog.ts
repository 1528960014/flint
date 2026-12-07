import * as tauriDialog from '@tauri-apps/plugin-dialog';
import { getDesktopHostBridge } from './runtime';
import type {
  DesktopMessageDialogOptions,
  DesktopOpenDialogOptions,
  DesktopSaveDialogOptions,
} from './types';

export function openDesktopDialog(
  options?: DesktopOpenDialogOptions,
): Promise<string | string[] | null> {
  const bridge = getDesktopHostBridge();
  if (bridge?.dialog) {
    return bridge.dialog.open(options);
  }
  return tauriDialog.open(options);
}

export function saveDesktopDialog(
  options?: DesktopSaveDialogOptions,
): Promise<string | null> {
  const bridge = getDesktopHostBridge();
  if (bridge?.dialog) {
    return bridge.dialog.save(options);
  }
  return tauriDialog.save(options);
}

export async function showDesktopMessage(
  message: string,
  options?: DesktopMessageDialogOptions,
): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge?.dialog?.message) {
    await bridge.dialog.message(message, options);
    return;
  }
  await tauriDialog.message(message, options);
}
