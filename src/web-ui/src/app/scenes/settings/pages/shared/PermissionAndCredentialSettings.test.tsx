// @vitest-environment jsdom
import React, { act, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PermissionsSettingsPage from '../ai/PermissionsSettingsPage';
import WebSearchSettingsPage from '../tools/WebSearchSettingsPage';

// Exercise the real useConfigSeed, permission normalizer and save service, with no host.
const host = vi.hoisted(() => {
  const surfaceListeners = new Set<() => void>();
  let epoch = 1;
  let currentScope = { surfaceId: 'local', epoch, isCurrent: () => epoch === 1 };
  const resetSurface = () => {
    epoch = 1;
    const myEpoch = epoch;
    currentScope = { surfaceId: 'local', epoch: myEpoch, isCurrent: () => epoch === myEpoch };
  };
  const switchSurface = (surfaceId: string) => {
    epoch += 1;
    const myEpoch = epoch;
    currentScope = { surfaceId, epoch: myEpoch, isCurrent: () => epoch === myEpoch };
    surfaceListeners.forEach(listener => listener());
  };
  return {
    warm: false,
    values: new Map<string, unknown>(),
    read: vi.fn(), write: vi.fn(), confirm: vi.fn(), emit: vi.fn(),
    decision: vi.fn(), saveDecision: vi.fn(), clear: vi.fn(),
    search: vi.fn(), saveSearch: vi.fn(), clearSearch: vi.fn(),
    t: (key: string) => key,
    getScope: () => currentScope,
    onSurfaceActivated: (listener: () => void) => {
      surfaceListeners.add(listener);
      return () => { surfaceListeners.delete(listener); };
    },
    resetSurface,
    switchSurface,
  };
});
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({ configManager: {
  hasCachedConfig: () => host.warm,
  getCachedConfig: (path: string) => host.values.get(path),
  getOptionalConfig: host.read,
  setConfig: host.write,
} }));
vi.mock('@/infrastructure/api/service-api/ConfigAPI', () => ({ configAPI: {
  getConfig: host.read, setConfig: host.write,
  getDecisionModelCredentialStatus: host.decision,
  saveDecisionModelCredential: host.saveDecision,
  clearDecisionModelCredential: host.clear,
  getWebSearchCredentialStatus: host.search,
  saveWebSearchCredential: host.saveSearch,
  clearWebSearchCredential: host.clearSearch,
} }));
vi.mock('@/infrastructure/peer-device/deviceSurface', () => ({
  getActiveSurfaceScope: () => host.getScope(),
  onSurfaceActivated: (listener: () => void) => host.onSurfaceActivated(listener),
}));
vi.mock('@/infrastructure/event-bus', () => ({ globalEventBus: { emit: host.emit } }));
vi.mock('@/infrastructure/confirm-dialog', () => ({ confirmDanger: host.confirm }));
vi.mock('@/shared/notification-system', () => ({ notificationService: { success: vi.fn(), error: vi.fn() }, useNotification: () => ({}) }));
vi.mock('@/shared/utils/logger', () => ({ createLogger: () => ({ error: vi.fn() }) }));
vi.mock('@/shared/utils/textSelection', () => ({ copyTextToClipboard: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: host.t, i18n: { language: 'en-US' } }) }));
vi.mock('@/infrastructure/i18n', () => ({ useI18n: () => ({ t: host.t, currentLanguage: 'en-US' }) }));
vi.mock('@/infrastructure/config/settingsDraftRegistry', () => ({ useSettingsDraft: vi.fn() }));
vi.mock('@/infrastructure/config/components/ModelSelectPresentation', () => ({ useModelSelectPresentation: () => ({ buildModelOption: vi.fn() }) }));
vi.mock('@/infrastructure/config/components/GlobalPermissionRulesDialog', () => ({
  GlobalPermissionRulesDialog: ({ isOpen, onSave }: { isOpen: boolean; onSave: (rules: unknown[]) => void }) => (
    isOpen ? <button onClick={() => onSave([{ action: 'edit', resource: '*', effect: 'ask' }])}>save rules</button> : null
  ),
}));
vi.mock('./SettingsPage', () => ({ SettingsPage: ({ children }: PropsWithChildren) => <>{children}</> }));
vi.mock('@/infrastructure/config/components/common', () => {
  const Frame = ({ children, description }: PropsWithChildren<{ description?: React.ReactNode }>) => <div>{description}{children}</div>;
  return {
    ConfigPageLayout: Frame, ConfigPageContent: Frame, ConfigPageSection: Frame, ConfigPageRow: Frame,
    ConfigActionBar: () => null, ConfigPageHeader: () => null, ConfigMessage: () => null,
    ConfigLoadingState: () => <span>loading</span>,
    ConfigRetryState: ({ message, onRetry }: { message: string; onRetry: () => void }) => <button onClick={onRetry}>{message}</button>,
  };
});
vi.mock('@openbitfun/ui', () => ({
  Button: 'button', Icon: () => null, Tooltip: () => null,
  IconButton: ({ 'aria-label': label, onClick, disabled }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button aria-label={label} onClick={onClick} disabled={disabled} />
  ),
  Input: 'input', Switch: () => null, Combobox: () => null, NumberInput: () => null,
  Select: ({ value, options, placeholder, onValueChange }: {
    value: string; options: { value: string }[]; placeholder?: string; onValueChange: (value: string) => void;
  }) => (
    <select value={value} onChange={event => onValueChange(event.target.value)}>
      <option value="" disabled>{placeholder}</option>
      {options.map(option => <option key={option.value} value={option.value}>{option.value}</option>)}
    </select>
  ),
}));

let container: HTMLDivElement;
let root: Root;
const render = (page = <PermissionsSettingsPage />) => act(async () => root.render(page));
const mode = () => container.querySelector('select')!;
const password = () => container.querySelector<HTMLInputElement>('input[type="password"]');
const button = (label: string) => Array.from(container.querySelectorAll('button'))
  .find(item => item.textContent === label || item.getAttribute('aria-label') === label);
const choose = (value: string) => act(async () => {
  mode().value = value;
  mode().dispatchEvent(new Event('change', { bubbles: true }));
});
const decisionPolicy = { policy: { preset: 'ask' }, approval: { strategy: 'model', model_kind: 'decision' } };

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  host.resetSurface();
  host.warm = false;
  host.values.clear();
  host.read.mockImplementation(async (path: string) => host.values.get(path));
  host.decision.mockResolvedValue({ configured: true });
  host.saveDecision.mockResolvedValue({ configured: true });
  host.clear.mockResolvedValue({ configured: false });
  host.saveSearch.mockResolvedValue({ provider: 'tavily', configured: true });
  host.clearSearch.mockResolvedValue({ provider: 'tavily', configured: false });
  host.write.mockResolvedValue(undefined);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe.each([false, true])('permissions (complete cache: %s)', warm => {
  beforeEach(() => { host.warm = warm; });

  it.each([undefined, {}, { policy: {}, interaction: { auto_approve_ask: true }, approval: { strategy: 'model' } }])(
    'does not invent a preset or write on open: %j', async value => {
      host.values.set('tool_permissions', value);
      await render();
      expect(mode().value).toBe('');
      expect(mode().selectedOptions[0].textContent).toBe('Not set');
      expect(container.textContent).toContain('without a permission override');
      expect(container.textContent).not.toContain('fullAccessDescription');
      expect(host.write).not.toHaveBeenCalled();
    },
  );

  it('checks status independently and updates the clear action from the response', async () => {
    host.values.set('tool_permissions', decisionPolicy);
    await render();
    expect(host.read).toHaveBeenCalledTimes(warm ? 0 : 5);
    expect(host.decision).toHaveBeenCalledTimes(1);
    expect(mode().value).toBe('auto');
    expect(password()?.placeholder).toBe('permissionPolicy.decisionModelApiKeyConfigured');
    expect(container.textContent).toContain('execution host');
    expect(container.textContent).not.toContain('decisionModelApiKeyDescription');
    await act(async () => button('permissionPolicy.clearDecisionModelApiKey')!.click());
    expect(host.clear).toHaveBeenCalledOnce();
    expect(button('permissionPolicy.clearDecisionModelApiKey')).toBeUndefined();
    expect(password()?.placeholder).toContain('permissionPolicy.decisionModelApiKeyPlaceholder');
    expect(host.write).not.toHaveBeenCalled();
  });
});

describe('permission provenance', () => {
  it.each([['ask', 'ask'], ['full_access', 'full_access'], [' SMART ', 'auto'], ['unknown', '']])(
    'projects preset %s without rewriting it', async (preset, expected) => {
      host.values.set('tool_permissions', { policy: { preset } });
      await render();
      expect(mode().value).toBe(expected);
      expect(host.write).not.toHaveBeenCalled();
    },
  );

  it('locks the page on read failure and retries without writing', async () => {
    host.read.mockRejectedValueOnce(new Error('offline'));
    await render();
    expect(mode()).toBeNull();
    await act(async () => button('loading.failed')!.click());
    expect(mode().value).toBe('');
    expect(host.write).not.toHaveBeenCalled();
  });

  it('retains the unset state when an explicitly confirmed write fails', async () => {
    await render();
    host.confirm.mockResolvedValueOnce(true);
    host.write.mockRejectedValueOnce(new Error('offline'));
    await choose('full_access');
    expect(host.write).toHaveBeenCalledOnce();
    expect(host.emit).not.toHaveBeenCalled();
    expect(mode().value).toBe('');
    expect(container.textContent).not.toContain('fullAccessDescription');
  });

  it('does not materialize a preset on rules-only save; requires confirmation for full access', async () => {
    await render();
    await act(async () => button('permissionPolicy.manageGlobalRules')!.click());
    await act(async () => button('save rules')!.click());
    expect(host.write).toHaveBeenCalledWith('tool_permissions.policy.rules', [{ action: 'edit', resource: '*', effect: 'ask' }]);
    expect(mode().value).toBe('');
    host.confirm.mockResolvedValueOnce(false);
    await choose('full_access');
    expect(host.confirm).toHaveBeenCalledOnce();
    expect(host.write).toHaveBeenCalledOnce();
    await choose('ask');
    expect(host.write).toHaveBeenLastCalledWith('tool_permissions', expect.objectContaining({ policy: expect.objectContaining({ preset: 'ask' }) }));
    expect(mode().value).toBe('ask');
  });
});

describe('credential status is not a missing-key default', () => {
  it('keeps permissions available during a pending or failed query; retries only the query', async () => {
    host.values.set('tool_permissions', decisionPolicy);
    let reject!: () => void;
    host.decision.mockReturnValueOnce(new Promise((_, fail) => { reject = () => fail(new Error('offline')); }));
    await render();
    expect(mode().value).toBe('auto');
    expect(container.textContent).toContain('Checking API key status');
    expect(password()).toBeNull();
    await act(async () => reject());
    expect(container.textContent).toContain('Could not check API key status');
    expect(password()).toBeNull();
    await act(async () => button('loading.retry')!.click());
    expect(host.read).toHaveBeenCalledTimes(5);
    expect(host.decision).toHaveBeenCalledTimes(2);
    expect(button('permissionPolicy.clearDecisionModelApiKey')).toBeDefined();
  });

  it('treats a malformed response as a failed check, not an absent key', async () => {
    host.values.set('tool_permissions', decisionPolicy);
    host.decision.mockResolvedValueOnce({});
    await render();
    expect(container.textContent).toContain('Could not check API key status');
    expect(password()).toBeNull();
    expect(host.write).not.toHaveBeenCalled();
  });

  it('does not reuse a previous search provider status or request input on failure', async () => {
    host.values.set('ai.web_search', { provider: 'tavily' });
    let finish!: () => void;
    host.search.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ provider: 'tavily', configured: true });
    })).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ provider: 'keenable', configured: false });
    await render(<WebSearchSettingsPage />);
    expect(container.textContent).toContain('Checking credential status');
    expect(password()).toBeNull();
    await choose('keenable');
    await act(async () => finish());
    expect(container.textContent).toContain('Could not check credential status');
    expect(container.textContent).not.toContain('status.optionalMissing');
    expect(password()).toBeNull();
    await act(async () => button('retry')!.click());
    expect(host.search).toHaveBeenLastCalledWith('keenable');
    expect(container.textContent).toContain('status.optionalMissing');
    expect(container.textContent).toContain('host you trust');
    expect(container.textContent).not.toContain('sections.credential.description');
    expect(host.write).not.toHaveBeenCalled();
  });

  it('re-checks decision credential on surface switch, drops stale results, marks error on lost ack, and rolls back failed blur writes', async () => {
    host.values.set('tool_permissions', decisionPolicy);
    host.values.set('ai.decision_model', { model_name: 'model-a', endpoint: 'https://a.example/v1' });
    let finishOld!: () => void;
    host.decision
      .mockReturnValueOnce(new Promise(resolve => { finishOld = () => resolve({ configured: true }); }))
      .mockResolvedValueOnce({ configured: false });
    await render();
    expect(container.textContent).toContain('Checking API key status');
    await act(async () => { host.switchSurface('peer-1'); });
    expect(host.decision).toHaveBeenCalledTimes(2);
    expect(password()?.placeholder).toContain('permissionPolicy.decisionModelApiKeyPlaceholder');
    await act(async () => finishOld());
    // 旧表面回包不应覆盖新表面未配置状态
    expect(password()?.placeholder).toContain('permissionPolicy.decisionModelApiKeyPlaceholder');

    // API Key 保存异常（失 ack）时应置为 error 而不是停留旧布尔值
    host.saveDecision.mockRejectedValueOnce(new Error('ack lost'));
    const keyInput = password()!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(keyInput, 'sk-lost-ack');
      keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('permissionPolicy.saveDecisionModelApiKey')!.click());
    expect(container.textContent).toContain('Could not check API key status');
    expect(password()).toBeNull();

    // 决策模型名称 blur 写入失败应回滚为上次确认值
    const textInputs = Array.from(container.querySelectorAll<HTMLInputElement>('input:not([type="password"])'));
    const nameInput = textInputs.find(input => input.value === 'model-a')!;
    host.write.mockRejectedValueOnce(new Error('offline'));
    await act(async () => nameInput.focus());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, 'model-b');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => nameInput.blur());
    expect(host.write).toHaveBeenCalledWith('ai.decision_model.model_name', 'model-b');
    expect(nameInput.value).toBe('model-a');
  });

  it('drops stale web-search credential query/clear results after surface switch and marks error on failed clear', async () => {
    host.confirm.mockResolvedValue(true);
    host.values.set('ai.web_search', { provider: 'tavily' });
    let finishClear!: () => void;
    host.search.mockResolvedValueOnce({ provider: 'tavily', configured: true });
    host.clearSearch.mockRejectedValueOnce(new Error('ack lost'));
    await render(<WebSearchSettingsPage />);
    expect(container.textContent).toContain('status.configured');
    await act(async () => button('actions.clearCredential')!.click());
    expect(container.textContent).toContain('Could not check credential status');

    // 重试恢复为已配置后，验证切表面时丢弃旧表面延迟清除回包
    host.search.mockResolvedValueOnce({ provider: 'tavily', configured: true });
    await act(async () => button('retry')!.click());
    expect(container.textContent).toContain('status.configured');
    host.clearSearch.mockReturnValueOnce(new Promise(resolve => {
      finishClear = () => resolve({ provider: 'tavily', configured: false });
    }));
    act(() => { button('actions.clearCredential')!.click(); });
    await act(async () => { host.switchSurface('peer-2'); });
    await act(async () => finishClear());
    expect(container.textContent).toContain('status.configured');
  });
});
