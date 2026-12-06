import { api } from './ApiClient';
import { createTauriCommandError } from '../errors/TauriCommandError';

export type VoicePreparationPhase =
  | 'unprepared'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'failed'
  | 'cancelled';

export interface VoicePreparationState {
  phase: VoicePreparationPhase;
  step?: 'runtime' | 'model' | 'verify';
  resource?: string;
  completedBytes: number;
  totalBytes: number;
  source?: string;
  error?: string;
}

export interface VoiceLocalModelStatus {
  id: string;
  name: string;
  engine: 'sense-voice' | 'fun-asr-nano' | 'qwen3-asr';
  languages: string[];
  ramHint: string;
  description: string;
  recommended: boolean;
  downloadBytes: number;
  preparation: VoicePreparationState;
}

export interface VoiceCatalogResponse {
  supported: boolean;
  platformId?: string | null;
  runtimeReady: boolean;
  models: VoiceLocalModelStatus[];
  maxAudioSeconds: number;
  maxAudioBytes: number;
}

export interface VoiceTranscribeRequest {
  wavBase64: string;
  provider?: string;
  modelId?: string;
  language?: string;
}

export interface VoiceTranscribeResponse {
  text: string;
  audioSeconds: number;
  inferenceSeconds: number;
  provider: string;
  modelId: string;
}

export interface VoiceCloudTestResponse {
  success: boolean;
  elapsedMs: number;
  message: string;
}

export interface VoiceCorrectionChange {
  from: string;
  to: string;
  inVocabulary: boolean;
}

export interface VoiceCorrectResponse {
  text: string;
  changes: VoiceCorrectionChange[];
  modelName: string;
  elapsedMs: number;
}

export interface VoiceVocabularyEntry {
  term: string;
  aliases: string[];
  source: string;
  addedAt: string;
}

export interface VoiceVocabularySnapshot {
  terms: VoiceVocabularyEntry[];
  maxTerms: number;
}

export interface VoiceVocabAddResponse {
  vocabulary: VoiceVocabularySnapshot;
  added: number;
  merged: number;
}

const TRANSCRIBE_IPC_TIMEOUT_MS = 120_000;
const CORRECT_IPC_TIMEOUT_MS = 15_000;

export const voiceInputAPI = {
  async getCatalog(): Promise<VoiceCatalogResponse> {
    try {
      return await api.invoke('flint_voice_get_catalog', { request: {} });
    } catch (error) {
      throw createTauriCommandError('flint_voice_get_catalog', error);
    }
  },

  async prepareModel(modelId: string, downloadSource?: string): Promise<VoicePreparationState> {
    try {
      return await api.invoke('flint_voice_prepare_model', {
        request: { modelId, downloadSource },
      });
    } catch (error) {
      throw createTauriCommandError('flint_voice_prepare_model', error, { modelId });
    }
  },

  async cancelDownload(modelId: string): Promise<void> {
    try {
      await api.invoke('flint_voice_cancel_download', { request: { modelId } });
    } catch (error) {
      throw createTauriCommandError('flint_voice_cancel_download', error, { modelId });
    }
  },

  async removeModel(modelId: string): Promise<void> {
    try {
      await api.invoke('flint_voice_remove_model', { request: { modelId } });
    } catch (error) {
      throw createTauriCommandError('flint_voice_remove_model', error, { modelId });
    }
  },

  async transcribe(request: VoiceTranscribeRequest): Promise<VoiceTranscribeResponse> {
    try {
      return await api.invoke(
        'flint_voice_transcribe',
        { request },
        { timeout: TRANSCRIBE_IPC_TIMEOUT_MS },
      );
    } catch (error) {
      throw createTauriCommandError('flint_voice_transcribe', error, {
        provider: request.provider,
        modelId: request.modelId,
      });
    }
  },

  async testCloudConnection(
    baseUrl: string,
    apiKey: string,
    options?: { provider?: string; modelId?: string },
  ): Promise<VoiceCloudTestResponse> {
    try {
      return await api.invoke('flint_voice_test_cloud', {
        request: {
          baseUrl,
          apiKey,
          provider: options?.provider,
          modelId: options?.modelId,
        },
      });
    } catch (error) {
      throw createTauriCommandError('flint_voice_test_cloud', error, { baseUrl });
    }
  },

  async correctTranscript(
    text: string,
    options?: { modelId?: string; timeoutMs?: number },
  ): Promise<VoiceCorrectResponse> {
    try {
      return await api.invoke(
        'flint_voice_correct',
        { request: { text, modelId: options?.modelId, timeoutMs: options?.timeoutMs } },
        { timeout: CORRECT_IPC_TIMEOUT_MS },
      );
    } catch (error) {
      throw createTauriCommandError('flint_voice_correct', error);
    }
  },

  async listVocabulary(): Promise<VoiceVocabularySnapshot> {
    try {
      return await api.invoke('flint_voice_vocab_list', { request: {} });
    } catch (error) {
      throw createTauriCommandError('flint_voice_vocab_list', error);
    }
  },

  async addVocabularyEntries(
    entries: Array<{ term: string; aliases?: string[]; source?: string }>,
  ): Promise<VoiceVocabAddResponse> {
    try {
      return await api.invoke('flint_voice_vocab_add', {
        request: {
          entries: entries.map(item => ({
            term: item.term,
            aliases: item.aliases ?? [],
            source: item.source ?? 'manual',
          })),
        },
      });
    } catch (error) {
      throw createTauriCommandError('flint_voice_vocab_add', error);
    }
  },

  async removeVocabularyTerm(term: string): Promise<VoiceVocabularySnapshot> {
    try {
      return await api.invoke('flint_voice_vocab_remove', { request: { term } });
    } catch (error) {
      throw createTauriCommandError('flint_voice_vocab_remove', error, { term });
    }
  },

  async scanWorkspaceTerms(workspacePath: string, limit = 24): Promise<string[]> {
    try {
      const response = await api.invoke<{ terms: string[] }>('flint_voice_vocab_scan_workspace', {
        request: { workspacePath, limit },
      });
      return response.terms ?? [];
    } catch (error) {
      throw createTauriCommandError('flint_voice_vocab_scan_workspace', error, { workspacePath });
    }
  },
};
