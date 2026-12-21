// @vitest-environment jsdom
import React, { act, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatInputStartToolbar, type ChatInputStartToolbarProps } from './ChatInputToolbar';

vi.mock('../ModelSelector', () => ({ ModelSelector: () => null }));
vi.mock('../KernelPresetSelector', () => ({ KernelPresetSelector: () => null }));
vi.mock('./ComposerFooterControls', () => ({ ComposerEngineOrPermissionBadge: () => null }));
vi.mock('./ChatInputVoiceSlot', () => ({ ChatInputVoiceTrigger: () => null }));

function toolbar(overrides: Partial<ChatInputStartToolbarProps> = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const props: ChatInputStartToolbarProps = {
    agentBoostRef: createRef(), boostTriggerRef: createRef(), boostMenuRef: createRef(),
    boostMenuLayout: { top: 1, left: 1, placement: 'top' }, dropdownOpen: true,
    planToggleArmed: false, canUseSkillsForTarget: false, isAcpTargetSession: false,
    acpClientId: null, footerPermissionControl: undefined, kernelPresetControl: { hasHistory: true },
    activeBoostSubmenu: null, onBoostSubmenuOpenChange: vi.fn(), resolvedModeSkillsLoading: false,
    resolvedModeSkillsLoaded: true, resolvedModeSkillsLoadFailed: false, userInvocableSkills: [],
    onWarmModeSkills: vi.fn(), onToggleBoostDropdown: vi.fn(), onCloseBoostDropdown: vi.fn(),
    onRetryModeSkills: vi.fn(), onOpenAtContext: vi.fn(), onPickImage: vi.fn(), onInsertSkill: vi.fn(),
    onOpenSkillsLibrary: vi.fn(), onPlanToggle: vi.fn(), showThreadGoalAction: true,
    onOpenThreadGoal: vi.fn(), showStartBtwAction: true, onStartBtw: vi.fn(), onNewSession: vi.fn(),
    t: key => key, ...overrides,
  };
  act(() => root.render(<ChatInputStartToolbar {...props} />));
  return { props, cleanup: () => { act(() => root.unmount()); host.remove(); } };
}

afterEach(() => vi.unstubAllGlobals());
const plan = () => document.querySelector<HTMLButtonElement>('[data-testid="chat-input-boost-plan-toggle"]')!;

describe('Boost menu in the overlay portal', () => {
  it('allows idle history without Skill and dispatches each visible command once', () => {
    const { props, cleanup } = toolbar();
    try {
      act(() => plan().click());
      expect(props.onPlanToggle).toHaveBeenCalledOnce();
      expect(props.onCloseBoostDropdown).toHaveBeenCalledOnce();
      for (const [label, callback] of [
        ['chatInput.boostAddContext', props.onOpenAtContext], ['input.addImage', props.onPickImage],
        ['chatInput.boostThreadGoal', props.onOpenThreadGoal], ['chatInput.boostStartBtw', props.onStartBtw],
        ['chatInput.boostNewSession', props.onNewSession],
      ] as const) {
        const button = Array.from(props.boostMenuRef.current!.querySelectorAll('button')).find(b => b.textContent?.includes(label));
        act(() => button!.click());
        expect(callback).toHaveBeenCalledOnce();
      }
    } finally { cleanup(); }
  });
  it.each([true, false])('blocks plan for ACP or a busy kernel even with Skill (ACP=%s)', acp => {
    const { props, cleanup } = toolbar({ isAcpTargetSession: acp, canUseSkillsForTarget: true,
      kernelPresetControl: acp ? null : { locked: true }, planToggleArmed: !acp });
    try {
      act(() => plan().click());
      if (!acp) {
        const chip = document.querySelector<HTMLButtonElement>('[data-testid="chat-input-plan-toggle"]')!;
        expect(chip.disabled).toBe(true);
        act(() => chip.click());
      }
      expect(props.onPlanToggle).not.toHaveBeenCalled();
    } finally { cleanup(); }
  });
});
