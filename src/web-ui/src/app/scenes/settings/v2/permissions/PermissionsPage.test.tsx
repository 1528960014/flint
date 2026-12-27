// @vitest-environment jsdom
import React, { act, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettingsStore } from '../../settingsStore';
import PermissionsPage from './PermissionsPage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  getOptionalConfig: vi.fn(),
  setConfig: vi.fn(),
  saveConfig: vi.fn(),
  confirmDanger: vi.fn(),
  getCredStatus: vi.fn(),
  saveCred: vi.fn(),
  clearCred: vi.fn(),
  emit: vi.fn(),
  notify: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  lastRulesProps: null as null | { isOpen: boolean; rules: unknown[]; onSave: (r: unknown[]) => Promise<boolean> },
}));

vi.mock('@/infrastructure/config/hooks/useConfigSeed', () => ({
  useConfigSeed: () => ({ loaded: false, get: (_k: string, d: unknown) => d }),
}));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: {
    getOptionalConfig: mocks.getOptionalConfig,
    setConfig: mocks.setConfig,
  },
}));
vi.mock('@/infrastructure/config/services/PermissionConfigService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/config/services/PermissionConfigService')>();
  return {
    ...actual,
    permissionConfigService: { saveConfig: mocks.saveConfig },
  };
});
vi.mock('@/infrastructure/api/service-api/ConfigAPI', () => ({
  configAPI: {
    getDecisionModelCredentialStatus: mocks.getCredStatus,
    saveDecisionModelCredential: mocks.saveCred,
    clearDecisionModelCredential: mocks.clearCred,
  },
}));
vi.mock('@/infrastructure/confirm-dialog', () => ({ confirmDanger: mocks.confirmDanger }));
vi.mock('@/infrastructure/event-bus', () => ({ globalEventBus: { emit: mocks.emit } }));
vi.mock('@/shared/notification-system', () => ({
  useNotification: () => mocks.notify,
  notificationService: mocks.notify,
}));
vi.mock('@/infrastructure/config/components/ModelSelectPresentation', () => ({
  useModelSelectPresentation: () => ({
    buildModelOption: (m: { id: string; name?: string }) => ({ value: m.id, label: m.name ?? m.id }),
  }),
}));
vi.mock('@/infrastructure/config/components/GlobalPermissionRulesDialog', () => ({
  GlobalPermissionRulesDialog: (props: { isOpen: boolean; rules: unknown[]; onSave: (r: unknown[]) => Promise<boolean> }) => {
    mocks.lastRulesProps = props;
    return props.isOpen ? <div data-testid="rules-dialog" /> : null;
  },
}));
vi.mock('@/infrastructure/config/components/common', () => ({
  ConfigLoadingState: () => <div data-testid="loading" />,
  ConfigRetryState: ({ message, onRetry }: { message: string; onRetry: () => void }) => (
    <button type="button" data-testid="retry" onClick={onRetry}>{message}</button>
  ),
}));
vi.mock('@/infrastructure/peer-device/deviceSurface', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/peer-device/deviceSurface')>();
  const scope = { epoch: 1, surfaceId: 'local', isCurrent: () => true, assertCurrent: () => undefined, key: (...p: string[]) => p.join(':') };
  return { ...actual, getActiveSurfaceScope: () => scope };
});
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en-US' } }) };
});
vi.mock('@openbitfun/ui', () => {
  const wrap = ({ children }: PropsWithChildren) => <>{children}</>;
  return {
    Button: ({ children, disabled, onClick }: React.ComponentProps<'button'>) => (
      <button type="button" disabled={disabled} onClick={onClick}>{children}</button>
    ),
    Input: ({ size: _s, ...props }: React.ComponentProps<'input'>) => <input {...props} />,
    StatusPill: ({ children }: PropsWithChildren) => <span data-pill>{children}</span>,
    Switch: ({ checked, disabled, onChange, 'aria-label': label }: React.ComponentProps<'input'>) => (
      <input type="checkbox" role="switch" aria-label={label} checked={Boolean(checked)} disabled={disabled} onChange={onChange} />
    ),
    Select: ({ value, placeholder, options, onValueChange, 'aria-label': label }: {
      value: string; placeholder?: string; options: { value: string; label: string }[]; onValueChange: (v: string) => void; 'aria-label': string;
    }) => (
      <div data-select={label} data-value={value} data-placeholder={placeholder}>
        {options.map(opt => (
          <button key={opt.value} type="button" data-option={opt.value} onClick={() => onValueChange(opt.value)}>
            {opt.label}
          </button>
        ))}
      </div>
    ),
    Combobox: ({ value }: { value: string }) => <div data-combobox value={value} />,
    Tooltip: wrap,
  };
});

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
}

describe('PermissionsPage v2', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.lastRulesProps = null;
    useSettingsStore.setState({ activePageId: 'ai.permissions', location: undefined });
    mocks.confirmDanger.mockResolvedValue(false);
    mocks.saveConfig.mockResolvedValue(undefined);
    mocks.setConfig.mockResolvedValue(undefined);
    mocks.getCredStatus.mockResolvedValue({ configured: false });
    mocks.getOptionalConfig.mockImplementation(async (path: string) => {
      if (path === 'tool_permissions') return { policy: { rules: [{ id: 'r1' }] } };
      if (path === 'ai.models') return [];
      if (path === 'ai.default_models') return {};
      if (path === 'ai.decision_model') return null;
      if (path === 'app.flow_chat.show_permission_mode_control') return true;
      if (path === 'app.hooks') return { enabled: true, project_hooks_enabled: false };
      return null;
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('never auto-writes on unset preset and blocks unconfirmed full_access / project hooks', async () => {
    await act(async () => { root.render(<PermissionsPage />); });
    await flush();

    const modeSelect = host.querySelector('[data-select="permissionPolicy.mode"]')!;
    expect(modeSelect.getAttribute('data-value')).toBe('');
    expect(modeSelect.getAttribute('data-placeholder')).toBe('Not set');
    expect(mocks.saveConfig).not.toHaveBeenCalled();

    await act(async () => {
      modeSelect.querySelector<HTMLButtonElement>('[data-option="full_access"]')!.click();
    });
    await flush();
    expect(mocks.confirmDanger).toHaveBeenCalledTimes(1);
    expect(mocks.saveConfig).not.toHaveBeenCalled();
    expect(mocks.notify.error).not.toHaveBeenCalled();

    const hooksToggle = host.querySelector<HTMLInputElement>('input[aria-label="Allow project-level hooks (global)"]')!;
    await act(async () => { hooksToggle.click(); });
    await flush();
    expect(mocks.confirmDanger).toHaveBeenCalledTimes(2);
    expect(mocks.confirmDanger.mock.calls[1][1]).toContain('ALL workspaces');
    expect(mocks.setConfig).not.toHaveBeenCalled();
  });

  it('locks project hooks switch when app.hooks read fails and preserves approval strategy when changing model kind', async () => {
    mocks.getOptionalConfig.mockImplementation(async (path: string) => {
      if (path === 'tool_permissions') return { policy: { preset: 'ask', rules: [] }, approval: { strategy: 'interactive', model_kind: 'chat', chat_model_id: 'fast', timeout_ms: 30000, on_ask: 'user', on_error: 'ask' } };
      if (path === 'ai.models') return [];
      if (path === 'ai.default_models') return {};
      if (path === 'ai.decision_model') return null;
      if (path === 'app.flow_chat.show_permission_mode_control') return true;
      if (path === 'app.hooks') throw new Error('disk unreadable');
      return null;
    });
    await act(async () => { root.render(<PermissionsPage />); });
    await flush();

    const hooksToggle = host.querySelector<HTMLInputElement>('input[aria-label="Allow project-level hooks (global)"]')!;
    expect(hooksToggle.disabled).toBe(true);
    expect(host.textContent).toContain('Could not read app.hooks');

    const decisionRow = host.querySelector<HTMLButtonElement>('[data-setting-row="permissions.approval"]')!;
    await act(async () => { decisionRow.click(); });
    await flush();
    const kindSelect = host.querySelector('[data-select="permissionPolicy.approvalModelKind"]')!;
    await act(async () => {
      kindSelect.querySelector<HTMLButtonElement>('[data-option="decision"]')!.click();
    });
    await flush();
    expect(mocks.saveConfig).not.toHaveBeenCalled();
    expect(mocks.setConfig).toHaveBeenCalledWith(
      'tool_permissions.approval',
      expect.objectContaining({ model_kind: 'decision', strategy: 'interactive' }),
    );
  });

  it('saves global rules via rules-only path and opens decision model subpage with independent credential check', async () => {
    await act(async () => { root.render(<PermissionsPage />); });
    await flush();

    const rulesRow = host.querySelector<HTMLButtonElement>('[data-setting-row="permissions.rules"]')!;
    await act(async () => { rulesRow.click(); });
    await flush();
    expect(host.querySelector('[data-testid="rules-dialog"]')).toBeTruthy();

    await act(async () => { await mocks.lastRulesProps!.onSave([{ id: 'r2' }]); });
    expect(mocks.setConfig).toHaveBeenCalledWith('tool_permissions.policy.rules', [{ id: 'r2' }]);
    expect(mocks.saveConfig).not.toHaveBeenCalled();

    const decisionRow = host.querySelector<HTMLButtonElement>('[data-setting-row="permissions.approval"]')!;
    await act(async () => { decisionRow.click(); });
    await flush();
    expect(useSettingsStore.getState().location?.subPage).toBe('decision-model');

    const kindSelect = host.querySelector('[data-select="permissionPolicy.approvalModelKind"]')!;
    await act(async () => {
      kindSelect.querySelector<HTMLButtonElement>('[data-option="decision"]')!.click();
    });
    await flush();
    expect(mocks.getCredStatus).toHaveBeenCalled();
    expect(host.textContent).toContain('Not configured');
  });
});
