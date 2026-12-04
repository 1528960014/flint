import { beforeEach, describe, expect, it, vi } from 'vitest';

const configManagerMock = vi.hoisted(() => ({
  hasCachedConfig: vi.fn(() => false),
  getCachedConfig: vi.fn(),
  getConfig: vi.fn(),
  setConfig: vi.fn(),
  watch: vi.fn(),
}));

const configApiMock = vi.hoisted(() => ({
  getConfig: vi.fn(),
}));

vi.mock('./ConfigManager', () => ({
  configManager: configManagerMock,
}));

vi.mock('@/infrastructure/api/service-api/ConfigAPI', () => ({
  configAPI: configApiMock,
}));

vi.mock('@/shared/utils/logger', () => ({
  createLogger: () => ({
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

describe('AIExperienceConfigService startup behavior', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    configManagerMock.watch.mockReturnValue(() => undefined);
  });

  it('exposes trusted data synchronously and retains it after a failed refresh', async () => {
    configManagerMock.getConfig.mockResolvedValueOnce({ enable_workspace_search: false });
    const { aiExperienceConfigService } = await import('./AIExperienceConfigService');
    expect(aiExperienceConfigService.getCachedSettings()).toBeNull();
    await aiExperienceConfigService.getSettingsAsync({ requireLoaded: true });
    expect(aiExperienceConfigService.getCachedSettings()?.enable_workspace_search).toBe(false);
    configManagerMock.getConfig.mockRejectedValueOnce(new Error('offline'));
    await aiExperienceConfigService.reload();
    expect(aiExperienceConfigService.getCachedSettings()?.enable_workspace_search).toBe(false);
  });

  it('cannot repopulate the cache from a previous device read', async () => {
    const { activateSurface } = await import('@/infrastructure/peer-device/deviceSurface');
    const { aiExperienceConfigService } = await import('./AIExperienceConfigService');
    let finish!: (value: unknown) => void;
    configManagerMock.getConfig.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = aiExperienceConfigService.getSettingsAsync();
    activateSurface('peer');
    const rejected = expect(pending).rejects.toMatchObject({ isSurfaceChangedError: true });
    finish({ enable_workspace_search: true });
    await rejected;
    expect(aiExperienceConfigService.getCachedSettings()).toBeNull();
  });

  it('does not read app.ai_experience during module import', async () => {
    await import('./AIExperienceConfigService');
    await Promise.resolve();

    expect(configManagerMock.getConfig).not.toHaveBeenCalled();
  });

  it('loads settings lazily when requested', async () => {
    configManagerMock.getConfig.mockResolvedValueOnce({
      enable_workspace_search: false,
    });
    const { aiExperienceConfigService } = await import('./AIExperienceConfigService');

    await aiExperienceConfigService.getSettingsAsync();

    expect(configManagerMock.watch).toHaveBeenCalledTimes(1);
    expect(configManagerMock.watch).toHaveBeenCalledWith('app.ai_experience', expect.any(Function));
    expect(configManagerMock.getConfig).toHaveBeenCalledTimes(1);
    expect(configManagerMock.getConfig).toHaveBeenCalledWith('app.ai_experience');
  });

  it('does not reset cloud voice input when a stale settings view toggles another feature', async () => {
    const persisted = {
      enable_workspace_search: true,
      voice_input: { provider: 'cloud', model_id: 'cloud-fixture', microphone_device_id: 'saved-mic' },
      quick_actions: [{ id: 'fixture', label: 'Fixture', prompt: 'fixture', enabled: true }],
    };
    configManagerMock.getConfig.mockResolvedValue(persisted);
    configManagerMock.setConfig.mockImplementation(async (path: string, value: unknown) => {
      expect(path).toBe('app.ai_experience.enable_workspace_search');
      persisted.enable_workspace_search = value as boolean;
    });
    const { aiExperienceConfigService } = await import('./AIExperienceConfigService');

    // No preceding read is required; fallback defaults must never be saved.
    await aiExperienceConfigService.saveSettings({ enable_workspace_search: false });
    await aiExperienceConfigService.reload();
    expect(aiExperienceConfigService.getSettings()).toMatchObject({
      enable_workspace_search: false,
      voice_input: persisted.voice_input,
      quick_actions: persisted.quick_actions,
    });
    expect(configManagerMock.setConfig).toHaveBeenCalledTimes(1);
  });

  it('updates only an edited voice input field and preserves an explicitly empty quick action list', async () => {
    configManagerMock.getConfig.mockResolvedValue({ quick_actions: [] });
    configManagerMock.setConfig.mockResolvedValue(undefined);
    const { aiExperienceConfigService } = await import('./AIExperienceConfigService');

    await aiExperienceConfigService.saveSettings({ voice_input: { microphone_device_id: 'new-mic' } });
    expect(configManagerMock.setConfig).toHaveBeenCalledWith(
      'app.ai_experience.voice_input.microphone_device_id', 'new-mic'
    );
    await aiExperienceConfigService.reload();
    expect(aiExperienceConfigService.getSettings().quick_actions).toEqual([]);
  });

  it('keeps commit co-author settings unavailable when an older host omits the field', async () => {
    configApiMock.getConfig.mockResolvedValueOnce({ quick_actions: [] });
    const { aiExperienceConfigService } = await import('./AIExperienceConfigService');

    const settings = await aiExperienceConfigService.getSettingsAsync({ forceRefresh: true, requireLoaded: true });

    expect(settings.enable_git_commit_coauthor).toBeUndefined();
    expect(settings.quick_actions).toEqual([]);
  });

  it('keeps prompt suggestion settings unavailable when an older host omits the field', async () => {
    configApiMock.getConfig.mockResolvedValueOnce({ enable_session_title_generation: false });
    const { aiExperienceConfigService } = await import('./AIExperienceConfigService');

    const settings = await aiExperienceConfigService.getSettingsAsync({ forceRefresh: true, requireLoaded: true });

    expect(settings.enable_prompt_suggestion).toBeUndefined();
    expect(settings.enable_session_title_generation).toBe(false);
  });

  it('persists a prompt suggestion opt-out as a single field write', async () => {
    const persisted = { enable_prompt_suggestion: true, quick_actions: [] as unknown[] };
    configManagerMock.getConfig.mockResolvedValue(persisted);
    configManagerMock.setConfig.mockImplementation(async (path: string, value: unknown) => {
      expect(path).toBe('app.ai_experience.enable_prompt_suggestion');
      persisted.enable_prompt_suggestion = value as boolean;
    });
    const { aiExperienceConfigService } = await import('./AIExperienceConfigService');

    await aiExperienceConfigService.saveSettings({ enable_prompt_suggestion: false });
    await aiExperienceConfigService.reload();

    expect(configManagerMock.setConfig).toHaveBeenCalledTimes(1);
    expect(aiExperienceConfigService.getSettings().enable_prompt_suggestion).toBe(false);
  });

  it('persists a co-author opt-out without overwriting quick actions or voice settings', async () => {
    const persisted = {
      enable_git_commit_coauthor: true,
      voice_input: { provider: 'cloud', model_id: 'saved-model' },
      quick_actions: [{ id: 'custom', label: 'Review', prompt: 'Review changes', enabled: false }],
    };
    configManagerMock.getConfig.mockResolvedValue(persisted);
    configManagerMock.setConfig.mockImplementation(async (path: string, value: unknown) => {
      expect(path).toBe('app.ai_experience.enable_git_commit_coauthor');
      persisted.enable_git_commit_coauthor = value as boolean;
    });
    const { aiExperienceConfigService } = await import('./AIExperienceConfigService');

    await aiExperienceConfigService.saveSettings({ enable_git_commit_coauthor: false });
    await aiExperienceConfigService.reload();

    expect(configManagerMock.setConfig).toHaveBeenCalledTimes(1);
    expect(aiExperienceConfigService.getSettings()).toMatchObject({
      enable_git_commit_coauthor: false,
      voice_input: persisted.voice_input,
      quick_actions: persisted.quick_actions,
    });
  });

  it('reports host read failures instead of supplying defaults to a settings editor', async () => {
    const error = new Error('Execution host unavailable');
    configApiMock.getConfig.mockRejectedValueOnce(error);
    const { aiExperienceConfigService } = await import('./AIExperienceConfigService');

    await expect(aiExperienceConfigService.getSettingsAsync({ forceRefresh: true, requireLoaded: true }))
      .rejects.toBe(error);
  });
});
