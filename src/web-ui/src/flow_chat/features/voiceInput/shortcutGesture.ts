/**
 * Toggle-mode dictation shortcut controller:
 * press once to start recording, press again to stop and transcribe.
 *
 * - Regular keys / chords (e.g. F2, Alt+V): toggle immediately on keydown.
 * - Lone modifiers (e.g. ControlRight, AltRight): start on clean release (so Ctrl+C never triggers),
 *   and stop immediately on the next press while recording.
 */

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

type GestureState = 'idle' | 'armed' | 'swallow';

let captureLockCount = 0;

export function setVoiceShortcutCaptureActive(active: boolean): void {
  captureLockCount = Math.max(0, captureLockCount + (active ? 1 : -1));
}

export function isVoiceShortcutCaptureActive(): boolean {
  return captureLockCount > 0;
}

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
    ControlRight: '右 Ctrl',
    ControlLeft: '左 Ctrl',
    AltRight: '右 Alt',
    AltLeft: '左 Alt',
    MetaRight: '右 Win/Cmd',
    MetaLeft: '左 Win/Cmd',
    Backquote: '`',
    Space: 'Space',
  };
  if (labels[trimmed]) return labels[trimmed];
  return trimmed
    .split('+')
    .map(part => part.replace(/^Key/, '').replace(/^Digit/, ''))
    .join(' + ');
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

  constructor(
    private readonly shortcut: VoiceShortcut,
    private readonly actions: ShortcutGestureActions,
  ) {}

  get engaged(): boolean {
    return this.state !== 'idle';
  }

  keyDown(event: KeyInput): boolean {
    if (isVoiceShortcutCaptureActive()) return false;
    const { shortcut } = this;

    if (shortcut.kind === 'modifier') {
      if (event.code !== shortcut.code) {
        if (this.state === 'armed') {
          this.state = 'idle';
        }
        return false;
      }
      if (event.repeat) return false;
      if (this.actions.isActive()) {
        this.actions.stop();
        this.state = 'swallow';
        return false;
      }
      this.state = 'armed';
      return false;
    }

    if (!matchesChord(shortcut, event)) return false;
    if (event.repeat) return true;

    if (this.actions.isActive()) {
      this.actions.stop();
    } else {
      this.actions.start();
    }
    this.state = 'swallow';
    return true;
  }

  keyUp(event: Pick<KeyboardEvent, 'code'>): void {
    if (this.state === 'idle') return;
    if (this.shortcut.kind === 'modifier') {
      if (event.code !== this.shortcut.code) return;
      const prev = this.state;
      this.state = 'idle';
      if (prev === 'armed' && !isVoiceShortcutCaptureActive()) {
        this.actions.start();
      }
      return;
    }
    if (event.code === this.shortcut.code) {
      this.state = 'idle';
    }
  }

  blur(): void {
    this.state = 'idle';
  }

  pointerDown(): void {
    if (this.state === 'armed') {
      this.state = 'idle';
    }
  }

  reset(): void {
    this.state = 'idle';
  }
}
