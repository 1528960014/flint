import React from 'react';
import { Mic } from 'lucide-react';
import { Tooltip } from '@openbitfun/ui';
import type { VoiceDictationController } from './useVoiceDictation';

interface VoiceInputButtonProps {
  dictation: VoiceDictationController;
  disabled?: boolean;
}

/**
 * Approved V2 light circular microphone trigger positioned beside the send button.
 */
export const VoiceInputButton: React.FC<VoiceInputButtonProps> = ({
  dictation,
  disabled = false,
}) => {
  if (!dictation.supported || !dictation.config.enabled) {
    return null;
  }

  const tooltip = dictation.needsModel
    ? dictation.isDownloadingModel
      ? '语音模型下载中，点击查看进度'
      : '语音输入尚未准备模型，点击前往设置下载或切换云端'
    : dictation.shortcutLabel
      ? `语音输入（按 ${dictation.shortcutLabel} 开始 / 再按一次结束）`
      : '点击开始语音输入';

  return (
    <Tooltip content={tooltip}>
      <button
        type="button"
        className="flint-voice-trigger flint-voice-trigger--v2"
        data-testid="chat-input-voice-btn"
        data-needs-model={dictation.needsModel ? 'true' : undefined}
        aria-label={tooltip}
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (dictation.needsModel) {
            dictation.openSettings();
          } else {
            dictation.toggle();
          }
        }}
      >
        <Mic size={16} strokeWidth={1.85} aria-hidden="true" />
        {dictation.needsModel ? <span className="flint-voice-trigger__dot" aria-hidden="true" /> : null}
      </button>
    </Tooltip>
  );
};
