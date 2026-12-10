import { useCallback, useRef } from 'react';
import { Mic, MicOff, RotateCw, Settings2 } from 'lucide-react';
import { useVoiceDictation, type UseVoiceDictationOptions, type VoiceTarget } from '@/domains/desktop-surfaces/voice/useVoiceDictation';
import { useCapturePreferences } from '@/domains/desktop-surfaces/voice/useCapturePreferences';
import { voiceShortcutLabel } from '@/domains/desktop-surfaces/voice/voiceShortcutLabel';
import { Button, cn, Kbd } from '@/ui/primitives';
import { VoiceRecordingBar } from './VoiceRecordingBar';

export interface VoiceComposerSlotProps extends Omit<UseVoiceDictationOptions, 'settings' | 'composerRef'> {
  /** Include the owning text input for shortcuts; otherwise scope to this slot. */
  composerRef?: UseVoiceDictationOptions['composerRef'];
  /** The owning shell may supply an already verified preference snapshot. */
  settings?: UseVoiceDictationOptions['settings'];
  onOpenSettings?: () => void;
  className?: string;
}

export function VoiceComposerSlot({ onOpenSettings, className, settings: supplied, ...options }: VoiceComposerSlotProps) {
  const active = options.active !== false && !!options.target;
  const prefs = useCapturePreferences(active && supplied === undefined);
  const settings = supplied === undefined ? prefs.settings : supplied;
  const slot = useRef<HTMLDivElement>(null);
  const ownerGuard = options.isTargetActive;
  const isTargetActive = useCallback((t: VoiceTarget) => !!slot.current?.isConnected &&
    !slot.current.closest('[hidden],[inert],[aria-hidden="true"]') && (ownerGuard?.(t) ?? true), [ownerGuard]);
  const { dictation, state, enabled, supported } = useVoiceDictation({ ...options, composerRef: options.composerRef ?? slot, settings, isTargetActive });
  if (!active) return null;
  const shortcut = voiceShortcutLabel(settings?.shortcut || '');
  const local = settings?.provider === 'local';
  const unavailable = !supported ? '此窗口不能使用麦克风' :
    supplied === undefined && prefs.error ? '语音配置未读取' :
    !settings ? '正在读取语音配置…' : !settings.enabled ? '语音输入已关闭' : '';
  return <div ref={slot} data-slot="voice-composer-slot" className={cn('min-w-0 max-w-full text-text [-webkit-app-region:no-drag]', className)}>
    {state.phase === 'idle' ? <div className="flex flex-wrap items-center gap-1">
      <Button size="sm" variant="ghost" disabled={!enabled} onClick={() => void dictation.start()}
        aria-label="开始语音听写" title={unavailable || (local ? '在本机转写' : '音频将发送到所选云服务')}>
        {enabled ? <Mic size={14} /> : <MicOff size={14} />}
        {unavailable || (local ? '听写' : '云端听写')}
      </Button>
      {!unavailable && shortcut && <Kbd aria-label={'听写快捷键：' + shortcut}>{shortcut}</Kbd>}
      {supplied === undefined && prefs.error && supported && <Button size="icon" variant="ghost" aria-label="重新读取语音配置" onClick={prefs.retry}>
        <RotateCw size={14} /></Button>}
      {onOpenSettings && <Button size="icon" variant="ghost" aria-label="语音输入设置" title="语音输入设置" onClick={onOpenSettings}>
        <Settings2 size={14} /></Button>}
    </div> : <VoiceRecordingBar state={state} levels={dictation.levels} onCancel={dictation.cancel}
      onFinish={intent => void dictation.finish(intent)} canSubmit={!!options.onSubmit} />}
    {state.message && <p role={state.issue ? 'alert' : 'status'} className="mt-1 break-words text-xs text-text-muted">{state.message}</p>}
    {state.original && <details className="mt-1 text-xs text-text-muted">
      <summary className="flint-focus cursor-pointer">查看纠错前的原稿</summary>
      <p className="mt-1 whitespace-pre-wrap break-words select-text">{state.original}</p>
    </details>}
  </div>;
}
