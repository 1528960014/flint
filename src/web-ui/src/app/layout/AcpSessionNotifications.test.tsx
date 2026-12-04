// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AcpSessionNotifications } from './AcpSessionNotifications';
import { activateSurface, getActiveSurfaceScope, resetDeviceSurfaceForTest } from '@/infrastructure/peer-device/deviceSurface';
import { emitAcpSessionStartup, type AcpSessionStartupDetail } from '@/flow_chat/services/acpSessionStartup';
import { openMainSession } from '@/flow_chat/services/sessionActivation';

vi.mock('@/infrastructure/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/infrastructure/i18n/core/I18nService', () => ({ i18nService: { t: (key: string) => key } }));
vi.mock('@/flow_chat/services/sessionActivation', () => ({ openMainSession: vi.fn(async () => {}) }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('ACP session startup feedback', () => {
  let root: Root;
  let container: HTMLDivElement;
  const start = (overrides: Partial<AcpSessionStartupDetail> = {}): AcpSessionStartupDetail => ({
    phase: 'start', action: 'create', clientId: 'antigravity', requestId: 'create-1',
    scope: getActiveSurfaceScope(), workspaceId: 'workspace-1', ...overrides,
  });

  beforeEach(() => {
    resetDeviceSurfaceForTest();
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root.render(<AcpSessionNotifications />));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.getElementById('openbitfun-appearance-overlay-host')?.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('renders a persistent floating status pill with formatted brand name, transitions to ready, then exits cleanly', () => {
    const detail = start();
    act(() => emitAcpSessionStartup(detail));
    const pill = document.querySelector('[data-openbitfun-component="acp-startup-pill"]');
    expect(pill).not.toBeNull();
    expect(pill?.getAttribute('role')).toBe('status');
    expect(pill?.textContent).toContain('Antigravity');
    expect(pill?.textContent).toContain('nav.workspaces.startingAcpSession');
    expect(document.querySelector('[data-openbitfun-component="spinner"]')).not.toBeNull();

    act(() => vi.advanceTimersByTime(60_000));
    expect(document.querySelectorAll('[data-openbitfun-component="acp-startup-pill"]')).toHaveLength(1);

    act(() => emitAcpSessionStartup({ ...detail, phase: 'finish', succeeded: true }));
    expect(document.querySelector('[data-openbitfun-component="acp-startup-pill"]')?.getAttribute('data-openbitfun-state')).toBe('ready');
    expect(document.querySelector('[data-openbitfun-component="acp-startup-pill"]')?.textContent).toContain('nav.workspaces.acpSessionStarted');

    act(() => vi.advanceTimersByTime(800));
    expect(document.querySelector('[data-openbitfun-component="acp-startup-pill"]')).toBeNull();
  });

  it('shows the actual failure and retries on the same workspace before opening the session', async () => {
    const retry = vi.fn(async () => 'new-session');
    const detail = start({ retry });
    act(() => emitAcpSessionStartup(detail));
    act(() => emitAcpSessionStartup({ ...detail, phase: 'finish', succeeded: false, error: 'Agent initialize timed out' }));
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Antigravity');
    expect(alert?.textContent).toContain('Agent initialize timed out');
    const button = [...document.querySelectorAll('button')].find(item => item.textContent === 'nav.workspaces.retryAcpSession');
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(retry).toHaveBeenCalledTimes(1);
    expect(openMainSession).toHaveBeenCalledWith('new-session', { workspaceId: 'workspace-1' });
  });

  it('keeps simultaneous requests for the same agent independent', () => {
    const first = start();
    const second = start({ requestId: 'create-2', workspaceId: 'workspace-2', clientId: 'omp' });
    act(() => { emitAcpSessionStartup(first); emitAcpSessionStartup(second); });
    expect(document.querySelectorAll('[data-openbitfun-component="acp-startup-pill"]')).toHaveLength(2);
    act(() => emitAcpSessionStartup({ ...first, phase: 'finish', succeeded: true }));
    act(() => vi.advanceTimersByTime(800));
    const remaining = document.querySelectorAll('[data-openbitfun-component="acp-startup-pill"]');
    expect(remaining).toHaveLength(1);
    expect(remaining[0].textContent).toContain('Oh My Pi');
  });

  it('clears the old device feedback and ignores its late failure', () => {
    const detail = start();
    act(() => emitAcpSessionStartup(detail));
    act(() => activateSurface('peer-b'));
    expect(document.querySelector('[data-openbitfun-component="acp-startup-pill"]')).toBeNull();
    act(() => emitAcpSessionStartup({ ...detail, phase: 'finish', succeeded: false, error: 'Old failure' }));
    expect(document.querySelector('[data-openbitfun-component="acp-startup-pill"]')).toBeNull();
  });

  it('does not open a retry result after switching devices', async () => {
    let resolve!: (value: string) => void;
    const retry = vi.fn(() => new Promise<string>(done => { resolve = done; }));
    const detail = start({ retry });
    act(() => emitAcpSessionStartup(detail));
    act(() => emitAcpSessionStartup({ ...detail, phase: 'finish', succeeded: false }));
    act(() => [...document.querySelectorAll('button')].find(item => item.textContent === 'nav.workspaces.retryAcpSession')!.click());
    await act(async () => { activateSurface('peer-b'); resolve('old-session'); });
    expect(openMainSession).not.toHaveBeenCalled();
  });

  it('labels the protocol session initialization separately and cancels immediately without showing ready', () => {
    const detail = start({ action: 'restore' });
    act(() => emitAcpSessionStartup(detail));
    expect(document.querySelector('[role="status"]')?.textContent).toContain('nav.workspaces.initializingAcpSession');
    act(() => emitAcpSessionStartup({ ...detail, phase: 'finish', cancelled: true }));
    expect(document.querySelector('[data-openbitfun-component="acp-startup-pill"]')?.getAttribute('data-openbitfun-state')).toBe('loading');
    act(() => vi.advanceTimersByTime(250));
    expect(document.querySelector('[data-openbitfun-component="acp-startup-pill"]')).toBeNull();
  });

  it('anchors centered above the visible chat input box when present', () => {
    const composerBox = document.createElement('div');
    composerBox.className = 'openbitfun-chat-input__box';
    composerBox.getBoundingClientRect = () => ({
      left: 300, right: 900, top: 680, bottom: 780, width: 600, height: 100, x: 300, y: 680, toJSON: () => ({}),
    });
    document.body.append(composerBox);
    Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

    act(() => emitAcpSessionStartup(start({ action: 'restore' })));
    const dock = document.querySelector<HTMLElement>('[data-openbitfun-component="acp-startup-dock"]');
    expect(dock?.style.getPropertyValue('--acp-startup-left')).toBe('600px');
    expect(dock?.style.getPropertyValue('--acp-startup-bottom')).toBe('132px');
    composerBox.remove();
  });
});
