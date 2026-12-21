// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { vi, afterEach } from 'vitest';
import { flintKernelAPI } from '@/infrastructure/api/service-api/FlintKernelAPI';
import { resolveAvailableChatInputMode, resolveChatInputSendAgentType } from '../../utils/chatInputMode';
import { selectComposerPreset } from './ComposerPlanToggle';
import { createSkillPromptReferenceToken, replaceLeadingSlashCommandWithSkillToken } from '../../utils/skillPromptReference';

afterEach(() => { vi.restoreAllMocks(); });

describe('plan is a kernel preset, not a skill token', () => {
  it.each([true, false])('hydrates a draft plan for send (assistant=%s)', async isAssistantWorkspace => {
    const rpc = vi.spyOn(flintKernelAPI, 'switchPreset');
    const publish = vi.fn();
    await selectComposerPreset(null, 'plan', publish);
    expect(rpc).not.toHaveBeenCalled();
    const composerMode = resolveAvailableChatInputMode({ currentMode: 'Standard', sessionMode: publish.mock.calls[0][0],
      isAssistantWorkspace, availableModeIds: ['Standard', 'Claw'] });
    expect(resolveChatInputSendAgentType({ isSubagentTarget: false, composerMode: composerMode! })).toBe('plan');
  });
  it('rejects denied switches but accepts a saved cold history selection', async () => {
    vi.spyOn(flintKernelAPI, 'switchPreset').mockRejectedValueOnce(new Error('denied'))
      .mockRejectedValueOnce(new Error('kernel session `s` is not open'));
    const publish = vi.fn();
    await expect(selectComposerPreset('s', 'plan', publish)).rejects.toThrow('denied');
    expect(publish).not.toHaveBeenCalled();
    await selectComposerPreset('s', 'plan', publish);
    expect(publish).toHaveBeenCalledWith('plan');
  });
  it.each(['plan', 'standard'])('commits live %s only after kernel confirmation', async preset => {
    const publish = vi.fn();
    const rpc = vi.spyOn(flintKernelAPI, 'switchPreset').mockResolvedValue({} as Awaited<ReturnType<typeof flintKernelAPI.switchPreset>>);
    const pending = selectComposerPreset('s', preset, publish);
    expect(publish).not.toHaveBeenCalled();
    await pending;
    expect(rpc).toHaveBeenCalledWith({ sessionId: 's', presetId: preset });
    expect(publish).toHaveBeenCalledWith(preset);
  });
});

const PLAN_SKILL_NAME = 'plan-work';

describe('slash palette insert-not-send contract', () => {
  it('replaces a leading slash query with the skill token instead of submitting', () => {
    expect(replaceLeadingSlashCommandWithSkillToken('/pla', PLAN_SKILL_NAME)).toBe(createSkillPromptReferenceToken(PLAN_SKILL_NAME));
    expect(replaceLeadingSlashCommandWithSkillToken('  /plan ', PLAN_SKILL_NAME)).toBe('  ' + createSkillPromptReferenceToken(PLAN_SKILL_NAME) + ' ');
  });

  it('keeps surrounding draft content when the palette replaces the query', () => {
    expect(replaceLeadingSlashCommandWithSkillToken('/rev fix the login bug', 'review'))
      .toBe(createSkillPromptReferenceToken('review') + ' fix the login bug');
  });

  it('appends the token when the draft does not start with a slash command', () => {
    expect(replaceLeadingSlashCommandWithSkillToken('check auth', PLAN_SKILL_NAME))
      .toBe('check auth ' + createSkillPromptReferenceToken(PLAN_SKILL_NAME));
  });
});
