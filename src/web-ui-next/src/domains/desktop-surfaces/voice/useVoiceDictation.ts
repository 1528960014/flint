import { useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore, type RefObject } from 'react';
import { VoiceDictation, type VoiceBinding, type VoiceCaptureSettings, type VoiceDictationPorts, type VoiceTarget } from './dictation';
import { bindVoiceShortcut } from './shortcutGesture';
import { canCaptureDesktopVoice, desktopVoicePorts } from './voiceRuntime';

export type { VoiceCaptureSettings, VoiceIntent, VoiceTarget } from './dictation';

export interface UseVoiceDictationOptions {
  /** Null or inactive means no keyboard binding and no pending delivery. */
  target: VoiceTarget | null;
  settings: VoiceCaptureSettings | null;
  active?: boolean;
  disabled?: boolean;
  /** The owning composer (including its textarea and this slot). Suppresses
   * dictation in other inputs, shell commands and settings even in the same window. */
  composerRef: RefObject<HTMLElement | null>;
  /** Optional synchronous store guard, e.g. when routing is pending a React commit. */
  isTargetActive?: (target: VoiceTarget) => boolean;
  onInsertDraft: VoiceBinding['onInsertDraft'];
  onSubmit?: VoiceBinding['onSubmit'];
  /** Deliberate opt-in only. The default shortcut finishes into a draft. */
  submitOnShortcut?: boolean;
}

function acceptsFocus(composer: RefObject<HTMLElement | null>) {
  if (typeof document === 'undefined' || document.hidden || !document.hasFocus()) return false;
  const el = document.activeElement;
  if (el?.closest('[role="dialog"],[role="alertdialog"],[role="menu"],dialog[open],[aria-modal="true"]')) return false;
  return !!composer.current?.isConnected && !composer.current.closest('[hidden],[inert],[aria-hidden="true"]') &&
    (el === document.body || !!el && composer.current.contains(el));
}

export function useVoiceDictation(
  { target, settings, active = true, disabled = false, composerRef, isTargetActive, onInsertDraft, onSubmit, submitOnShortcut = false }: UseVoiceDictationOptions,
  ports: VoiceDictationPorts = desktopVoicePorts,
) {
  const dictation = useMemo(() => new VoiceDictation(ports), [ports]);
  const state = useSyncExternalStore(dictation.listen, dictation.getSnapshot, dictation.getSnapshot);
  const supported = canCaptureDesktopVoice();
  const enabled = supported && active && !disabled && !!settings?.enabled && !!target?.sessionId.trim() && !!target.draftKey.trim();
  const accepts = useCallback((t: VoiceTarget) => canCaptureDesktopVoice() && acceptsFocus(composerRef) &&
    (isTargetActive?.(t) ?? true), [composerRef, isTargetActive]);

  // Commit the new target/sink before I/O continuations or window events can
  // observe the new UI. A rerender for the *same* destination does not cancel it.
  useLayoutEffect(() => {
    dictation.bind(enabled && target && settings ? { target, settings, accepts, onInsertDraft, onSubmit } : null);
  }, [dictation, enabled, target, settings, accepts, onInsertDraft, onSubmit]);
  useLayoutEffect(() => () => dictation.bind(null), [dictation]);

  useLayoutEffect(() => {
    if (!enabled) return;
    const onFocusChange = () => { if (!acceptsFocus(composerRef)) dictation.cancel(); };
    const onHidden = () => { if (document.hidden) dictation.cancel(); };
    window.addEventListener('blur', dictation.cancel);
    window.addEventListener('pagehide', dictation.cancel);
    window.addEventListener('focusin', onFocusChange);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.removeEventListener('blur', dictation.cancel);
      window.removeEventListener('pagehide', dictation.cancel);
      window.removeEventListener('focusin', onFocusChange);
      document.removeEventListener('visibilitychange', onHidden);
    };
  }, [dictation, enabled, composerRef]);

  const shortcut = settings?.shortcut;
  const sessionId = target?.sessionId, draftKey = target?.draftKey;
  useEffect(() => {
    if (!enabled || !shortcut) return;
    return bindVoiceShortcut({
      shortcut,
      isSuppressed: () => !dictation.canToggle(),
      isActive: () => {
        const { phase } = dictation.getSnapshot();
        return phase === 'starting' || phase === 'recording';
      },
      onToggle: () => dictation.toggle(submitOnShortcut ? 'submit' : 'draft'),
    });
  }, [dictation, enabled, shortcut, sessionId, draftKey, submitOnShortcut]);

  return { state, dictation, supported, enabled };
}
