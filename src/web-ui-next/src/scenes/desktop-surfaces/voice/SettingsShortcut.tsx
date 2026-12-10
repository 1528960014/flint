import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyEvent } from 'react';
import { Keyboard, X } from 'lucide-react';
import { beginVoiceShortcutCapture, formatVoiceShortcut } from '@/domains/desktop-surfaces/voice/shortcutGesture';
import { voiceShortcutLabel } from '@/domains/desktop-surfaces/voice/voiceShortcutLabel';
import { Button, Kbd } from '@/ui/primitives';

export interface SettingsShortcutProps { value: string; disabled: boolean; onChange(value: string): void }

export function SettingsShortcut({ value, disabled, onChange }: SettingsShortcutProps) {
  const release = useRef<(() => void) | null>(null);
  const modifier = useRef<string | null>(null);
  const keys = useRef(new Set<string>());
  const [capturing, setCapturing] = useState(false);
  const stop = useCallback(() => {
    release.current?.();
    release.current = null;
    keys.current.clear();
    modifier.current = null;
    setCapturing(false);
  }, []);

  useEffect(() => () => release.current?.(), []);
  useEffect(() => {
    if (!capturing) return;
    if (disabled) { stop(); return; }
    const onVisibility = () => { if (document.hidden) stop(); };
    window.addEventListener('blur', stop);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', stop);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [capturing, disabled, stop]);

  function handle(e: ReactKeyEvent<HTMLButtonElement>) {
    if (!release.current) return;
    const event = e.nativeEvent;
    if (event.code === 'Tab') { stop(); return; } // Always allow keyboard navigation out.
    e.stopPropagation();
    e.preventDefault();
    if (event.repeat) return;
    if (event.isComposing || event.keyCode === 229 || event.key === 'Dead' || event.key === 'Process' ||
        event.getModifierState('AltGraph')) { modifier.current = null; return; }
    if (event.code === 'Escape') { stop(); return; }
    const formatted = formatVoiceShortcut(event);
    if (e.type === 'keydown') {
      const clean = keys.current.size === 0;
      keys.current.add(event.code);
      modifier.current = null;
      if (/^(Control|Alt|Meta|Shift)(Right|Left)$/.test(event.code)) {
        if (clean && formatted) modifier.current = event.code;
        return;
      }
      if (!formatted) return;
      onChange(formatted);
      stop();
    } else {
      keys.current.delete(event.code);
      if (formatted && modifier.current === event.code && !keys.current.size) {
        onChange(formatted);
        stop();
      }
    }
  }

  return <div data-slot="voice-settings-shortcut" className="grid gap-2">
    <span className="text-sm font-medium">听写快捷键</span>
    <div className="flex flex-wrap items-center gap-2">
      <Kbd>{voiceShortcutLabel(value) || (value ? '无效快捷键' : '未设置')}</Kbd>
      <Button size="sm" disabled={disabled} aria-pressed={capturing} onBlur={stop} onKeyDownCapture={handle}
        onKeyUpCapture={handle} onCompositionStart={() => { modifier.current = null; }}
        onClick={e => {
          if (release.current) { stop(); return; }
          e.currentTarget.focus();
          release.current = beginVoiceShortcutCapture();
          setCapturing(true);
        }}>
        <Keyboard size={14} aria-hidden="true" />{capturing ? '取消录制' : '录制快捷键'}
      </Button>
      {value && <Button size="sm" variant="ghost" disabled={disabled || capturing} onClick={() => onChange('')}>
        <X size={14} aria-hidden="true" />禁用快捷键
      </Button>}
    </div>
    <p role="status" className="text-xs text-text-muted">{capturing
      ? '按下组合键，或单独按下并释放左／右修饰键。Esc 取消，Tab 离开。'
      : '仅在主窗口生效。默认单独释放右 Ctrl 开始听写。'}</p>
  </div>;
}
