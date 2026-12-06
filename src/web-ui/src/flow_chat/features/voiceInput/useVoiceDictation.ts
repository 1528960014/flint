import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  voiceInputAPI,
  type VoiceCatalogResponse,
  type VoiceCorrectionChange,
} from '@/infrastructure/api/service-api/VoiceInputAPI';
import {
  aiExperienceConfigService,
  type AIExperienceSettings,
} from '@/infrastructure/config/services/AIExperienceConfigService';
import type { VoiceInputSettings } from '@/infrastructure/config/types';
import { createLogger } from '@/shared/utils/logger';
import {
  isVoiceCaptureSupported,
  startRecording,
  VoiceRecorderError,
  type ActiveRecording,
  type VoiceRecorderErrorCode,
} from './recorder';
import {
  formatVoiceShortcutLabel,
  parseVoiceShortcut,
  ShortcutGesture,
} from './shortcutGesture';

const log = createLogger('VoiceDictation');

export type DictationPhase = 'idle' | 'starting' | 'recording' | 'transcribing' | 'correcting';

export type DictationIssue =
  | 'permission'
  | 'noDevice'
  | 'deviceBusy'
  | 'unavailable'
  | 'interrupted'
  | 'notReady'
  | 'invalidAudio'
  | 'unknownProvider'
  | 'failed'
  | 'noSpeech'
  | 'tooShort';

export type CorrectionNoticeKind = 'changes' | 'timeout' | 'failed' | 'retrying';

export interface VoiceCorrectionItem extends VoiceCorrectionChange {
  reverted?: boolean;
}

export interface VoiceCorrectionNoticeState {
  id: number;
  kind: CorrectionNoticeKind;
  heard: string;
  corrected: string;
  currentText: string;
  changes: VoiceCorrectionItem[];
  modelName: string | null;
  elapsedMs: number | null;
}

export interface UseVoiceDictationOptions {
  /** Whether the composer is active and allowed to accept voice dictation. */
  enabled: boolean;
  /** Whether the composer is currently blocked from receiving new text. */
  blocked: boolean;
  /** Inserts dictated text into the active composer draft. */
  onInsertText: (text: string) => void;
  /** Replaces a previously inserted dictated span (for undo/revert/retry). */
  onReplaceSpan: (previousText: string, nextText: string) => void;
  /** Sends the composer message immediately after dictation finishes (stop & send). */
  onSubmitAfterInsert?: (text: string) => void;
  /** Opens the media & voice settings page. */
  onOpenSettings: () => void;
}

const MIN_RECORDING_SECONDS = 0.35;
const CORRECTION_BUDGET_MS = 3_000;
const CORRECTION_RETRY_BUDGET_MS = 10_000;
const ISSUE_AUTO_DISMISS_MS = 8_000;

function mapRecorderIssue(code: VoiceRecorderErrorCode): DictationIssue {
  switch (code) {
    case 'permission':
      return 'permission';
    case 'no-device':
      return 'noDevice';
    case 'device-busy':
      return 'deviceBusy';
    case 'unavailable':
      return 'unavailable';
    case 'interrupted':
      return 'interrupted';
    default:
      return 'failed';
  }
}

function mapBackendIssue(error: unknown): DictationIssue {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  if (msg.includes('voice/not-ready')) return 'notReady';
  if (msg.includes('voice/invalid-audio')) return 'invalidAudio';
  if (msg.includes('voice/unknown-provider')) return 'unknownProvider';
  return 'failed';
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof DOMException && error.name === 'AbortError'
  ) || (
    error instanceof Error && error.name === 'AbortError'
  );
}

export interface VoiceDictationController {
  supported: boolean;
  config: VoiceInputSettings;
  catalog: VoiceCatalogResponse | null;
  needsModel: boolean;
  isDownloadingModel: boolean;
  engineShortLabel: string;
  shortcutLabel: string;
  phase: DictationPhase;
  startedAt: number;
  limitSeconds: number;
  issue: DictationIssue | null;
  correctionNotice: VoiceCorrectionNoticeState | null;
  getLevel: () => number;
  toggle: () => void;
  start: () => void;
  stop: (sendAfter?: boolean) => void;
  cancel: () => void;
  dismissIssue: () => void;
  dismissNotice: () => void;
  revertChange: (index: number) => void;
  revertAllChanges: () => void;
  addChangeToVocabulary: (index: number) => Promise<void>;
  retryCorrection: () => Promise<void>;
  openSettings: () => void;
  refreshCatalog: () => Promise<void>;
}

export function useVoiceDictation(options: UseVoiceDictationOptions): VoiceDictationController {
  const {
    enabled,
    blocked,
    onInsertText,
    onReplaceSpan,
    onSubmitAfterInsert,
    onOpenSettings,
  } = options;

  const supported = useMemo(() => isVoiceCaptureSupported(), []);
  const [config, setConfig] = useState<VoiceInputSettings>(
    () => aiExperienceConfigService.getSettings().voice_input,
  );
  const [catalog, setCatalog] = useState<VoiceCatalogResponse | null>(null);
  const [phase, setPhase] = useState<DictationPhase>('idle');
  const [startedAt, setStartedAt] = useState(0);
  const [issue, setIssue] = useState<DictationIssue | null>(null);
  const [correctionNotice, setCorrectionNotice] = useState<VoiceCorrectionNoticeState | null>(null);

  const phaseRef = useRef<DictationPhase>('idle');
  phaseRef.current = phase;
  const configRef = useRef<VoiceInputSettings>(config);
  configRef.current = config;
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  const recordingRef = useRef<ActiveRecording | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stopWhenReadyRef = useRef(false);
  const sendAfterRef = useRef(false);
  const noticeSeqRef = useRef(0);
  const issueTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onInsertRef = useRef(onInsertText);
  onInsertRef.current = onInsertText;
  const onReplaceRef = useRef(onReplaceSpan);
  onReplaceRef.current = onReplaceSpan;
  const onSubmitRef = useRef(onSubmitAfterInsert);
  onSubmitRef.current = onSubmitAfterInsert;
  const onOpenSettingsRef = useRef(onOpenSettings);
  onOpenSettingsRef.current = onOpenSettings;

  const refreshCatalog = useCallback(async () => {
    try {
      const next = await voiceInputAPI.getCatalog();
      setCatalog(next);
    } catch (error) {
      log.debug('Voice catalog unavailable in current runtime', error);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void aiExperienceConfigService.getSettingsAsync().then((settings: AIExperienceSettings) => {
      if (active && settings.voice_input) {
        setConfig(settings.voice_input);
      }
    }).catch(() => {});

    const unsub = aiExperienceConfigService.addChangeListener((settings: AIExperienceSettings) => {
      if (settings.voice_input) {
        setConfig(settings.voice_input);
      }
    });

    if (supported) {
      void refreshCatalog();
    }
    return () => {
      active = false;
      unsub();
    };
  }, [refreshCatalog, supported]);

  const activeLocalModel = useMemo(() => {
    if (!catalog) return null;
    return catalog.models.find(m => m.id === config.model_id) ?? catalog.models[0] ?? null;
  }, [catalog, config.model_id]);

  const needsModel = useMemo(() => {
    if (config.provider === 'gemini') {
      return !config.cloud_api_key?.trim();
    }
    if (config.provider === 'cloud') {
      return !(config.cloud_api_key?.trim() && config.cloud_base_url?.trim());
    }
    if (!activeLocalModel) return false;
    return activeLocalModel.preparation.phase !== 'ready';
  }, [activeLocalModel, config.cloud_api_key, config.cloud_base_url, config.provider]);

  const isDownloadingModel = useMemo(() => {
    if (config.provider === 'cloud' || config.provider === 'gemini' || !activeLocalModel) return false;
    return (
      activeLocalModel.preparation.phase === 'downloading'
      || activeLocalModel.preparation.phase === 'verifying'
    );
  }, [activeLocalModel, config.provider]);

  const engineShortLabel = useMemo(() => {
    if (config.provider === 'gemini') {
      return 'Gemini';
    }
    if (config.provider === 'cloud') {
      return 'Cloud';
    }
    if (!activeLocalModel) return 'SenseVoice';
    if (activeLocalModel.id.startsWith('funasr')) return 'Fun-ASR';
    if (activeLocalModel.id.startsWith('qwen3')) return 'Qwen3-ASR';
    return 'SenseVoice';
  }, [activeLocalModel, config.provider]);

  const shortcutLabel = useMemo(
    () => formatVoiceShortcutLabel(config.shortcut_code),
    [config.shortcut_code],
  );

  const showIssue = useCallback((nextIssue: DictationIssue) => {
    setIssue(nextIssue);
    if (issueTimerRef.current !== null) {
      clearTimeout(issueTimerRef.current);
    }
    issueTimerRef.current = setTimeout(() => {
      setIssue(null);
      issueTimerRef.current = null;
    }, ISSUE_AUTO_DISMISS_MS);
  }, []);

  const dismissIssue = useCallback(() => {
    if (issueTimerRef.current !== null) {
      clearTimeout(issueTimerRef.current);
      issueTimerRef.current = null;
    }
    setIssue(null);
  }, []);

  const dismissNotice = useCallback(() => {
    setCorrectionNotice(null);
  }, []);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    stopWhenReadyRef.current = false;
    sendAfterRef.current = false;
    recordingRef.current?.cancel();
    recordingRef.current = null;
    setPhase('idle');
  }, []);

  const stop = useCallback((sendAfter = false) => {
    if (sendAfter) {
      sendAfterRef.current = true;
    }
    if (phaseRef.current === 'starting') {
      stopWhenReadyRef.current = true;
      return;
    }
    if (phaseRef.current !== 'recording') {
      return;
    }

    const activeRecording = recordingRef.current;
    recordingRef.current = null;
    if (!activeRecording) {
      setPhase('idle');
      return;
    }

    const controller = abortRef.current;
    setPhase('transcribing');

    void (async () => {
      try {
        const result = await activeRecording.stop();
        if (controller?.signal.aborted) return;

        if (!result.wavBase64 || result.seconds < MIN_RECORDING_SECONDS) {
          setPhase('idle');
          showIssue('tooShort');
          return;
        }

        const cfg = configRef.current;
        const isRemote = cfg.provider === 'cloud' || cfg.provider === 'gemini';
        const transcript = await voiceInputAPI.transcribe({
          wavBase64: result.wavBase64,
          provider: cfg.provider,
          modelId: isRemote ? cfg.cloud_model_id : cfg.model_id,
          language: cfg.default_language,
        });
        if (controller?.signal.aborted) return;

        const heard = transcript.text.trim();
        if (!heard) {
          setPhase('idle');
          showIssue('noSpeech');
          return;
        }

        let finalText = heard;
        let nextNotice: VoiceCorrectionNoticeState | null = null;

        // Gemini multimodal transcription already injects vocabulary and fixes technical terms in one pass.
        if (cfg.provider !== 'gemini' && cfg.correction_enabled !== false) {
          setPhase('correcting');
          try {
            const corrected = await voiceInputAPI.correctTranscript(heard, {
              modelId: cfg.correction_model_id || undefined,
              timeoutMs: CORRECTION_BUDGET_MS,
            });
            if (controller?.signal.aborted) return;

            if (corrected.text.trim()) {
              finalText = corrected.text.trim();
            }
            if (corrected.changes.length > 0 && finalText !== heard) {
              noticeSeqRef.current += 1;
              nextNotice = {
                id: noticeSeqRef.current,
                kind: 'changes',
                heard,
                corrected: finalText,
                currentText: finalText,
                changes: corrected.changes.map(c => ({ ...c, reverted: false })),
                modelName: corrected.modelName || null,
                elapsedMs: corrected.elapsedMs ?? null,
              };
            }
          } catch (corrErr) {
            if (controller?.signal.aborted) return;
            const msg = corrErr instanceof Error ? corrErr.message : String(corrErr);
            if (!msg.includes('voice/correction-unavailable')) {
              noticeSeqRef.current += 1;
              nextNotice = {
                id: noticeSeqRef.current,
                kind: msg.includes('timeout') ? 'timeout' : 'failed',
                heard,
                corrected: heard,
                currentText: heard,
                changes: [],
                modelName: null,
                elapsedMs: null,
              };
            }
          }
        }

        setPhase('idle');
        abortRef.current = null;
        const shouldSend = sendAfterRef.current;
        sendAfterRef.current = false;

        if (shouldSend && onSubmitRef.current) {
          onSubmitRef.current(finalText);
          setCorrectionNotice(null);
        } else {
          onInsertRef.current(finalText);
          setCorrectionNotice(nextNotice);
        }
      } catch (error) {
        if (isAbortError(error) || controller?.signal.aborted) return;
        setPhase('idle');
        abortRef.current = null;
        sendAfterRef.current = false;
        if (error instanceof VoiceRecorderError) {
          showIssue(mapRecorderIssue(error.code));
        } else {
          const mapped = mapBackendIssue(error);
          if (mapped === 'notReady') {
            void refreshCatalog();
          }
          showIssue(mapped);
        }
      }
    })();
  }, [refreshCatalog, showIssue]);

  const start = useCallback(() => {
    if (!supported || !configRef.current.enabled || blockedRef.current) return;
    if (phaseRef.current !== 'idle') return;
    if (needsModel) {
      showIssue('notReady');
      return;
    }

    dismissIssue();
    setCorrectionNotice(null);
    const controller = new AbortController();
    abortRef.current = controller;
    stopWhenReadyRef.current = false;
    sendAfterRef.current = false;
    setPhase('starting');

    const cfg = configRef.current;
    const maxSec = Math.max(10, Math.min(300, cfg.max_recording_seconds || 60));

    void startRecording({
      deviceId: cfg.microphone_device_id || undefined,
      maxSeconds: maxSec,
      signal: controller.signal,
      onLimitReached: () => {
        stop(false);
      },
      onInterrupted: (err) => {
        if (controller.signal.aborted) return;
        recordingRef.current = null;
        abortRef.current = null;
        setPhase('idle');
        showIssue(mapRecorderIssue(err.code));
      },
    }).then((recording) => {
      if (controller.signal.aborted) {
        recording.cancel();
        return;
      }
      recordingRef.current = recording;
      setStartedAt(Date.now());
      setPhase('recording');
      if (stopWhenReadyRef.current) {
        stopWhenReadyRef.current = false;
        stop(sendAfterRef.current);
      }
    }).catch((error) => {
      if (isAbortError(error) || controller.signal.aborted) return;
      abortRef.current = null;
      setPhase('idle');
      if (error instanceof VoiceRecorderError) {
        showIssue(mapRecorderIssue(error.code));
      } else {
        showIssue('failed');
      }
    });
  }, [dismissIssue, needsModel, showIssue, stop, supported]);

  const toggle = useCallback(() => {
    if (phaseRef.current === 'idle') {
      start();
    } else if (phaseRef.current === 'recording' || phaseRef.current === 'starting') {
      stop(false);
    }
  }, [start, stop]);

  // Global shortcut gesture binding (tap <300ms to toggle, hold >=300ms for push-to-talk).
  useEffect(() => {
    if (!enabled || !supported || !config.enabled) return;
    const parsed = parseVoiceShortcut(config.shortcut_code);
    if (!parsed) return;

    const gesture = new ShortcutGesture(parsed, {
      isActive: () => phaseRef.current === 'recording' || phaseRef.current === 'starting',
      start: () => start(),
      stop: () => stop(false),
      cancel: () => cancel(),
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === 'Escape' && phaseRef.current !== 'idle') {
        event.preventDefault();
        cancel();
        gesture.reset();
        return;
      }
      if (gesture.keyDown(event)) {
        event.preventDefault();
      }
    };
    const onKeyUp = (event: KeyboardEvent) => gesture.keyUp(event);
    const onBlur = () => gesture.blur();
    const onPointerDown = () => gesture.pointerDown();

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pointerdown', onPointerDown, true);

    return () => {
      gesture.reset();
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [cancel, config.enabled, config.shortcut_code, enabled, start, stop, supported]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      recordingRef.current?.cancel();
      if (issueTimerRef.current !== null) {
        clearTimeout(issueTimerRef.current);
      }
    };
  }, []);

  const getLevel = useCallback(() => {
    return recordingRef.current?.getLevel() ?? 0;
  }, []);

  const revertChange = useCallback((index: number) => {
    setCorrectionNotice((current) => {
      if (!current || current.kind !== 'changes') return current;
      const target = current.changes[index];
      if (!target || target.reverted) return current;
      const nextText = current.currentText.replace(target.to, target.from);
      onReplaceRef.current(current.currentText, nextText);
      const nextChanges = current.changes.map((c, idx) => (
        idx === index ? { ...c, reverted: true } : c
      ));
      if (nextChanges.every(c => c.reverted)) {
        return null;
      }
      return {
        ...current,
        currentText: nextText,
        changes: nextChanges,
      };
    });
  }, []);

  const revertAllChanges = useCallback(() => {
    setCorrectionNotice((current) => {
      if (!current) return null;
      if (current.currentText !== current.heard) {
        onReplaceRef.current(current.currentText, current.heard);
      }
      return null;
    });
  }, []);

  const addChangeToVocabulary = useCallback(async (index: number) => {
    const current = correctionNotice;
    if (!current || current.kind !== 'changes') return;
    const item = current.changes[index];
    if (!item || item.inVocabulary) return;
    try {
      await voiceInputAPI.addVocabularyEntries([
        { term: item.to, aliases: [item.from], source: 'correction' },
      ]);
      setCorrectionNotice((prev) => {
        if (!prev || prev.id !== current.id) return prev;
        return {
          ...prev,
          changes: prev.changes.map((c, idx) => (
            idx === index ? { ...c, inVocabulary: true } : c
          )),
        };
      });
    } catch (error) {
      log.warn('Failed to add correction term to vocabulary', error);
    }
  }, [correctionNotice]);

  const retryCorrection = useCallback(async () => {
    const current = correctionNotice;
    if (!current) return;
    setCorrectionNotice({ ...current, kind: 'retrying' });
    try {
      const cfg = configRef.current;
      const corrected = await voiceInputAPI.correctTranscript(current.heard, {
        modelId: cfg.correction_model_id || undefined,
        timeoutMs: CORRECTION_RETRY_BUDGET_MS,
      });
      const nextText = corrected.text.trim() || current.heard;
      if (nextText !== current.currentText) {
        onReplaceRef.current(current.currentText, nextText);
      }
      if (corrected.changes.length === 0 || nextText === current.heard) {
        setCorrectionNotice(null);
        return;
      }
      noticeSeqRef.current += 1;
      setCorrectionNotice({
        id: noticeSeqRef.current,
        kind: 'changes',
        heard: current.heard,
        corrected: nextText,
        currentText: nextText,
        changes: corrected.changes.map(c => ({ ...c, reverted: false })),
        modelName: corrected.modelName || null,
        elapsedMs: corrected.elapsedMs ?? null,
      });
    } catch {
      setCorrectionNotice({ ...current, kind: 'failed' });
    }
  }, [correctionNotice]);

  const openSettings = useCallback(() => {
    onOpenSettingsRef.current();
  }, []);

  return {
    supported,
    config,
    catalog,
    needsModel,
    isDownloadingModel,
    engineShortLabel,
    shortcutLabel,
    phase,
    startedAt,
    limitSeconds: Math.max(10, Math.min(300, config.max_recording_seconds || 60)),
    issue,
    correctionNotice,
    getLevel,
    toggle,
    start,
    stop,
    cancel,
    dismissIssue,
    dismissNotice,
    revertChange,
    revertAllChanges,
    addChangeToVocabulary,
    retryCorrection,
    openSettings,
    refreshCatalog,
  };
}
