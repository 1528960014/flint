// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CollabMountAgentPanel, type MountFormStateV2 } from './CollabMountAgentPanel';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, options?: Record<string, unknown>) => {
  if (options && 'count' in options) return `${key}:${options.count}`;
  return key;
};

const tierOptions = [
  { value: 'observe', label: 'L0' },
  { value: 'read_only', label: 'L1' },
  { value: 'sandbox_write', label: 'L2' },
  { value: 'privileged_with_approval', label: 'P' },
];

const baseForm: MountFormStateV2 = {
  source: 'picker',
  assistantId: 'assistant-default',
  displayName: 'ArchBot',
  tier: 'sandbox_write',
  offlineTier: 'observe',
  workspaceId: '',
  engineType: 'standard',
  acpClientId: '',
  capabilitiesInput: '',
  selfOwnedTrusted: false,
  allowProjectMemoryRead: false,
};

async function mountPanel(
  props: Partial<Parameters<typeof CollabMountAgentPanel>[0]> = {},
): Promise<{ container: HTMLDivElement; root: Root; onPatch: ReturnType<typeof vi.fn>; onSubmit: ReturnType<typeof vi.fn> }> {
  const onPatch = vi.fn();
  const onSubmit = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <CollabMountAgentPanel
        form={baseForm}
        onPatch={onPatch}
        localAssistants={[]}
        localWorkspaces={[{ workspaceId: 'ws-1', displayName: 'Flint repo' }]}
        acpClients={[{ clientId: 'acp-1', displayName: 'Claude ACP', status: 'running' }]}
        tierOptions={tierOptions}
        manualSentinel="__manual__"
        submitting={false}
        canSubmit
        t={t}
        onAssistantPickerChange={vi.fn()}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        {...props}
      />,
    );
  });
  return { container, root, onPatch, onSubmit };
}

function submitForm(container: HTMLDivElement) {
  const form = container.querySelector('form');
  form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}

describe('CollabMountAgentPanel', () => {
  let mounted: ReturnType<typeof mountPanel> | null = null;

  afterEach(() => {
    if (mounted) act(() => mounted.root.unmount());
    mounted?.container.remove();
  });

  it('shows the sandbox note when the tier is sandbox_write', async () => {
    mounted = await mountPanel();
    expect(
      mounted.container.querySelector('[data-testid="collab-mount-sandbox-note"]')?.textContent,
    ).toContain('collabRoom.mount.sandboxNote');
  });

  it('explicitly warns about soft workspace_path isolation for ACP L2 mounts', async () => {
    mounted = await mountPanel({ form: { ...baseForm, engineType: 'acp', tier: 'sandbox_write' } });
    expect(
      mounted.container.querySelector('[data-testid="collab-mount-sandbox-note"]')?.textContent,
    ).toBe('collabRoom.mount.sandboxNoteAcp');
  });

  it('flags the missing workspace for sandbox_write mounts', async () => {
    mounted = await mountPanel();
    expect(
      mounted.container.querySelector('[data-testid="collab-mount-sandbox-hint"]')?.textContent,
    ).toContain('collabRoom.mount.sandboxNeedsWorkspace');
  });

  it('switches engineType to acp and exposes the ACP client picker', async () => {
    mounted = await mountPanel({ form: { ...baseForm, engineType: 'acp' } });
    const el = mounted.container;
    expect(el.querySelector('[data-testid="collab-mount-acp-field"]')).not.toBeNull();
    // ACP client list present: no manual-entry hint.
    expect(el.querySelector('[data-testid="collab-mount-acp-field"]')?.textContent).not.toContain(
      'collabRoom.mount.acpNoClientsHint',
    );
  });

  it('degrades to manual ACP client id entry when the registry is empty', async () => {
    mounted = await mountPanel({
      form: { ...baseForm, engineType: 'acp' },
      acpClients: [],
    });
    expect(mounted.container.textContent).toContain('collabRoom.mount.acpNoClientsHint');
  });

  it('submits with the current form state', async () => {
    mounted = await mountPanel();
    submitForm(mounted.container);
    expect(mounted.onSubmit).toHaveBeenCalledTimes(1);
  });

  it('routes checkbox changes to onPatch', async () => {
    mounted = await mountPanel();
    const toggles = mounted.container.querySelectorAll<HTMLInputElement>('[data-testid="collab-mount-trusted-toggle"] input');
    expect(toggles.length).toBe(1);
    toggles[0].click();
    expect(mounted.onPatch).toHaveBeenCalledWith({ selfOwnedTrusted: true });
  });
});
