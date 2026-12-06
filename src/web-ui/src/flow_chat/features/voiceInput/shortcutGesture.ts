/**
 * Dual-mode dictation shortcut gesture state machine (tap <300ms to toggle, hold >=300ms for push-to-talk).
 */

export const HOLD_THRESHOLD_MS = 300;

export type VoiceShortcut =
  | { kind: 'modifier'; code: string }
  | { kind: 'chord'; code: string; modifiers: Array<'ctrl' | 'alt' | 'shift' | 'meta'> };

export interface ShortcutGestureActions {
  isActive: () => boolean;
  start: () => void;
  stop: () => void;
  cancel: () => void;
}

export type KeyInput = Pick<
  KeyboardEvent,
  'code' | 'repeat' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'
>;

type GestureState = 'idle' | 'armed' | 'holding' | 'pressed' | 'swallow';

const LONE_MODIFIER_CODES = new Set([
  'ControlRight',
  'ControlLeft',
  'AltRight',
  'AltLeft',
  'MetaRight',
  'MetaLeft',
]);

export function parseVoiceShortcut(raw: string | undefined | null): VoiceShortcut | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  if (LONE_MODIFIER_CODES.has(trimmed)) {
    return { kind: 'modifier', code: trimmed };
  }
  const parts = trimmed.split('+').map(p => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const code = parts[parts.length - 1];
  const modifiers: Array<'ctrl' | 'alt' | 'shift' | 'meta'> = [];
  for (let i = 0; i < parts.length - 1; i += 1) {
    const mod = parts[i].toLowerCase();
    if (mod === 'ctrl' || mod === 'alt' || mod === 'shift' || mod === 'meta') {
      modifiers.push(mod);
    }
  }
  return { kind: 'chord', code, modifiers };
}

export function formatVoiceShortcutLabel(raw: string | undefined | null): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const labels: Record<string, string> = {
    ControlRight: 'Right Ctrl',
    ControlLeft: 'Left Ctrl',
    AltRight: 'Right Alt',
    AltLeft: 'Left Alt',
    MetaRight: 'Right Meta',
    MetaLeft: 'Left Meta',
  };
  if (labels[trimmed]) return labels[trimmed];
  return trimmed
    .split('+')
    .map(part => part.replace(/^Key/, '').replace(/^Digit/, ''))
    .join(' + ');
}

function modifierOfCode(code: string): 'ctrl' | 'alt' | 'shift' | 'meta' | null {
  if (code === 'ControlLeft' || code === 'ControlRight') return 'ctrl';
  if (code === 'AltLeft' || code === 'AltRight') return 'alt';
  if (code === 'ShiftLeft' || code === 'ShiftRight') return 'shift';
  if (code === 'MetaLeft' || code === 'MetaRight') return 'meta';
  return null;
}

function matchesChord(
  shortcut: Extract<VoiceShortcut, { kind: 'chord' }>,
  event: KeyInput,
): boolean {
  if (event.code !== shortcut.code) return false;
  return (
    event.ctrlKey === shortcut.modifiers.includes('ctrl')
    && event.altKey === shortcut.modifiers.includes('alt')
    && event.shiftKey === shortcut.modifiers.includes('shift')
    && event.metaKey === shortcut.modifiers.includes('meta')
  );
}

export class ShortcutGesture {
  private state: GestureState = 'idle';
  private pressedAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly shortcut: VoiceShortcut,
    private readonly actions: ShortcutGestureActions,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get engaged(): boolean {
    return this.state !== 'idle';
  }

  keyDown(event: KeyInput): boolean {
    const { shortcut } = this;
    if (shortcut.kind === 'modifier') {
      if (event.code !== shortcut.code) {
        this.interrupt();
        return false;
      }
      if (event.repeat) return false;
      if (this.actions.isActive()) {
        this.actions.stop();
        this.state = 'swallow';
        return false;
      }
      this.clearTimer();
      this.state = 'armed';
      this.pressedAt = this.now();
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.state !== 'armed') return;
        this.state = 'holding';
        this.actions.start();
      }, HOLD_THRESHOLD_MS);
      return false;
    }

    if (!matchesChord(shortcut, event)) return false;
    if (event.repeat) return true;
    if (this.actions.isActive()) {
      this.actions.stop();
      this.state = 'swallow';
      return true;
    }
    this.state = 'pressed';
    this.pressedAt = this.now();
    this.actions.start();
    return true;
  }

  keyUp(event: Pick<KeyboardEvent, 'code'>): void {
    if (!this.releases(event.code)) return;
    const held = this.now() - this.pressedAt;
    const state = this.state;
    this.reset();
    if (state === 'armed') {
      this.actions.start();
    } else if (state === 'holding') {
      this.actions.stop();
    } else if (state === 'pressed' && held >= HOLD_THRESHOLD_MS) {
      this.actions.stop();
    }
  }

  blur(): void {
    const state = this.state;
    const held = this.now() - this.pressedAt;
    this.reset();
    if (state === 'holding' || (state === 'pressed' && held >= HOLD_THRESHOLD_MS)) {
      this.actions.stop();
    }
  }

  pointerDown(): void {
    this.interrupt();
  }

  reset(): void {
    this.clearTimer();
    this.state = 'idle';
  }

  private interrupt(): void {
    if (this.state === 'armed') {
      this.reset();
    } else if (this.state === 'holding') {
      this.reset();
      this.actions.cancel();
    }
  }

  private releases(code: string): boolean {
    if (this.state === 'idle') return false;
    const { shortcut } = this;
    if (shortcut.kind === 'modifier') return code === shortcut.code;
    if (code === shortcut.code) return true;
    const mod = modifierOfCode(code);
    return mod !== null && shortcut.modifiers.includes(mod);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
