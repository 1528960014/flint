import { normalizeVoiceShortcut } from './shortcutGesture';

export function voiceShortcutLabel(raw: string): string {
  const shortcut = normalizeVoiceShortcut(raw);
  if (!shortcut) return '';
  const label: Record<string, string> = {
    ControlRight: '右 Ctrl', ControlLeft: '左 Ctrl', AltRight: '右 Alt', AltLeft: '左 Alt',
    MetaRight: '右 Meta', MetaLeft: '左 Meta', Backquote: '`',
  };
  return shortcut.split('+').map(part => label[part] ?? part.replace(/^(Key|Digit)/, '')).join(' + ');
}
