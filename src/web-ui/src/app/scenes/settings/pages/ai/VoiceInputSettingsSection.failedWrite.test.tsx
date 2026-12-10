// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { VoiceInputSettingsSection } from './VoiceInputSettingsSection';

const service = vi.hoisted(() => ({ getSettingsAsync: vi.fn(), saveSettings: vi.fn() }));
const notification = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('@/infrastructure/config/services/AIExperienceConfigService', () => ({ aiExperienceConfigService: service }));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => notification }));
vi.mock('@/infrastructure/i18n/hooks/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useWorkspaceContext: () => ({ currentWorkspace: null, openedWorkspacesList: [] }),
}));
vi.mock('@/infrastructure/api/service-api/VoiceInputAPI', () => ({
  voiceInputAPI: {
    getCatalog: async () => ({ models: [] }),
    listVocabulary: async () => ({ terms: [] }),
  },
}));

afterEach(() => vi.unstubAllGlobals());

it('reloads the persisted fields after a partially applied preset instead of keeping or reverting the whole patch', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const initial = {
    enabled: true, provider: 'cloud', cloud_base_url: 'https://voice.example/v1', cloud_model_id: 'initial-model',
  };
  const patch = { cloud_base_url: 'https://api.groq.com/openai/v1', cloud_model_id: 'whisper-large-v3-turbo' };
  let finishReload!: (settings: { voice_input: typeof initial }) => void;
  service.getSettingsAsync
    .mockResolvedValueOnce({ voice_input: initial })
    .mockReturnValueOnce(new Promise(resolve => { finishReload = resolve; }));
  service.saveSettings.mockRejectedValueOnce(new Error('Model write failed'));

  try {
    await act(async () => root.render(<VoiceInputSettingsSection />));
    const endpoint = host.querySelector<HTMLInputElement>('input[placeholder="https://api.siliconflow.cn/v1"]')!;
    const model = host.querySelector<HTMLInputElement>('input[placeholder="FunAudioLLM/SenseVoiceSmall"]')!;
    const preset = Array.from(host.querySelectorAll('button')).find(el => el.textContent?.startsWith('Groq'))!;
    expect(endpoint.value).toBe(initial.cloud_base_url);
    expect(model.value).toBe(initial.cloud_model_id);

    await act(async () => preset.click());
    expect(service.saveSettings).toHaveBeenCalledWith({ voice_input: patch });
    expect(service.getSettingsAsync).toHaveBeenLastCalledWith({ forceRefresh: true, requireLoaded: true });
    expect(notification.error).toHaveBeenCalledOnce();
    expect(preset.disabled).toBe(true);

    // The host persisted only the URL; neither the optimistic patch nor the old snapshot is correct.
    await act(async () => finishReload({ voice_input: { ...initial, cloud_base_url: patch.cloud_base_url } }));
    expect(endpoint.value).toBe(patch.cloud_base_url);
    expect(model.value).toBe(initial.cloud_model_id);
    expect(preset.disabled).toBe(false);
    expect(service.saveSettings).toHaveBeenCalledOnce();
    expect(notification.success).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});
