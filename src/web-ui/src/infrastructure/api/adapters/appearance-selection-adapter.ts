import { invokeDesktopHost, isElectronDesktopHost } from '@/infrastructure/desktop-host';
import { isTauriRuntime } from '@/infrastructure/runtime';
import { configAPI } from '../service-api/ConfigAPI';
import { createTauriCommandError } from '../errors/TauriCommandError';

const SELECTION_PATH = 'appearance.selection';
const TEMPERATURE_PATH = 'appearance.temperature';
const PREVIEW_STORAGE_KEY = 'openbitfun_appearance_selection';

function readPreviewSelection(): string | undefined {
  try {
    return typeof localStorage !== 'undefined'
      ? localStorage.getItem(PREVIEW_STORAGE_KEY) ?? undefined
      : undefined;
  } catch {
    return undefined;
  }
}

function writePreviewSelection(selection: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PREVIEW_STORAGE_KEY, selection);
    }
  } catch {
    // Ignore storage failures in restricted preview contexts.
  }
}

function isPreviewOfflineError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /WebSocket connection failed/i.test(message);
}

function isUnsupportedTemperatureFieldError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  const missingConfigPath = message.includes('not found:')
    && message.includes('config path')
    && message.includes(`'${TEMPERATURE_PATH}'`);
  const unknownField = message.includes('unknown field') && message.includes('temperature');
  return missingConfigPath || unknownField;
}

/**
 * A theme belongs to the window's installation, including while it renders a
 * peer. Use the existing local config shape/commands so older installs remain
 * readable; never send appearance selection through the selected peer adapter.
 * Server/Web keeps its existing config owner via the web transport, falling
 * back to localStorage only when standalone browser preview has no WebSocket daemon.
 */
export const appearanceSelectionPersistence = {
  async read(): Promise<unknown> {
    if (!isElectronDesktopHost() && !isTauriRuntime()) {
      try {
        const configured = await configAPI.getConfig(SELECTION_PATH, { skipRetryOnNotFound: true });
        return configured ?? readPreviewSelection();
      } catch (error) {
        if (isPreviewOfflineError(error)) return readPreviewSelection();
        throw error;
      }
    }
    try {
      return await invokeDesktopHost('get_config', {
        request: { path: SELECTION_PATH, skipRetryOnNotFound: true },
      });
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
      if (message.includes('not found:') && message.includes('config path')
        && message.includes(`'${SELECTION_PATH}'`)) return undefined;
      throw createTauriCommandError('get_config', error, { path: SELECTION_PATH });
    }
  },

  async write(selection: string): Promise<void> {
    if (!isElectronDesktopHost() && !isTauriRuntime()) {
      try {
        await configAPI.setConfig(SELECTION_PATH, selection);
        writePreviewSelection(selection);
      } catch (error) {
        if (isPreviewOfflineError(error)) {
          writePreviewSelection(selection);
          return;
        }
        throw error;
      }
      return;
    }
    try {
      await invokeDesktopHost('set_config', { request: { path: SELECTION_PATH, value: selection } });
    } catch (error) {
      throw createTauriCommandError('set_config', error, { path: SELECTION_PATH });
    }
  },

  async readTemperature(): Promise<'cool' | 'warm' | undefined> {
    if (!isElectronDesktopHost() && !isTauriRuntime()) return undefined;
    try {
      const value = await invokeDesktopHost('get_config', {
        request: { path: TEMPERATURE_PATH, skipRetryOnNotFound: true },
      });
      return value === 'cool' || value === 'warm' ? value : undefined;
    } catch (error) {
      if (isUnsupportedTemperatureFieldError(error)) return undefined;
      throw createTauriCommandError('get_config', error, { path: TEMPERATURE_PATH });
    }
  },

  async writeTemperature(temperature: 'cool' | 'warm'): Promise<boolean> {
    if (!isElectronDesktopHost() && !isTauriRuntime()) return false;
    try {
      await invokeDesktopHost('set_config', { request: { path: TEMPERATURE_PATH, value: temperature } });
      return true;
    } catch (error) {
      // 仅对明确不支持 `appearance.temperature` 字段的旧宿主降级，不吞真实写入/权限/RPC 失败。
      if (isUnsupportedTemperatureFieldError(error)) return false;
      throw createTauriCommandError('set_config', error, { path: TEMPERATURE_PATH });
    }
  },
};
