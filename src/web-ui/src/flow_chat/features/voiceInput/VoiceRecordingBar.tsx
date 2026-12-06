import React, { useEffect, useState } from 'react';
import { ArrowUp, Loader2, Square, X } from 'lucide-react';
import { Tooltip } from '@openbitfun/ui';
import { VoiceTrail } from './VoiceTrail';
import type { VoiceDictationController } from './useVoiceDictation';

interface VoiceRecordingBarProps {
  dictation: VoiceDictationController;
  canSend?: boolean;
}

const COUNTDOWN_SECONDS = 15;

function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export const VoiceRecordingBar: React.FC<VoiceRecordingBarProps> = ({
  dictation,
  canSend = true,
}) => {
  const { phase, startedAt, limitSeconds, engineShortLabel, getLevel } = dictation;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (phase !== 'recording') return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [phase]);

  const isProcessing = phase === 'transcribing' || phase === 'correcting';
  const elapsed = phase === 'recording' ? Math.max(0, (now - startedAt) / 1000) : 0;
  const remaining = limitSeconds - elapsed;
  const countdownThreshold = Math.min(COUNTDOWN_SECONDS, limitSeconds / 3);
  const isCountdown = phase === 'recording' && limitSeconds > 0 && remaining <= countdownThreshold;

  const processingText = phase === 'correcting'
    ? 'AI 术语纠错中…'
    : `${engineShortLabel} 识别中…`;

  return (
    <div
      className="flint-voice-bar"
      data-testid="chat-input-voice-bar"
      data-phase={phase}
      onMouseDown={(event) => event.preventDefault()}
    >
      <Tooltip content="取消本次语音输入 (Esc)">
        <button
          type="button"
          className="flint-voice-bar__cancel"
          aria-label="取消本次语音输入"
          onClick={dictation.cancel}
        >
          <X size={14} strokeWidth={2} aria-hidden="true" />
        </button>
      </Tooltip>

      {!isProcessing ? (
        <span className="flint-voice-bar__badge">
          <span className="flint-voice-bar__pulse" aria-hidden="true" />
          <span className="flint-voice-bar__engine">{engineShortLabel}</span>
        </span>
      ) : null}

      <div className="flint-voice-bar__wave-wrap">
        <VoiceTrail getLevel={getLevel} frozen={isProcessing} height={24} />
      </div>

      {isProcessing ? (
        <span className="flint-voice-bar__status">
          <Loader2 size={13} className="flint-voice-spin" aria-hidden="true" />
          <span>{processingText}</span>
        </span>
      ) : (
        <span
          className={`flint-voice-bar__clock ${isCountdown ? 'flint-voice-bar__clock--countdown' : ''}`}
          data-testid="voice-recording-clock"
        >
          {isCountdown
            ? `剩 ${formatClock(Math.ceil(Math.max(0, remaining)))}`
            : formatClock(elapsed)}
        </span>
      )}

      {!isProcessing ? (
        <>
          <Tooltip content="停止并转写到输入框">
            <button
              type="button"
              className="flint-voice-bar__stop"
              data-testid="voice-recording-stop-btn"
              aria-label="停止并转写到输入框"
              onClick={() => dictation.stop(false)}
            >
              <Square size={11} fill="currentColor" aria-hidden="true" />
            </button>
          </Tooltip>
          <Tooltip content="停止并直接发送">
            <button
              type="button"
              className="flint-voice-bar__send"
              data-testid="voice-recording-send-btn"
              aria-label="停止并直接发送"
              disabled={!canSend}
              onClick={() => dictation.stop(true)}
            >
              <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
            </button>
          </Tooltip>
        </>
      ) : null}
    </div>
  );
};
