import { beforeEach, describe, expect, it, vi } from 'vitest';
import { syncSessionModelSelection } from './modelSync';
import { activateSurface, getActiveSurfaceScope, resetDeviceSurfaceForTest } from '@/infrastructure/peer-device/deviceSurface';
import type { FlowChatContext } from '../services/flow-chat-manager/types';

const mocks = vi.hoisted(() => ({ target: vi.fn(), select: vi.fn(), supported: vi.fn(), update: vi.fn(), configs: vi.fn() }));
vi.mock('@/infrastructure/api/service-api/ModelPoolAPI', () => ({
  modelPoolAPI: { target: mocks.target, select: mocks.select }, supportsModelPools: mocks.supported,
}));
vi.mock('@/infrastructure/api/service-api/AgentAPI', () => ({ agentAPI: { updateSessionModel: mocks.update } }));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({ configManager: { getConfigs: mocks.configs } }));

function fixture(config: Record<string, unknown> = {}, internal = false) {
  const session = { sessionId: 's', agentBackedTransient: internal, config: { modelName: 'primary', ...config }, workspaceId: 'w', workspacePath: '/project' };
  const store = { getState: () => ({ sessions: new Map([['s', session]]) }), updateSessionModelPool: vi.fn(),
    updateSessionModelName: vi.fn(), updateSessionReasoningPreset: vi.fn(), updateSessionMaxContextTokens: vi.fn() };
  const context = { flowChatStore: store } as unknown as FlowChatContext;
  return { context, store, session };
}
const binding = { poolId: 'p', modelId: 'a', configurationFingerprint: 'v1', generation: 4 };
const fixed = (model_ref: string, extra: object = {}) => ({ sessionId: 's', selection: { kind: 'model', model_ref }, ...extra });
const pool = (extra: object = {}) => ({ sessionId: 's', selection: { kind: 'pool', pool_id: 'p' }, ...extra });

beforeEach(() => {
  vi.resetAllMocks(); resetDeviceSurfaceForTest(); mocks.supported.mockReturnValue(true);
  mocks.configs.mockResolvedValue({ 'ai.models': [{ id: 'a', enabled: true }, { id: 'b', enabled: true }], 'ai.default_models': { primary: 'a' } });
});

describe('model target at send time', () => {
  it.each([undefined, null, 'low'])('does not replay a local high over host reasoning %s', async reasoningPreset => {
    const { context, store } = fixture({ reasoningPreset: 'high', reasoningModelId: 'a' });
    mocks.target.mockResolvedValue(fixed('primary', { reasoningPreset, reasoningModelId: reasoningPreset ? 'b' : undefined }));
    await syncSessionModelSelection(context, 's', 'Standard');
    expect(mocks.update).not.toHaveBeenCalled();
    expect(store.updateSessionReasoningPreset).toHaveBeenCalledWith('s', reasoningPreset || undefined, reasoningPreset ? 'b' : undefined);
  });

  it('reads the host on every ordinary send, including after another controller changed model and deployment', async () => {
    const { context, store } = fixture();
    mocks.target.mockResolvedValueOnce(fixed('primary', { reasoningPreset: 'max', reasoningModelId: 'a' }));
    await syncSessionModelSelection(context, 's', 'Standard');
    mocks.target.mockResolvedValueOnce(fixed('b', { reasoningPreset: null }));
    await syncSessionModelSelection(context, 's', 'Standard');
    expect(mocks.target).toHaveBeenCalledTimes(2);
    expect(store.updateSessionModelName).toHaveBeenCalledWith('s', 'b');
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('rehydrates a pool target without writing a fixed model', async () => {
    const { context, store } = fixture();
    mocks.target.mockResolvedValue(pool({ binding }));
    await syncSessionModelSelection(context, 's', 'Standard');
    expect(store.updateSessionModelPool).toHaveBeenCalledWith('s', 'p', binding);
    expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.configs).not.toHaveBeenCalled();
  });

  it('commits only an explicit pending pool after materialization', async () => {
    const { context, store } = fixture({ modelPoolId: 'p', modelPoolSelectionPending: true });
    mocks.select.mockResolvedValue(pool({ binding }));
    await syncSessionModelSelection(context, 's', 'Standard');
    expect(mocks.select).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's', workspaceId: 'w' }), { kind: 'pool', pool_id: 'p' });
    expect(store.updateSessionModelPool).toHaveBeenCalledWith('s', 'p', binding);
    expect(mocks.target).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each([fixed('a'), pool({ sessionId: 'other' }), pool({ binding: { ...binding, poolId: 'other' } }),
    pool({ binding: { ...binding, configurationFingerprint: '' } }), pool({ binding: { ...binding, modelId: '' } }),
    pool({ binding: { ...binding, generation: -1 } }), pool({ reasoningPreset: 'high' })])('rejects a mismatched pending receipt %j', async target => {
    const { context, store } = fixture({ modelPoolId: 'p', modelPoolSelectionPending: true });
    mocks.select.mockResolvedValue(target);
    await expect(syncSessionModelSelection(context, 's', 'Standard')).rejects.toThrow('did not confirm');
    expect(store.updateSessionModelPool).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each([undefined, { ...binding, generation: 3 }, { ...binding, modelId: 'b' }, { ...binding, configurationFingerprint: 'v2' }])(
    'rejects a binding that disappeared, regressed or changed without a new generation %j', async next => {
      const { context, store } = fixture({ modelPoolId: 'p', modelPoolBinding: binding });
      mocks.target.mockResolvedValue(pool({ binding: next }));
      await expect(syncSessionModelSelection(context, 's', 'Standard')).rejects.toThrow('did not confirm');
      expect(store.updateSessionModelPool).not.toHaveBeenCalled();
    });

  it('does not replace pool intent after transport failure or on a legacy host', async () => {
    const { context, store } = fixture({ modelPoolId: 'p' });
    mocks.target.mockRejectedValue(new Error('storage unavailable'));
    await expect(syncSessionModelSelection(context, 's', 'Standard')).rejects.toThrow('storage unavailable');
    mocks.supported.mockReturnValue(false);
    await expect(syncSessionModelSelection(context, 's', 'Standard')).rejects.toThrow('model_pool_selection_v1');
    expect(store.updateSessionModelPool).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });

  it('preserves an established internal session and observes its pool exit without a second setter', async () => {
    const { context, store } = fixture({ modelPoolId: 'p' }, true);
    mocks.target.mockResolvedValue(fixed('b', { reasoningPreset: null }));
    await syncSessionModelSelection(context, 's', 'Standard');
    expect(mocks.target).toHaveBeenCalledWith(expect.objectContaining({ includeInternal: true }));
    expect(store.updateSessionModelPool).toHaveBeenCalledWith('s', undefined);
    expect(store.updateSessionModelName).toHaveBeenCalledWith('s', 'b');
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('drops a late target after a device change', async () => {
    const { context, store } = fixture();
    const scope = getActiveSurfaceScope();
    mocks.target.mockImplementation(async () => { activateSurface('peer'); return pool(); });
    await expect(syncSessionModelSelection(context, 's', 'Standard', scope)).rejects.toThrow('Device surface changed');
    expect(store.updateSessionModelPool).not.toHaveBeenCalled();
  });

  it('drops a late config read if the workspace or selection changed in the meantime', async () => {
    const { context, session, store } = fixture();
    mocks.target.mockResolvedValue(fixed('b'));
    mocks.configs.mockImplementation(async () => { session.workspacePath = '/elsewhere'; return {}; });
    await expect(syncSessionModelSelection(context, 's', 'Standard')).rejects.toThrow('target changed');
    expect(store.updateSessionModelName).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });
});
