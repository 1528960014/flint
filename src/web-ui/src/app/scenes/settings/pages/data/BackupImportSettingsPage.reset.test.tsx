// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BackupImportSettingsPage from './BackupImportSettingsPage';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(), invoke: vi.fn(), success: vi.fn(), error: vi.fn(),
  clearCache: vi.fn(), unsafeReset: vi.fn(),
}));
vi.mock('@/infrastructure/confirm-dialog', () => ({ confirmDanger: mocks.confirm }));
vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({ api: { invoke: mocks.invoke } }));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: { clearCache: mocks.clearCache, resetConfig: mocks.unsafeReset },
}));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => mocks }));
vi.mock('@/shared/utils/logger', () => ({ createLogger: () => ({ error: vi.fn() }) }));
vi.mock('../shared/SettingsPage', () => ({ SettingsPage: ({ children }: React.PropsWithChildren) => <>{children}</> }));
vi.mock('../shared/useSettingsSectionAnchor', () => ({ useSettingsSectionAnchor: (id: string) => 'settings-section-' + id }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: { path?: string; detail?: string }) => values?.path ?? values?.detail ?? key }),
}));

describe('safe full reset', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.clearAllMocks();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    act(() => root.render(<BackupImportSettingsPage />));
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  async function clickReset() {
    const button = Array.from(host.querySelectorAll('button')).find(b => b.textContent === 'backupImport.resetBtn')!;
    await act(async () => button.click());
  }

  it('never invokes the host if cancelled', async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    await clickReset();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('uses the atomic host operation once and reports its backup file', async () => {
    mocks.confirm.mockResolvedValueOnce(true);
    mocks.invoke.mockResolvedValueOnce({ backupPath: '/config/backups/original.json' });
    await clickReset();
    expect(mocks.invoke).toHaveBeenCalledWith('reset_config_with_backup', { request: {} }, { retries: 0 });
    expect(mocks.clearCache).toHaveBeenCalledOnce();
    expect(mocks.success).toHaveBeenCalledWith('/config/backups/original.json');
  });

  it.each(['backup directory is not writable', 'method not found'])('fails closed: %s', async detail => {
    mocks.confirm.mockResolvedValueOnce(true);
    mocks.invoke.mockRejectedValueOnce({ message: detail });
    await clickReset();
    expect(mocks.error).toHaveBeenCalledWith(detail);
    expect(mocks.success).not.toHaveBeenCalled();
    expect(mocks.unsafeReset).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it('resolves the legacy import anchor to the real JSON file picker', () => {
    expect(host.querySelector('#settings-section-external-import input[type="file"]')).not.toBeNull();
  });
});
