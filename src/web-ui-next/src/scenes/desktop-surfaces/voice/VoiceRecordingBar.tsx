import { Check, Send, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { VoiceIntent, VoiceLevels, VoiceSnapshot } from '@/domains/desktop-surfaces/voice/dictation';
import { Button } from '@/ui/primitives/Button';
import { VoiceWaveform } from './VoiceWaveform';

const PHASE_LABEL = {
  idle: '语音输入', starting: '正在打开麦克风…', recording: '录音中', transcribing: '正在转写…',
  correcting: '正在纠错…', submitting: '正在提交听写…',
} as const;

function RecordingTime({ start }: { start: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  return <span aria-label={'已录 ' + seconds + ' 秒'} className="text-xs tabular-nums text-text-muted">
    {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
  </span>;
}

export interface VoiceRecordingBarProps {
  state: VoiceSnapshot;
  levels: VoiceLevels;
  onCancel: () => void;
  onFinish: (intent: VoiceIntent) => void;
  canSubmit?: boolean;
}

export function VoiceRecordingBar({ state, levels, onCancel, onFinish, canSubmit = false }: VoiceRecordingBarProps) {
  if (state.phase === 'idle') return null;
  const capturing = state.phase === 'recording';
  return <div data-slot="voice-recording-bar" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-surface px-3 py-2 text-text">
    <div className="flex items-center gap-2">
      <span className="rounded-md bg-accent/10 px-2 py-1 text-xs font-semibold" role="status">{PHASE_LABEL[state.phase]}</span>
      {capturing && state.startedAt !== undefined && <RecordingTime start={state.startedAt} />}
    </div>
    {capturing && <VoiceWaveform levels={levels} />}
    <div className="ml-auto flex flex-wrap items-center gap-1">
      {state.phase !== 'submitting' && <Button size="sm" variant="ghost" onClick={onCancel}><X size={14} />取消</Button>}
      {capturing && <>
        <Button size="sm" variant="primary" onClick={() => onFinish('draft')}><Check size={14} />插入草稿</Button>
        {canSubmit && <Button size="sm" onClick={() => onFinish('submit')}><Send size={14} />完成并发送</Button>}
      </>}
    </div>
  </div>;
}
