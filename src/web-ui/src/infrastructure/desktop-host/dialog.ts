import { getDesktopHostBridge } from './runtime';
import type {
  DesktopMessageDialogOptions,
  DesktopOpenDialogOptions,
  DesktopSaveDialogOptions,
} from './types';

type TauriDialogModule = typeof import('@tauri-apps/plugin-dialog');
let tauriDialogPromise: Promise<TauriDialogModule> | null = null;

function loadTauriDialog(): Promise<TauriDialogModule> {
  if (!tauriDialogPromise) {
    tauriDialogPromise = import('@tauri-apps/plugin-dialog');
  }
  return tauriDialogPromise;
}

export async function openDesktopDialog(
  options?: DesktopOpenDialogOptions,
): Promise<string | string[] | null> {
  const bridge = getDesktopHostBridge();
  if (bridge?.dialog) {
    return bridge.dialog.open(options);
  }
  const tauriDialog = await loadTauriDialog();
  return tauriDialog.open(options);
}

export async function saveDesktopDialog(
  options?: DesktopSaveDialogOptions,
): Promise<string | null> {
  const bridge = getDesktopHostBridge();
  if (bridge?.dialog) {
    return bridge.dialog.save(options);
  }
  const tauriDialog = await loadTauriDialog();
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
  const tauriDialog = await loadTauriDialog();
  await tauriDialog.message(message, options);
}
