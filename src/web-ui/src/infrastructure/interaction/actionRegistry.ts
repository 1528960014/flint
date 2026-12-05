/**
 * Global Action Registry & Priority Keyboard Dispatcher (Arc Round 7).
 *
 * Replaces scattered per-component `keydown` / `preventDefault` calls with:
 * - Stable action identifiers (`ActionId`) for customization & conflict detection
 * - Priority-based arbitration (`priorityToShortcuts`) instead of listener mount order
 * - Explicit `webContentConsumedHotkey` acknowledgment so editors/inputs/webviews
 *   report consumed keys instead of racing with global listeners
 * - Cross-platform modifier normalization (`Mod` -> Meta on macOS, Ctrl elsewhere)
 */

import { recordDiagnosticAction } from '@/infrastructure/diagnostics';

export interface ShortcutContext {
  scope?: string;
  isEditableTarget?: boolean;
  /** Set true if embedded web content / Monaco / input already consumed this key. */
  webContentConsumedHotkey?: boolean;
  activePresentationKind?: string | null;
}

export interface RegisteredAction {
  id: string;
  label: string;
  /** Normalized chord, e.g. `Mod+K`, `Mod+Shift+P`, `Escape`. */
  shortcut: string;
  /** Higher priority wins conflicts (0..1000). */
  priority: number;
  /** Optional predicate determining if this action is eligible in the current context. */
  when?: (ctx: ShortcutContext) => boolean;
  /** Return `false` if the handler declined to consume the event. */
  handler: (event: KeyboardEvent, ctx: ShortcutContext) => boolean | void;
  /** Allow firing even when focus is inside an editable element (default false unless Mod/Escape). */
  allowInInput?: boolean;
}

export interface ShortcutDispatchResult {
  handled: boolean;
  actionId: string | null;
  reason: 'matched' | 'web-content-consumed' | 'editable-target' | 'no-match';
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
}

/**
 * Normalizes a shortcut string into canonical form (`Mod+Alt+Shift+Key`).
 */
export function normalizeShortcutChord(chord: string): string {
  const parts = chord
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return '';

  let hasMod = false;
  let hasCtrl = false;
  let hasMeta = false;
  let hasAlt = false;
  let hasShift = false;
  let key = '';

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'mod' || lower === 'cmdorctrl') hasMod = true;
    else if (lower === 'ctrl' || lower === 'control') hasCtrl = true;
    else if (lower === 'cmd' || lower === 'meta' || lower === 'command') hasMeta = true;
    else if (lower === 'alt' || lower === 'option') hasAlt = true;
    else if (lower === 'shift') hasShift = true;
    else key = part.length === 1 ? part.toUpperCase() : part[0]!.toUpperCase() + part.slice(1);
  }

  const out: string[] = [];
  if (hasMod) out.push('Mod');
  if (hasCtrl) out.push('Ctrl');
  if (hasMeta) out.push('Meta');
  if (hasAlt) out.push('Alt');
  if (hasShift) out.push('Shift');
  if (key) out.push(key);
  return out.join('+');
}

export function eventToNormalizedChord(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  mac = isMacPlatform(),
): string {
  const parts: string[] = [];
  const modPressed = mac ? event.metaKey : event.ctrlKey;
  const secondaryPressed = mac ? event.ctrlKey : event.metaKey;

  if (modPressed) parts.push('Mod');
  if (secondaryPressed) parts.push(mac ? 'Ctrl' : 'Meta');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');

  const rawKey = event.key;
  if (rawKey && !['Control', 'Meta', 'Alt', 'Shift'].includes(rawKey)) {
    const normalizedKey =
      rawKey === ' '
        ? 'Space'
        : rawKey.length === 1
          ? rawKey.toUpperCase()
          : rawKey[0]!.toUpperCase() + rawKey.slice(1);
    parts.push(normalizedKey);
  }

  return parts.join('+');
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"], .monaco-editor'));
}

export class ActionRegistry {
  private readonly actions = new Map<string, RegisteredAction>();
  private readonly customBindings = new Map<string, string>();
  private readonly consumedEvents = new WeakSet<Event>();

  registerAction(action: RegisteredAction): () => void {
    const normalized: RegisteredAction = {
      ...action,
      shortcut: normalizeShortcutChord(action.shortcut),
    };
    this.actions.set(action.id, normalized);
    return () => {
      if (this.actions.get(action.id) === normalized) {
        this.actions.delete(action.id);
      }
    };
  }

  rebindShortcut(actionId: string, newShortcut: string): boolean {
    if (!this.actions.has(actionId)) return false;
    this.customBindings.set(actionId, normalizeShortcutChord(newShortcut));
    return true;
  }

  resetAllShortcuts(): void {
    this.customBindings.clear();
  }

  getEffectiveShortcut(actionId: string): string | null {
    const action = this.actions.get(actionId);
    if (!action) return null;
    return this.customBindings.get(actionId) ?? action.shortcut;
  }

  listActions(): Array<RegisteredAction & { effectiveShortcut: string }> {
    return Array.from(this.actions.values())
      .map((action) => ({
        ...action,
        effectiveShortcut: this.customBindings.get(action.id) ?? action.shortcut,
      }))
      .sort((a, b) => b.priority - a.priority);
  }

  /**
   * Called by embedded editors/inputs/webviews when they intentionally consume
   * a keyboard event (`webContentConsumedHotkey`), preventing global hijacking.
   */
  markWebContentConsumed(event: Event): void {
    this.consumedEvents.add(event);
  }

  dispatchKeyboardEvent(
    event: KeyboardEvent,
    context: ShortcutContext = {},
    mac = isMacPlatform(),
  ): ShortcutDispatchResult {
    if (
      event.defaultPrevented ||
      context.webContentConsumedHotkey ||
      this.consumedEvents.has(event)
    ) {
      return { handled: false, actionId: null, reason: 'web-content-consumed' };
    }

    const chord = eventToNormalizedChord(event, mac);
    if (!chord) {
      return { handled: false, actionId: null, reason: 'no-match' };
    }

    const editable = context.isEditableTarget ?? isEditableEventTarget(event.target);
    const enrichedCtx: ShortcutContext = { ...context, isEditableTarget: editable };

    const candidates = Array.from(this.actions.values())
      .filter((action) => (this.customBindings.get(action.id) ?? action.shortcut) === chord)
      .sort((a, b) => b.priority - a.priority);

    if (candidates.length === 0) {
      return { handled: false, actionId: null, reason: 'no-match' };
    }

    let blockedByEditable = false;
    for (const action of candidates) {
      if (editable && !action.allowInInput && !chord.startsWith('Mod+') && chord !== 'Escape') {
        blockedByEditable = true;
        continue;
      }
      if (action.when && !action.when(enrichedCtx)) {
        continue;
      }
      const outcome = action.handler(event, enrichedCtx);
      if (outcome !== false) {
        event.preventDefault();
        recordDiagnosticAction('shortcuts', 'dispatch', `${action.id} (${chord})`);
        return { handled: true, actionId: action.id, reason: 'matched' };
      }
    }

    return {
      handled: false,
      actionId: null,
      reason: blockedByEditable ? 'editable-target' : 'no-match',
    };
  }

  attachGlobalListener(
    target: EventTarget = window,
    getContext?: () => ShortcutContext,
  ): () => void {
    const listener = (raw: Event) => {
      this.dispatchKeyboardEvent(raw as KeyboardEvent, getContext?.() ?? {});
    };
    target.addEventListener('keydown', listener);
    return () => target.removeEventListener('keydown', listener);
  }

  clearForTests(): void {
    this.actions.clear();
    this.customBindings.clear();
  }
}

export const globalActionRegistry = new ActionRegistry();
