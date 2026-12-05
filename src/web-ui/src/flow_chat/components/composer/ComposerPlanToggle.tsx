/**
 * Lightweight Plan (plan-only) toggle for the composer's bottom-left control
 * row. Arming inserts the `plan` skill reference token into the input for
 * review — the same insert-not-send contract as the `/` palette; disarming
 * removes it. The toggle never submits a turn by itself.
 */
import { Tooltip } from '@openbitfun/ui';
import { CalendarClock, X } from 'lucide-react';
import {
  createSkillPromptReferenceToken,
  getSkillPromptReferenceMatches,
} from '../../utils/skillPromptReference';

export const PLAN_SKILL_NAME = 'plan';

export function isPlanToggleArmed(text: string): boolean {
  return getSkillPromptReferenceMatches(text).some(
    match => match.payload.skillName.toLowerCase() === PLAN_SKILL_NAME
      && match.payload.skillKey === undefined,
  );
}

export function armPlanToggle(text: string): string {
  const trimmed = text.trimEnd();
  const token = createSkillPromptReferenceToken(PLAN_SKILL_NAME);
  return trimmed ? `${trimmed} ${token}` : token;
}

export function disarmPlanToggle(text: string): string {
  return getSkillPromptReferenceMatches(text)
    .filter(match => match.payload.skillName.toLowerCase() === PLAN_SKILL_NAME
      && match.payload.skillKey === undefined)
    .reduceRight((current, match) => (
      current.slice(0, match.start).replace(/\s+$/,'') + current.slice(match.end)
    ), text)
    .replace(/^\s+/, '');
}

export interface ComposerPlanToggleProps {
  armed: boolean;
  disabled?: boolean;
  onToggle: () => void;
  t: (key: string) => string;
}

export function ComposerPlanToggle({ armed, disabled, onToggle, t }: ComposerPlanToggleProps) {
  const label = t(armed ? 'chatInput.planToggle.armed' : 'chatInput.planToggle.idle');
  return (
    <Tooltip content={label} placement="top">
      <button
        type="button"
        className="openbitfun-chat-input__plan-toggle"
        aria-label={label}
        aria-pressed={armed}
        disabled={disabled}
        data-testid="chat-input-plan-toggle"
        data-openbitfun-component="chat-input"
        data-openbitfun-part="planToggle"
        data-openbitfun-state={armed ? 'armed' : disabled ? 'disabled' : 'idle'}
        onClick={onToggle}
      >
        <CalendarClock size={12.5} aria-hidden />
        <span className="openbitfun-chat-input__plan-toggle-label">Plan</span>
        {armed ? <X size={11} className="openbitfun-chat-input__plan-toggle-close" aria-hidden /> : null}
      </button>
    </Tooltip>
  );
}

export default ComposerPlanToggle;
