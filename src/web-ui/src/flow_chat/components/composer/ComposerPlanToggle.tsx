import { Tooltip } from '@openbitfun/ui';
import { CalendarClock, X } from 'lucide-react';
import { flintKernelAPI } from '@/infrastructure/api/service-api/FlintKernelAPI';

/** A draft has no kernel yet: its mode is read by sessionDraftService on first send. */
export async function selectComposerPreset(
  sessionId: string | null | undefined,
  presetId: string,
  publish: (preset: string) => void,
) {
  if (sessionId) {
    try {
      await flintKernelAPI.switchPreset({ sessionId, presetId });
    } catch (error) {
      // The daemon persists the selection before looking up an open kernel.
      // Only a cold history session may defer application until its next turn.
      if (!String(error).includes(`kernel session \`${sessionId}\` is not open`)) throw error;
    }
  }
  publish(presetId);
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
