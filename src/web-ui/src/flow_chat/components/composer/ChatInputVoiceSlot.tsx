import React, { useCallback } from 'react';
import { useSettingsStore } from '@/app/scenes/settings/settingsStore';
import type { SceneTabId } from '@/app/components/SceneBar/types';
import type { InputAction } from '../../reducers/inputReducer';
import type { RichTextInputElement } from '../RichTextInput';
import { useVoiceDictation } from '../../features/voiceInput/useVoiceDictation';
import { VoiceInputButton } from '../../features/voiceInput/VoiceInputButton';
import { VoiceRecordingBar } from '../../features/voiceInput/VoiceRecordingBar';
import { VoiceCorrectionNotice } from '../../features/voiceInput/VoiceCorrectionNotice';
import '../../features/voiceInput/voiceInput.scss';

export type ChatInputVoiceController = ReturnType<typeof useVoiceDictation>;

export interface UseChatInputVoiceOptions {
  enabled: boolean;
  blocked: boolean;
  inputValueRef: React.MutableRefObject<string>;
  richTextInputRef: React.RefObject<RichTextInputElement | null>;
  dispatchInput: (action: InputAction) => void;
  onSendOrCancel: (messageOverride?: string) => Promise<void> | void;
  openScene: (sceneId: SceneTabId) => void;
}

export interface UseChatInputVoiceResult {
  dictation: ChatInputVoiceController;
  isVoiceBarActive: boolean;
}

export function useChatInputVoice({
  enabled,
  blocked,
  inputValueRef,
  richTextInputRef,
  dispatchInput,
  onSendOrCancel,
  openScene,
}: UseChatInputVoiceOptions): UseChatInputVoiceResult {
  const handleOpenVoiceSettings = useCallback(() => {
    useSettingsStore.getState().openPage('ai.media');
    openScene('settings');
  }, [openScene]);

  const handleVoiceInsertText = useCallback((spoken: string) => {
    const clean = spoken.trim();
    if (!clean) return;
    const current = inputValueRef.current || '';
    const separator = current.length > 0 && !/[\s\n]$/.test(current) ? ' ' : '';
    const next = `${current}${separator}${clean}`;
    dispatchInput({ type: 'SET_VALUE', payload: next });
    inputValueRef.current = next;
    window.setTimeout(() => richTextInputRef.current?.focus(), 0);
  }, [dispatchInput, inputValueRef, richTextInputRef]);

  const handleVoiceReplaceSpan = useCallback((previousText: string, nextText: string) => {
    const current = inputValueRef.current || '';
    const idx = current.lastIndexOf(previousText);
    if (idx === -1) return;
    const updated = `${current.slice(0, idx)}${nextText}${current.slice(idx + previousText.length)}`;
    dispatchInput({ type: 'SET_VALUE', payload: updated });
    inputValueRef.current = updated;
    window.setTimeout(() => richTextInputRef.current?.focus(), 0);
  }, [dispatchInput, inputValueRef, richTextInputRef]);

  const handleVoiceSubmitAfterInsert = useCallback((spoken: string) => {
    const clean = spoken.trim();
    if (!clean) return;
    const current = inputValueRef.current || '';
    const separator = current.length > 0 && !/[\s\n]$/.test(current) ? ' ' : '';
    const combined = `${current}${separator}${clean}`;
    void onSendOrCancel(combined);
  }, [inputValueRef, onSendOrCancel]);

  const dictation = useVoiceDictation({
    enabled,
    blocked,
    onInsertText: handleVoiceInsertText,
    onReplaceSpan: handleVoiceReplaceSpan,
    onSubmitAfterInsert: handleVoiceSubmitAfterInsert,
    onOpenSettings: handleOpenVoiceSettings,
  });

  return {
    dictation,
    isVoiceBarActive: dictation.phase !== 'idle',
  };
}

export const ChatInputVoiceNotice: React.FC<{
  dictation: ChatInputVoiceController;
}> = ({ dictation }) => (
  <VoiceCorrectionNotice dictation={dictation} />
);

export const ChatInputVoiceBar: React.FC<{
  dictation: ChatInputVoiceController;
  canSend: boolean;
}> = ({ dictation, canSend }) => (
  <VoiceRecordingBar dictation={dictation} canSend={canSend} />
);

export const ChatInputVoiceTrigger: React.FC<{
  dictation: ChatInputVoiceController;
  disabled: boolean;
}> = ({ dictation, disabled }) => (
  <span
    style={{ display: 'contents' }}
    data-openbitfun-component="chat-input"
    data-openbitfun-part="voiceSlot"
  >
    <VoiceInputButton dictation={dictation} disabled={disabled} />
  </span>
);
