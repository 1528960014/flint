/** Persist physical KeyboardEvent.code, not the character produced by the current layout. */
export const DEFAULT_VOICE_SHORTCUT = 'ControlRight';

const MODIFIERS = [
  ['Ctrl', 'ctrlKey', 'Control'],
  ['Alt', 'altKey', 'Alt'],
  ['Shift', 'shiftKey', 'Shift'],
  ['Meta', 'metaKey', 'Meta'],
] as const;

const modifierOf = (code: string) => MODIFIERS.find(([, , prefix]) =>
  code === prefix + 'Left' || code === prefix + 'Right');

function allowedCode(code: string) {
  return /^[A-Z][A-Za-z0-9]*$/.test(code) && !['Escape', 'Unidentified', 'Process'].includes(code);
}

function composing(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229 || event.key === 'Dead'
    || event.key === 'Process' || event.getModifierState('AltGraph');
}

/** Settings capture and gesture matching share this exact storage format. For a
 * modifier-only shortcut commit on clean keyup, not the prefix keydown of a chord. */
export function formatVoiceShortcut(event: KeyboardEvent): string | null {
  const { code } = event;
  if (event.repeat || composing(event) || !allowedCode(code)) return null;
  const modifier = modifierOf(code);
  if (modifier) {
    if (modifier[0] === 'Shift' || MODIFIERS.some(([, key]) => key !== modifier[1] && event[key])) return null;
    return code;
  }
  return [...MODIFIERS.filter(([, key]) => event[key]).map(([name]) => name), code].join('+');
}

/** Invalid/empty preferences disable the binding; never widen a malformed chord to a plain key. */
export function normalizeVoiceShortcut(raw: string): string | null {
  const parts = raw.split('+').map(part => part.trim());
  const code = parts.pop() ?? '';
  if (!allowedCode(code)) return null;
  const modifier = modifierOf(code);
  if (modifier) return parts.length === 0 && modifier[0] !== 'Shift' ? code : null;
  const names = parts.map(part => part.toLowerCase());
  const mods = MODIFIERS.filter(([name]) => names.includes(name.toLowerCase()));
  if (mods.length !== names.length) return null;
  return [...mods.map(([name]) => name), code].join('+');
}

let captureDepth = 0;
let captureEpoch = 0;

/** Settings may mount/unmount independently. Even a capture that opens and closes
 * between modifier down and up invalidates the old press. Release in effect cleanup. */
export function beginVoiceShortcutCapture(): () => void {
  captureDepth++;
  captureEpoch++;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    captureDepth--;
  };
}

export interface VoiceShortcutOptions {
  shortcut: string;
  onToggle: () => void;
  isSuppressed?: () => boolean;
  /** Query the owning recorder (including pending permission) for immediate stop
   * on modifier down. Without it, toggle on clean release; never guess mic state. */
  isActive?: () => boolean;
}

export function bindVoiceShortcut({
  shortcut, onToggle, isSuppressed, isActive,
}: VoiceShortcutOptions): () => void {
  const binding = normalizeVoiceShortcut(shortcut);
  if (!binding || typeof window === 'undefined') return () => {};
  const code = binding.split('+').at(-1)!;
  const lone = !!modifierOf(code);
  const others = new Set<string>();
  let armedAt: number | null = null;
  const disarm = () => { armedAt = null; };
  const reset = () => { disarm(); others.clear(); };
  const blocked = (e: KeyboardEvent) => captureDepth > 0 || isSuppressed?.() || e.defaultPrevented || composing(e);

  // Observe competing keys in capture phase: an editor can consume Ctrl+C before
  // bubbling to window. Perform the actual toggle in bubble phase so claimed keys win.
  function observe(e: KeyboardEvent) {
    if (e.code === code) return;
    disarm();
    if (e.type === 'keydown') others.add(e.code);
    else others.delete(e.code);
  }

  function keyDown(e: KeyboardEvent) {
    if (e.code !== code) return;
    if (blocked(e)) { disarm(); return; }
    if (e.repeat) return;
    disarm();
    if (formatVoiceShortcut(e) !== binding) return;
    if (lone) {
      if (others.size) return;
      if (isActive?.()) onToggle(); // Do not arm the following release.
      else armedAt = captureEpoch;
    } else if (![...others].some(key => !modifierOf(key))) {
      e.preventDefault();
      onToggle();
    }
  }

  function keyUp(e: KeyboardEvent) {
    if (e.code !== code) return;
    const clean = armedAt === captureEpoch && !others.size && !blocked(e) && formatVoiceShortcut(e) === binding;
    disarm();
    if (clean) onToggle();
  }

  const listeners = new window.AbortController();
  const { signal } = listeners;
  window.addEventListener('keydown', observe, { signal, capture: true });
  window.addEventListener('keyup', observe, { signal, capture: true });
  window.addEventListener('keydown', keyDown, { signal });
  window.addEventListener('keyup', keyUp, { signal });
  window.addEventListener('pointerdown', disarm, { signal, capture: true });
  window.addEventListener('compositionstart', disarm, { signal, capture: true });
  window.addEventListener('blur', reset, { signal });
  return () => { listeners.abort(); reset(); };
}
