// @vitest-environment jsdom
import React, { act, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSettingsDraft, resetSettingsDraftRegistryForTests } from '@/infrastructure/config/settingsDraftRegistry';
import { useSceneStore } from '@/app/stores/sceneStore';
import { useSettingsStore } from '../../settingsStore';
import { WorkspaceSettingsDialog } from './WorkspaceSettingsDialog';
import WorkspaceSettingsEntry from './WorkspaceSettingsEntry';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  workspace: null as null | { id: string; name: string; rootPath?: string },
  getOptionalConfig: vi.fn(),
  setConfig: vi.fn(),
  confirmDanger: vi.fn(),
}));

vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useCurrentWorkspace: () => ({ workspace: mocks.workspace }),
}));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: {
    getOptionalConfig: mocks.getOptionalConfig,
    setConfig: mocks.setConfig,
  },
}));
vi.mock('@/infrastructure/confirm-dialog', () => ({ confirmDanger: mocks.confirmDanger }));
vi.mock('../../pages/development/WorkspaceGeneralSection', () => ({ default: () => <div data-testid="ws-general" /> }));
vi.mock('../../pages/development/WorkspaceSearchSection', () => ({ default: () => <div data-testid="ws-search" /> }));
vi.mock('../../pages/development/GitCommitSettingsSection', () => ({ default: () => <div data-testid="ws-git" /> }));
vi.mock('../../pages/development/WorktreeSettingsSection', () => ({ default: () => <div data-testid="ws-worktree" /> }));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en-US' } }) };
});
vi.mock('@openbitfun/ui', () => {
  const wrap = ({ children }: PropsWithChildren) => <>{children}</>;
  return {
    Dialog: ({ open, onOpenChange, children }: PropsWithChildren<{ open: boolean; onOpenChange?: (v: boolean) => void }>) => (
      open ? <div role="dialog"><button type="button" data-testid="dialog-dismiss" onClick={() => onOpenChange?.(false)} />{children}</div> : null
    ),
    ConfirmDialog: ({ open, testId, onConfirm, onSecondary, onOpenChange }: {
      open: boolean; testId?: string; onConfirm?: () => void; onSecondary?: () => void; onOpenChange?: (v: boolean) => void;
    }) => open ? (
      <div data-testid={testId}>
        <button type="button" data-testid="confirm-keep" onClick={() => onOpenChange?.(false)}>keep</button>
        <button type="button" data-testid="confirm-discard" onClick={() => onSecondary?.()}>discard</button>
        <button type="button" data-testid="confirm-save" onClick={() => onConfirm?.()}>save</button>
      </div>
    ) : null,
    StatusPill: ({ children }: PropsWithChildren) => <span data-pill>{children}</span>,
    DialogHeader: wrap,
    DialogBody: wrap,
    DialogTitle: wrap,
    DialogFooter: wrap,
    DialogClose: () => null,
    Button: ({ children, onClick, role, 'aria-selected': sel }: React.ComponentProps<'button'>) => (
      <button type="button" role={role} aria-selected={sel} onClick={onClick}>{children}</button>
    ),
    Switch: ({ checked, onChange, 'aria-label': label }: React.ComponentProps<'input'>) => (
      <input type="checkbox" role="switch" aria-label={label} checked={Boolean(checked)} onChange={onChange} />
    ),
    Tooltip: wrap,
  };
});

async function flush() {
  for (let i = 0; i < 3; i += 1) await act(async () => { await Promise.resolve(); });
}

describe('WorkspaceSettingsDialog & Entry', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.workspace = null;
    mocks.getOptionalConfig.mockResolvedValue({ enabled: true, project_hooks_enabled: false });
    mocks.setConfig.mockResolvedValue(undefined);
    mocks.confirmDanger.mockResolvedValue(false);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    resetSettingsDraftRegistryForTests();
  });

  it('shows clear empty state when no workspace is active', async () => {
    await act(async () => { root.render(<WorkspaceSettingsEntry />); });
    await flush();
    expect(host.textContent).toContain('No active workspace');
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it('shows read-only global hooks status and navigates cleanly to global Permissions & MCP', async () => {
    mocks.workspace = { id: 'w1', name: 'Flint', rootPath: '/repo/flint' };
    const openScene = vi.spyOn(useSceneStore.getState(), 'openScene').mockImplementation(() => undefined);
    const onClose = vi.fn();
    await act(async () => { root.render(<WorkspaceSettingsDialog open onClose={onClose} />); });
    await flush();
    expect(host.querySelector('.sv-token-scope')).toBeTruthy();
    expect(host.querySelector('[data-testid="ws-general"]')).toBeTruthy();
    expect(host.querySelector('.sv-embedded [data-testid="ws-general"]')).toBeTruthy();

    const tab = (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find(el => el.textContent?.includes(label))!;
    await act(async () => { tab('Git').click(); });
    expect(host.querySelector('[data-testid="ws-git"]')).toBeTruthy();
    await act(async () => { tab('MCP').click(); });
    expect(host.textContent).toContain('/repo/flint');
    expect(host.textContent).toContain('.flint/mcp.json');
    expect(host.textContent).toContain('inherits enabled global MCP');
    await act(async () => { tab('Hooks').click(); });
    expect(host.querySelector('input[role="switch"]')).toBeNull();
    expect(host.textContent).toContain('applies to all workspaces');
    expect(host.textContent).toContain('Globally disabled');
    const goPerm = Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find(el => el.textContent?.includes('Open Permissions & Security'))!;
    await act(async () => { goPerm.click(); });
    expect(openScene).toHaveBeenCalledWith('settings');
    expect(useSettingsStore.getState().activePageId).toBe('ai.permissions');
    expect(onClose).toHaveBeenCalledOnce();
    openScene.mockRestore();
  });

  it('guards dirty Worktree draft on tab switch and close via in-dialog ConfirmDialog', async () => {
    mocks.workspace = { id: 'w1', name: 'Flint', rootPath: '/repo/flint' };
    const onClose = vi.fn();
    const discard = vi.fn();
    registerSettingsDraft({
      id: 'worktree-settings',
      pageId: 'development.workspace',
      label: 'Worktrees',
      dirty: true,
      save: async () => false,
      discard,
    });
    await act(async () => { root.render(<WorkspaceSettingsDialog open onClose={onClose} initialTab="git" />); });
    await flush();

    const mcpTab = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find(el => el.textContent?.includes('MCP'))!;
    await act(async () => { mcpTab.click(); });
    expect(host.querySelector('[data-testid="workspace-settings-unsaved-dialog"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="ws-git"]')).toBeTruthy();

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="confirm-keep"]')!.click(); });
    expect(host.querySelector('[data-testid="workspace-settings-unsaved-dialog"]')).toBeNull();
    expect(host.querySelector('[data-testid="ws-git"]')).toBeTruthy();

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="dialog-dismiss"]')!.click(); });
    expect(host.querySelector('[data-testid="workspace-settings-unsaved-dialog"]')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="confirm-discard"]')!.click(); });
    await flush();
    expect(discard).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('mounts workspace settings entry only for project workspaces in WorkspaceItem', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/app/components/NavPanel/sections/workspaces/WorkspaceItem.tsx'),
      'utf8',
    );
    const assistantStart = source.indexOf('if (workspace.workspaceKind === WorkspaceKind.Assistant)');
    const projectStart = source.indexOf('\n  return (', assistantStart);
    const assistantBranch = source.slice(assistantStart, projectStart);
    const projectBranch = source.slice(projectStart);

    expect(assistantBranch).not.toContain('data-testid="nav-workspace-menu-settings"');
    expect(projectBranch).toContain('data-testid="nav-workspace-menu-settings"');
    expect(projectBranch).toContain('<WorkspaceSettingsDialog');
  });

  it('does not reopen a closed dialog or reset tab when workspace object reference refreshes with same id', async () => {
    mocks.workspace = { id: 'w1', name: 'Flint', rootPath: '/repo/flint' };
    await act(async () => { root.render(<WorkspaceSettingsEntry sectionId="git" navigationRequestId={1} />); });
    await flush();
    expect(host.querySelector('[role="dialog"]')).toBeTruthy();

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="dialog-dismiss"]')!.click(); });
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    // Background refresh returns a new object reference for the same workspace id.
    mocks.workspace = { id: 'w1', name: 'Flint (refreshed)', rootPath: '/repo/flint' };
    await act(async () => { root.render(<WorkspaceSettingsEntry sectionId="git" navigationRequestId={1} />); });
    await flush();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it('uses distinct pendingNavigation ownership so SettingsScene does not render a duplicate ConfirmDialog', () => {
    const sceneSource = readFileSync(
      resolve(process.cwd(), 'src/app/scenes/settings/SettingsScene.tsx'),
      'utf8',
    );
    expect(sceneSource).toContain("pendingNavigation !== null && pendingNavigation.owner !== 'workspace-dialog'");
  });
});
