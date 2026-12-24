import { beforeEach, describe, expect, it, vi } from 'vitest';
import { activateProductAction } from './productActionActivator';
import { PRODUCT_ACTION_CATALOG } from './productActionCatalog';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(), open: vi.fn(), notice: vi.fn(), openScene: vi.fn(), openDestination: vi.fn(),
  scope: { surfaceId: 'local', workspaceId: 'workspace-a' },
  isCurrent: vi.fn(() => true),
}));
vi.mock('@/app/stores/sceneStore', () => ({
  useSceneStore: { getState: () => ({ activeTabId: 'settings', openScene: mocks.openScene }) },
}));
vi.mock('@/infrastructure/confirm-dialog', () => ({ confirmDialog: mocks.confirm }));
vi.mock('@/infrastructure/peer-device/deviceSurface', () => ({
  getActiveSurfaceScope: () => ({ isCurrent: mocks.isCurrent }),
}));
vi.mock('@/shared/services/workbenchContentService', () => ({
  openContentInBestTarget: mocks.open, captureContentScope: () => mocks.scope,
}));
vi.mock('@/shared/notification-system', () => ({ notificationService: { info: mocks.notice } }));
vi.mock('@/app/scenes/registry', () => ({ isGlobalOverlaySceneId: () => true }));
vi.mock('@/app/scenes/settings/settingsStore', () => ({ useSettingsStore: { getState: () => ({ openDestination: mocks.openDestination }) } }));
vi.mock('@/app/scenes/session/sessionPaneLayoutStore', () => ({ sessionPaneLayoutStore: {} }));
vi.mock('@/flow_chat/store/FlowChatStore', () => ({ flowChatStore: {} }));
vi.mock('@/flow_chat/services/FlowChatManager', () => ({ flowChatManager: {} }));
vi.mock('@/infrastructure/services/business/workspaceManager', () => ({ workspaceManager: {} }));

describe('global product actions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('routes a URL from Settings to the scoped browser panel, not the retired scene', async () => {
    mocks.confirm.mockImplementationOnce(({ preview }) => {
      preview.props.onValueChange(' https://example.org/docs ');
      return true;
    });
    await activateProductAction('surface.browser.open');
    expect(mocks.open).toHaveBeenCalledWith(expect.objectContaining({
      type: 'browser', data: { url: 'https://example.org/docs' },
    }), expect.objectContaining({ scope: mocks.scope }));
    expect(mocks.openScene).not.toHaveBeenCalled();
  });

  it.each(['', 'not a URL', 'file:///private', 'javascript:void(0)'])('explains an unusable target: %s', async address => {
    mocks.confirm.mockImplementationOnce(({ preview }) => {
      preview.props.onValueChange(address);
      return true;
    });
    await activateProductAction('surface.browser.open');
    expect(mocks.notice).toHaveBeenCalledWith(expect.stringContaining('HTTPS'), expect.anything());
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it('does not revive the target after a cancelled or stale request', async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    await activateProductAction('surface.browser.open');
    mocks.confirm.mockResolvedValueOnce(true);
    mocks.isCurrent.mockReturnValueOnce(false);
    await activateProductAction('surface.browser.open');
    expect(mocks.open).not.toHaveBeenCalled();
    expect(mocks.notice).not.toHaveBeenCalled();
  });

  it('keeps the old action ID out of search but resolves legacy callers to the real import row', async () => {
    await activateProductAction('surface.ecosystemCompatibility.open');
    expect(mocks.openDestination).toHaveBeenCalledWith({ pageId: 'data.storage', sectionId: 'external-import' });
    expect(mocks.openScene).toHaveBeenCalledWith('settings');
    expect(PRODUCT_ACTION_CATALOG.map(item => item.id)).not.toContain('surface.ecosystemCompatibility.open');
  });
});
