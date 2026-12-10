import { describe, expect, it, vi } from 'vitest';
import { PeerError } from '@/daemon-sdk/domains/remote-workspaces/peerWire';
import type { DaemonRpcClient } from '@/daemon-sdk/rpcClient';
import { createPeerMarkReadAction, matchesPeerReadReceipt } from './peerReadReceipt';
import { createPeerSurface } from './peerScope';
import type { PeerCatalogWorkspace } from './peerTypes';
import { bindWorkspaceScope } from './workspaceScope';

const ok = (value?: unknown) => JSON.stringify({ resp: 'host_invoke_result', ok: true, value });
const load = 'load_persisted_session_metadata', save = 'save_session_metadata';
const request = { workspace_id: 'w1', session_id: 's1' };
const unreadTurn = { turnId: 'turn-3', turnIndex: 3, status: 'completed', endTime: 180, executionGeneration: 2 };
const quietTurn = { ...unreadTurn, turnId: 'turn-4', turnIndex: 4, endTime: 199 };
const row = {
  workspaceId: 'w1', sessionId: 's1', workspacePath: '/work', workspaceHostname: 'build.test',
  sessionName: 'Build', agentType: 'Standard', modelName: 'model', status: 'active',
  createdAt: 10, lastActiveAt: 200, lastFinishedAt: 199, turnCount: 5, messageCount: 10, toolCallCount: 1,
  lastTurn: quietTurn, customMetadata: { titleSource: 'manual', unreadCompletionTarget: unreadTurn }, tags: ['keep'],
  unreadCompletion: 'completed', needsUserAttention: 'tool_confirm',
};
const clear = { ...row, unreadCompletion: undefined, needsUserAttention: undefined };

function setup() {
  const surface = createPeerSurface();
  const control = { kind: 'peer', deviceId: 'host-A' } as const;
  const activation = surface.activate(control);
  const workspace: PeerCatalogWorkspace = { workspaceId: 'w1', rootPath: '/work', name: 'Project',
    surface: { control, execution: { kind: 'ssh', connectionId: 'ssh-1', sshHost: 'build.test' } } };
  const evidence = { deviceId: 'host-A', controllerDeviceId: 'controller', scope: activation,
    workspaceIds: true, fieldMaskedSave: true };
  const click = new AbortController();
  const target = { deviceId: 'host-A', session: { sessionId: 's1', title: 's1', updatedAt: null },
    workspace, scope: bindWorkspaceScope(activation, workspace), signal: click.signal };
  const rpc = { invoke: vi.fn<DaemonRpcClient['invoke']>() };
  const action = createPeerMarkReadAction(evidence, { invoke: rpc.invoke as DaemonRpcClient['invoke'] })!;
  return { activation, action, click, evidence, rpc, surface, target };
}

describe('negotiated peer mark-read', () => {
  it('addresses all three HostInvokes to one peer; sends the original metadata and turn witness under the exact mask', async () => {
    const { action, target, rpc: { invoke } } = setup();
    invoke.mockResolvedValueOnce(ok(row)).mockResolvedValueOnce(ok(null)).mockResolvedValueOnce(ok(clear));
    const receipt = await action(target);
    expect(matchesPeerReadReceipt(receipt, target)).toBe(true);
    expect(invoke.mock.calls.map(([rpc, args, options]) => [rpc, args?.targetDeviceId, options?.idempotent])).toEqual([
      ['account_device_rpc', 'host-A', true], ['account_device_rpc', 'host-A', false], ['account_device_rpc', 'host-A', true],
    ]);
    const sent = invoke.mock.calls.map(([, args]) => JSON.parse(String(args?.commandJson)));
    const read = { cmd: 'host_invoke', command: load, args: { request } };
    expect(sent).toEqual([read, { cmd: 'host_invoke', command: save, args: { request: {
      workspace_id: 'w1', fields: ['unreadCompletion', 'needsUserAttention'],
      metadata: { ...JSON.parse(JSON.stringify(clear)), lastTurn: unreadTurn },
    } } }, read]);
  });

  it('uses the host lastTurn for legacy rows without a custom target; an omitted unit ACK still requires readback', async () => {
    const { action, target, rpc: { invoke } } = setup();
    const oldRow = { ...row, customMetadata: undefined, lastTurn: { turnId: 'old', turnIndex: 1, status: 'error' },
      unreadCompletion: 'error' };
    invoke.mockResolvedValueOnce(ok(oldRow)).mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok(clear));
    await expect(action(target)).resolves.toMatchObject({ kind: 'peer-readback' });
    const { metadata } = JSON.parse(String(invoke.mock.calls[1]?.[1]?.commandJson)).args.request;
    expect(metadata.lastTurn).toEqual(oldRow.lastTurn);
    expect(metadata.customMetadata).toEqual({ unreadCompletionTarget: oldRow.lastTurn });
  });

  it('does not create a write if already clear; still checks a second scoped load', async () => {
    const { action, target, rpc: { invoke } } = setup();
    invoke.mockResolvedValueOnce(ok(clear)).mockResolvedValueOnce(ok({ ...clear, needsUserAttention: 'ask_user' }));
    await expect(action(target)).rejects.toMatchObject({ kind: 'unconfirmed' });
    expect(invoke.mock.calls.map(([, args]) => JSON.parse(String(args?.commandJson)).command)).toEqual([load, load]);
  });

  it.each([
    ['not found', null], ['partial projection', { sessionId: 's1', workspaceId: 'w1' }],
    ['unbound workspace', { ...row, workspaceId: undefined }], ['wrong session', { ...row, sessionId: 'other' }],
    ['wrong workspace', { ...row, workspaceId: 'w2' }], ['wrong SSH connection', { ...row, remoteConnectionId: 'ssh-2' }],
    ['wrong path', { ...row, workspacePath: '/other' }], ['contradictory alias', { ...row, session_id: 'other' }],
    ['missing turn', { ...row, lastTurn: undefined, customMetadata: {} }],
    ['invalid target', { ...row, customMetadata: { unreadCompletionTarget: {} } }],
  ])('does not write after an unsafe initial load: %s', async (_label, raw) => {
    const { action, target, rpc: { invoke } } = setup();
    invoke.mockResolvedValueOnce(ok(raw));
    await expect(action(target)).rejects.toBeInstanceOf(PeerError);
    expect(invoke).toHaveBeenCalledOnce();
  });

  it.each([
    ['empty', null], ['missing', undefined], ['empty object', {}], ['other workspace', { ...clear, workspaceId: 'w2' }],
    ['other session', { ...clear, sessionId: 's2' }], ['attention', { ...clear, needsUserAttention: 'ask_user' }],
    ['newer unread turn', { ...clear, unreadCompletion: 'interrupted', lastTurn: { ...quietTurn, executionGeneration: 3 } }],
    ['unknown flag encoding', { ...clear, unread_completion: 'completed' }],
  ])('cannot confirm a unit save from a bad readback: %s', async (_label, raw) => {
    const { action, target, rpc: { invoke } } = setup();
    invoke.mockResolvedValueOnce(ok(row)).mockResolvedValueOnce(ok(null)).mockResolvedValueOnce(ok(raw));
    await expect(action(target)).rejects.toBeInstanceOf(PeerError);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke.mock.calls.every(([name, args]) => name === 'account_device_rpc' && args?.targetDeviceId === 'host-A')).toBe(true);
  });

  it('does not probe or create an action for an unknown contract, unscoped host, wrong device or controller', () => {
    const { evidence, rpc } = setup();
    for (const unsupported of [null, { ...evidence, fieldMaskedSave: false }, { ...evidence, workspaceIds: false },
      { ...evidence, deviceId: 'host-B' }, { ...evidence, controllerDeviceId: 'host-A' }]) {
      expect(createPeerMarkReadAction(unsupported, { invoke: rpc.invoke as DaemonRpcClient['invoke'] })).toBeUndefined();
    }
    expect(rpc.invoke).not.toHaveBeenCalled();
  });

  it('rejects other device, local control, execution location or lifetime before any RPC', async () => {
    const { action, surface, target, rpc } = setup();
    for (const wrong of [{ ...target, deviceId: 'host-B' },
      { ...target, workspace: { ...target.workspace, surface: { ...target.workspace.surface, control: { kind: 'local' } as const } } },
      { ...target, scope: { ...target.scope, control: { kind: 'peer', deviceId: 'host-B' } as const } },
      { ...target, scope: { ...target.scope, execution: { kind: 'local' } as const } },
      { ...target, scope: { ...target.scope, epoch: target.scope.epoch + 1 } },
      { ...target, scope: { ...target.scope, signal: new AbortController().signal } }]) {
      await expect(action(wrong)).rejects.toBeInstanceOf(PeerError);
    }
    surface.activate({ kind: 'peer', deviceId: 'host-B' });
    const nextA = surface.activate({ kind: 'peer', deviceId: 'host-A' });
    expect(action.supports(nextA)).toBe(false);
    await expect(action({ ...target, scope: bindWorkspaceScope(nextA, target.workspace) })).rejects.toMatchObject({ kind: 'aborted' });
    expect(rpc.invoke).not.toHaveBeenCalled();
  });

  it.each(['click abort', 'activation change', 'assertCurrent only'] as const)('fences a late initial load on %s', async reason => {
    const { action, surface, target, rpc: { invoke }, click } = setup();
    let invalidate = false;
    const scope = { ...target.scope, assertCurrent: () => { if (invalidate) throw new PeerError('aborted'); } };
    let finish!: (reply: string) => void;
    invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = action({ ...target, scope });
    if (reason === 'click abort') click.abort();
    else if (reason === 'activation change') surface.activate({ kind: 'local' });
    else invalidate = true;
    if (!invalidate) expect(invoke.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    finish(ok(row));
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('does not replay a write after an unknown outcome or call any local session API', async () => {
    const { action, target, rpc: { invoke } } = setup();
    invoke.mockResolvedValueOnce(ok(row)).mockRejectedValueOnce({ kind: 'TIMEOUT' });
    await expect(action(target)).rejects.toMatchObject({ kind: 'offline' });
    expect(invoke.mock.calls.map(([name, args, opts]) =>
      [name, args?.targetDeviceId, JSON.parse(String(args?.commandJson)).command, opts?.idempotent])).toEqual([
      ['account_device_rpc', 'host-A', load, true], ['account_device_rpc', 'host-A', save, false],
    ]);
  });
});
