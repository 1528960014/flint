// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionComposerStore } from '@/flow_chat/store/sessionComposerStore';
import { activateSurface, LOCAL_SURFACE_ID } from '@/infrastructure/peer-device/deviceSurface';
import { Characters } from './Characters';
import { PrismTuningRows } from './PrismTuningRows';

const mocks = vi.hoisted(() => ({
  createChatDraft: vi.fn(), getFlowChatState: vi.fn(), openMainSession: vi.fn(),
  getWorkspaceState: vi.fn(), error: vi.fn(),
  selectedAppearanceId: 'builtin.prism-frost',
  ambientAura: true, reducedBlur: false, accentTone: 'theme',
  setAmbientAura: vi.fn(), setReducedBlur: vi.fn(), setAccentTone: vi.fn(),
}));

vi.mock('@/flow_chat/services/FlowChatManager', () => ({ flowChatManager: mocks }));
vi.mock('@/flow_chat/services/sessionActivation', () => ({ openMainSession: mocks.openMainSession }));
vi.mock('@/infrastructure/services/business/workspaceManager', () => ({
  workspaceManager: { getState: mocks.getWorkspaceState },
}));
vi.mock('@/shared/notification-system', () => ({ notificationService: { error: mocks.error } }));
vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string, values?: { skill: string }) => values?.skill ?? key, i18n: { language: 'zh-CN' } }),
}));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }) };
});
vi.mock('@/infrastructure/appearance', () => ({
  PRISM_ACCENT_TONES: ['theme', 'cobalt', 'iris', 'amber', 'mono'],
  PRISM_ACCENT_TONE_SWATCHES: { theme: 'currentColor', cobalt: 'currentColor', iris: 'currentColor', amber: 'currentColor', mono: 'currentColor' },
  isPrismAppearanceId: (id: string) => id.includes('prism'),
  useAppearance: () => ({ selectedAppearanceId: mocks.selectedAppearanceId }),
  usePrismPreferences: () => ({
    ambientAura: mocks.ambientAura,
    reducedBlur: mocks.reducedBlur,
    accentTone: mocks.accentTone,
    setAmbientAura: mocks.setAmbientAura,
    setReducedBlur: mocks.setReducedBlur,
    setAccentTone: mocks.setAccentTone,
  }),
}));
vi.mock('@/infrastructure/config/components/VisualSkinConfigSection', () => ({
  VisualSkinConfigSection: ({ createAction }: { createAction: React.ReactNode }) => (
    <div data-testid="visual-skins">{createAction}</div>
  ),
}));
vi.mock('@/infrastructure/config/components/FlintSkinEditor', () => ({
  FlintSkinEditor: () => <div data-testid="flint-skin-editor" />,
}));
vi.mock('../../pages/application/CharacterPacksSettingsSection', () => ({
  default: () => <div data-testid="characters" />,
}));

const primary = { id: 'design', workspaceKind: 'assistant', rootPath: '/design', assistantId: 'designer' };
let root: Root;
let button: HTMLButtonElement;

describe('Characters & PrismTuningRows', () => {
  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    activateSurface(LOCAL_SURFACE_ID);
    mocks.selectedAppearanceId = 'builtin.prism-frost';
    mocks.getWorkspaceState.mockReturnValue({ assistantWorkspaces: [primary], primaryAssistantWorkspaceId: primary.id });
    mocks.getFlowChatState.mockReturnValue({ sessions: new Map() });
    mocks.createChatDraft.mockResolvedValue('new');
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () => root.render(<Characters />));
    button = document.querySelector('button')!;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    sessionComposerStore.setState({ drafts: {} });
    activateSurface(LOCAL_SURFACE_ID);
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  it('has a single header, omits duplicate theme packages, and guards double-click skin draft creation', async () => {
    expect(document.querySelectorAll('h1')).toHaveLength(1);
    expect(document.querySelector('[data-testid="visual-skins"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="characters"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="appearance-prism-swatches"]')).toBeNull();
    expect(document.querySelector('[data-testid="appearance-builtin-theme-select"]')).toBeNull();
    await act(async () => { button.click(); button.click(); });
    expect(mocks.createChatDraft).toHaveBeenCalledTimes(1);
    expect(sessionComposerStore.getState().getDraft('new', LOCAL_SURFACE_ID)).toMatchObject({
      value: 'flint-skin-designer', prefillSource: 'skin-design',
    });
    expect(mocks.openMainSession).toHaveBeenCalledWith('new', expect.objectContaining({ workspaceId: primary.id }));
  });

  it('does not prefill or navigate after switching surfaces', async () => {
    await act(async () => { button.click(); activateSurface('peer'); });
    expect(mocks.createChatDraft).toHaveBeenCalledOnce();
    expect(mocks.openMainSession).not.toHaveBeenCalled();
    expect(sessionComposerStore.getState().getDraft('new', LOCAL_SURFACE_ID).prefillSource).not.toBe('skin-design');
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('reports a missing assistant without creating a session', async () => {
    mocks.getWorkspaceState.mockReturnValue({ assistantWorkspaces: [] });
    await act(async () => button.click());
    expect(mocks.error).toHaveBeenCalledWith('skin.assistantUnavailable');
    expect(mocks.createChatDraft).not.toHaveBeenCalled();
  });

  it('always renders PrismTuningRows controls for unified appearance tuning across all builtin themes', async () => {
    await act(async () => root.render(<PrismTuningRows />));
    expect(document.querySelector('[data-testid="prism-ambient-aura-toggle"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="prism-reduced-blur-toggle"]')).not.toBeNull();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-accent-tone="cobalt"]')!.click();
    });
    expect(mocks.setAccentTone).toHaveBeenCalledWith('cobalt');

    mocks.selectedAppearanceId = 'builtin.paper';
    await act(async () => root.render(<PrismTuningRows />));
    expect(document.querySelector('[data-testid="prism-ambient-aura-toggle"]')).not.toBeNull();
  });
});
