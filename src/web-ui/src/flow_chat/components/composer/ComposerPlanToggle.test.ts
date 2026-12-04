// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import {
  armPlanToggle,
  disarmPlanToggle,
  isPlanToggleArmed,
  PLAN_SKILL_NAME,
} from './ComposerPlanToggle';
import {
  createSkillPromptReferenceToken,
  getSkillPromptReferenceMatches,
  replaceLeadingSlashCommandWithSkillToken,
} from '../../utils/skillPromptReference';

describe('plan-only toggle token arithmetic', () => {
  it('arms an empty draft with exactly the plan skill token', () => {
    expect(armPlanToggle('')).toBe(createSkillPromptReferenceToken(PLAN_SKILL_NAME));
    expect(isPlanToggleArmed(armPlanToggle(''))).toBe(true);
  });

  it('appends the token after existing draft text without sending anything', () => {
    const armed = armPlanToggle('Investigate the flaky git tests');
    expect(armed).toBe('Investigate the flaky git tests [$plan]');
    expect(isPlanToggleArmed(armed)).toBe(true);
  });

  it('disarms by removing only the plan token and its trailing separator', () => {
    const armed = armPlanToggle('Investigate the flaky git tests');
    expect(disarmPlanToggle(armed)).toBe('Investigate the flaky git tests');
    expect(disarmPlanToggle(armPlanToggle(''))).toBe('');
  });

  it('stays armed while other skill tokens coexist', () => {
    const text = armPlanToggle('') + ' ' + createSkillPromptReferenceToken('debug');
    expect(isPlanToggleArmed(text)).toBe(true);
    const disarmed = disarmPlanToggle(text);
    expect(disarmed).toBe(createSkillPromptReferenceToken('debug'));
    expect(isPlanToggleArmed(disarmed)).toBe(false);
  });

  it('keys the toggle off skill names, not token-key variants', () => {
    const keyed = createSkillPromptReferenceToken('user::catalog::plan');
    expect(isPlanToggleArmed(keyed)).toBe(false);
    expect(isPlanToggleArmed(createSkillPromptReferenceToken('Planner'))).toBe(false);
  });

  it('reports every token position so the editor can render capsules', () => {
    const text = `a ${createSkillPromptReferenceToken(PLAN_SKILL_NAME)} b`;
    const matches = getSkillPromptReferenceMatches(text);
    expect(matches).toHaveLength(1);
    expect(matches[0].payload.skillName).toBe(PLAN_SKILL_NAME);
    expect(text.slice(matches[0].start, matches[0].end)).toBe(createSkillPromptReferenceToken(PLAN_SKILL_NAME));
  });
});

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
