import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDaemonSdk, daemonEventStream, type DaemonRpcClient, type TurnQueueItem } from '@/daemon-sdk';
import { useChatInteractionStore } from '../stores/chatInteractionStore';
import { useChatStreamStore } from '../stores/chatStreamStore';
import { cancelActiveTurn, sendChatMessage, selectSessionModel, selectSessionMode } from './chatActions';
import { appendSnapshots, buildPrompt, updateComposer, type CapturedAttachment, type ComposerDraft } from './composerDraft';
import { catalogModels, readComposerModels } from './composerControls';
import { contextMeter, parseContextUsage, usageFromEvent } from './contextUsage';
import { changePendingPrompt, submitFollowUp, loadTurnQueue } from './turnQueue';
import { StreamBufferPool } from './streamBufferPool';
import { reduceStreamBatch } from './turnReducer';
import { restoreStreamEntities } from './restoreStreamEntities';
import { parseToolEventPayload } from './streamEventParsers';

const sid = 's1';
const image = { id: 'img', name: 'shot.png', size: 3, kind: 'image', dataUrl: 'data:image/png;base64,YWJj' } as const;
const file = { id: 'f', name: 'note.md', size: 4, kind: 'file', text: 'same' } as const;
const scope = { sessionId: sid, workspacePath: '/repo', workspaceId: 'ws' };
const state = () => useChatInteractionStore.getState().draftsBySession[sid] as ComposerDraft;
const initial = () => ({ sessionsById: {}, itemsById: {}, turnsById: {}, roundsById: {} });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
function harness(reply: (cmd: string, args?: Record<string, unknown>) => unknown) {
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => reply(cmd, args));
  return { invoke, sdk: createDaemonSdk({ invoke } as unknown as DaemonRpcClient, daemonEventStream) };
}
const queued = (mode: 'steer' | 'queue'): TurnQueueItem => ({ sessionId: sid, mode, status: 'pending', id: 'q1', createdAt: 'now', content: 'next' });

beforeEach(() => {
  useChatInteractionStore.getState().resetAll();
  useChatStreamStore.getState().resetAll();
});

describe('session-owned composer and real wire DTOs', () => {
  it('builds paste-only prompts from captured bytes, not File.name or a controller path', () => {
    expect(buildPrompt({ content: '  ' })).toBeNull();
    const prompt = buildPrompt({ content: '', snapshots: [image, file] })!;
    expect(prompt.displayContent).toBe('@shot.png @note.md');
    expect(prompt.imageContexts).toEqual([{ dataUrl: image.dataUrl }]);
    expect(prompt.userInput).toContain(JSON.stringify([{ name: file.name, text: 'same' }]));
    const many = Array.from({ length: 13 }, (_, i): CapturedAttachment => ({ ...file, id: String(i) }));
    expect(() => appendSnapshots(sid, many)).toThrow(/12/);
    expect(state()).toBeUndefined();
  });
  it('prepares the selected native tier/effort in scope before admission; does not reset effort with a second modelId', async () => {
    updateComposer(sid, () => ({ snapshots: [file, image], text: 'inspect', mode: 'code', serviceTier: 'priority' }));
    const { sdk, invoke } = harness(cmd => cmd === 'ensure_coordinator_session' ? { sessionId: sid } : { success: true });
    const result = await sendChatMessage({ ...scope, content: 'inspect', snapshots: [file, image], modelId: 'm',
      mode: 'code', serviceTier: 'priority', reasoningEffort: 'high' }, sdk);
    expect(result?.turnId).toBeTruthy();
    expect(invoke.mock.calls.map(call => call[0])).toEqual(['ensure_coordinator_session', 'start_dialog_turn']);
    expect(invoke.mock.calls[0]?.[1]).toEqual({ request: { ...scope, presetId: 'code', modelId: 'm', reasoningEffort: 'high', serviceTier: 'priority' } });
    const request = invoke.mock.calls[1]?.[1]?.request as Record<string, unknown>;
    expect(request).toMatchObject({ ...scope, turnId: result?.turnId, originalUserInput: 'inspect', agentType: 'code', imageContexts: [{ dataUrl: image.dataUrl }] });
    expect(request).not.toHaveProperty('modelId');
    expect(state()).toMatchObject({ text: '', mode: 'code', serviceTier: 'priority', lastSubmission: { content: 'inspect', snapshots: [file, image] } });
    expect(state().snapshots).toBeUndefined();
  });
  it('does not stage a binary on preview; binds consent, destination and byte count before admitting a reference', async () => {
    const asset = { id: 'asset', kind: 'asset' as const, name: '../../archive.bin', size: 3, base64: 'AAEC' };
    const req = { ...scope, snapshots: [asset], content: 'inspect' };
    const { sdk, invoke } = harness(cmd => cmd === 'workspace_file_upload' ?
      { status: 'completed', bytesWritten: 3, path: '/repo/chat-attachments/test/archive.bin' } : { success: true });
    await expect(sendChatMessage(req, sdk)).rejects.toThrow(/确认/);
    expect(invoke).not.toHaveBeenCalled();
    await sendChatMessage({ ...req, allowWorkspaceCopies: true }, sdk);
    expect(invoke.mock.calls.map(c => c[0])).toEqual(['workspace_file_upload', 'start_dialog_turn']);
    expect(invoke.mock.calls[0]?.[1]?.request).toMatchObject({ workspaceId: 'ws', workspacePath: '/repo',
      relativePath: expect.stringMatching(/^chat-attachments\/[a-f0-9-]+\/1-archive\.bin$/), contentBase64: 'AAEC' });
    const prompt = invoke.mock.calls[1]?.[1]?.request;
    expect(prompt).toMatchObject({ userInput: expect.stringContaining('/repo/chat-attachments/test/archive.bin') });
    expect(JSON.stringify(prompt)).not.toContain('AAEC');
    const partial = harness(() => ({ status: 'completed', bytesWritten: 1, path: '/short' }));
    await expect(submitFollowUp({ ...req, allowWorkspaceCopies: true }, 'queue', partial.sdk)).rejects.toThrow(/未提交/);
    expect(partial.invoke).toHaveBeenCalledTimes(1);
  });
  it('keeps text and snapshots on rejected preparation and never admits an unintended tier', async () => {
    updateComposer(sid, () => ({ text: 'keep', snapshots: [image] }));
    const { sdk, invoke } = harness(() => ({ sessionId: 'wrong' }));
    expect(await sendChatMessage({ ...scope, content: 'keep', serviceTier: 'flex', snapshots: [image] }, sdk)).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ text: 'keep', snapshots: [image] });
  });
  it('uses only the ACP owner and serializes its snake_case image context', async () => {
    const { sdk, invoke } = harness(() => null);
    await sendChatMessage({ ...scope, content: 'inspect', snapshots: [image], clientId: 'example-client' }, sdk);
    expect(invoke.mock.calls.map(call => call[0])).toEqual(['start_acp_dialog_turn']);
    expect(invoke.mock.calls[0]?.[1]?.request).toMatchObject({ ...scope, clientId: 'example-client',
      imageContexts: [{ id: expect.any(String), mime_type: 'image/png', data_url: image.dataUrl }] });
  });
  it('applies acknowledged per-session model/reasoning/Harness changes, not foreign receipts', async () => {
    const { sdk, invoke } = harness((cmd, args) => cmd === 'update_session_mode' ? { success: true, sessionId: sid, presetId: 'research' } :
      { success: true, sessionId: args?.sessionId, modelId: 'm', reasoningPreset: 'max' });
    await selectSessionModel(sid, 'm', sdk, 'max');
    await selectSessionMode(sid, 'research', sdk);
    expect(invoke.mock.calls[0]?.[1]).toEqual({ sessionId: sid, selection: { modelId: 'm', reasoningPreset: 'max' } });
    expect(state()).toMatchObject({ modelId: 'm', reasoningEffort: 'max', mode: 'research' });
    const wrong = harness(() => ({ sessionId: 'other', success: true, modelId: 'unexpected' }));
    await expect(selectSessionModel(sid, 'other', wrong.sdk)).rejects.toThrow();
    expect(state().modelId).toBe('m');
  });
  it('derives authored efforts from the catalog; legacy hosts degrade without fabricated capability choices', async () => {
    const [model] = catalogModels({ version: 1, default_models: { primary: 'a' },
      models: [{ id: 'a', name: 'A', model_name: 'a', provider: 'openai', enabled: true, capabilities: ['vision'], context_window: 80,
        reasoning: { presets: [{ id: 'max', label: 'Max' }, { id: 'off', disabled: true }] } }] });
    expect(model).toMatchObject({ primary: true, supportsVision: true, contextWindow: 80, efforts: [{ value: 'max', label: 'Max' }] });
    const { sdk, invoke } = harness(cmd => {
      if (cmd === 'get_ai_model_catalog') throw Object.assign(new Error('older host'), { kind: 'METHOD_NOT_FOUND' });
      return [{ id: 'legacy', name: 'Legacy' }];
    });
    expect((await readComposerModels(undefined, sdk))[0]?.id).toBe('legacy');
    expect(invoke.mock.calls.map(call => call[0])).toEqual(['get_ai_model_catalog', 'get_model_configs']);
  });
  it.each(['queue', 'steer'] as const)('forwards scope and attachment snapshots to %s; a late receipt never eats new edits', async mode => {
    const receipt = deferred<TurnQueueItem>();
    const { sdk, invoke } = harness(() => receipt.promise);
    updateComposer(sid, () => ({ text: 'next', snapshots: [image, file] }));
    const pending = submitFollowUp({ ...scope, content: 'next', snapshots: [image, file] }, mode, sdk);
    await Promise.resolve();
    expect(invoke.mock.calls[0]).toMatchObject({ 0: 'flint_turn_enqueue_or_steer', 1: { ...scope, mode, content: expect.stringContaining('same'),
      imageContexts: [{ dataUrl: image.dataUrl }], composerDraft: { text: 'next' } } });
    useChatInteractionStore.getState().setDraftText(sid, 'edited before ack');
    receipt.resolve(queued(mode));
    await pending;
    expect(state().text).toBe('edited before ack');
    expect(state().snapshots).toHaveLength(2);
  });
  it('retains a rejected queue draft, blocks image loss on ACP steering, never clears on cross-session receipt', async () => {
    updateComposer(sid, () => ({ text: 'next' }));
    const input = { ...scope, content: 'next', snapshots: [image] };
    const { sdk, invoke } = harness(() => ({ ...queued('queue'), sessionId: 'other' }));
    await expect(submitFollowUp({ ...input, clientId: 'acp-client' }, 'steer', sdk)).rejects.toThrow(/ACP/);
    expect(invoke).not.toHaveBeenCalled();
    await expect(submitFollowUp(input, 'queue', sdk)).rejects.toThrow(/草稿/);
    expect(state().text).toBe('next');
  });
  it('queue list cannot replace a newer live queue; stopping addresses the active turn', async () => {
    useChatStreamStore.getState().ensureSession(sid);
    const r = deferred<TurnQueueItem[]>();
    const { sdk, invoke } = harness(cmd => cmd === 'flint_turn_queue_list' ? r.promise : { status: 'cancelled', dialogTurnId: 't1' });
    const pending = loadTurnQueue(sid, new AbortController().signal, sdk);
    useChatStreamStore.getState().setSessionQueue(sid, [queued('queue')]);
    r.resolve([]); await pending;
    expect(useChatStreamStore.getState().sessionsById[sid]?.queue).toHaveLength(1);
    await cancelActiveTurn(sid, 't1', sdk);
    expect(invoke.mock.calls.at(-1)?.slice(0, 2)).toEqual(['cancel_dialog_turn', { sessionId: sid, dialogTurnId: 't1' }]);
  });
  it('cancels or promotes only pending items owned by this session and preserves a newer event on late acknowledgement', async () => {
    const q = queued('queue');
    useChatStreamStore.getState().setSessionQueue(sid, [q]);
    const done = deferred<boolean>();
    const { sdk, invoke } = harness(cmd => cmd === 'flint_turn_queue_cancel' ? done.promise : { ...q, mode: 'steer', status: 'dispatched' });
    await expect(changePendingPrompt('other', q.id, 'cancel', undefined, sdk)).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    const cancel = changePendingPrompt(sid, q.id, 'cancel', undefined, sdk);
    const next = { ...q, id: 'next' };
    useChatStreamStore.getState().setSessionQueue(sid, [next]);
    done.resolve(true); await cancel;
    expect(useChatStreamStore.getState().sessionsById[sid]!.queue).toEqual([next]);
    useChatStreamStore.getState().setSessionQueue(sid, [q]);
    await changePendingPrompt(sid, q.id, 'steer', undefined, sdk);
    expect(invoke.mock.calls.at(-1)?.[1]).toEqual({ messageId: q.id, mode: 'steer', interruptActive: false });
    expect(useChatStreamStore.getState().sessionsById[sid]!.queue[0]?.status).toBe('dispatched');
  });
  it('distinguishes ACP used/size and applied compaction estimates from measured prompt and cache tokens', () => {
    const acp = usageFromEvent('agentic://acp-context-usage-updated', { used: 20, size: 100 });
    expect(acp).toMatchObject({ usedTokens: 20, inputUnknown: true });
    expect(contextMeter(acp).percent).toBe(20);
    expect(usageFromEvent('agentic://context-compression-completed', { applied: false, tokensAfter: 20 })).toBeNull();
    expect(usageFromEvent('agentic://context-compression-completed', { applied: true, tokensAfter: 20, contextWindow: 200 })).toMatchObject({ usedTokens: 20, estimated: true, contextLimit: 200 });
  });
  it('restores historical window readings and uses live main-session usage without double-counting cache hits', () => {
    const restored = restoreStreamEntities(initial(), { sessionId: sid, turns: [], currentContextUsage: { usedTokens: 500, maxTokens: 1000 } });
    expect(contextMeter(restored.sessionsById[sid]!.usage)).toMatchObject({ used: 500, percent: 50 });
    const live = parseContextUsage({ inputTokens: 300, outputTokens: 150, cachedTokens: 120, maxContextTokens: 1000 })!;
    expect(contextMeter(live).percent).toBe(30);
    expect(parseContextUsage({ ...live, isSubagent: true })).toBeNull();
    expect(contextMeter(parseContextUsage({ inputTokens: 0, tokenDetails: { estimatedContextTokens: 250 } }), 1000).percent).toBe(25);
    expect(contextMeter(null).percent).toBeUndefined();
    expect(contextMeter(parseContextUsage({ inputTokens: 100 })).percent).toBeUndefined();
  });
  it('preserves tool/text/tool arrival order in one frame; a progress or completion patch never moves an existing card', () => {
    const pool = new StreamBufferPool();
    const tool = (id: string, phase: string) => parseToolEventPayload({ turnId: 't', roundId: 'r',
      toolEvent: { event_type: phase, tool_id: id, tool_name: 'Read', percentage: 60 } }, sid);
    pool.upsertToolEvent(tool('a', 'Started'));
    pool.appendTextDelta({ sessionId: sid, turnId: 't', roundId: 'r', kind: 'assistant_text', itemId: 'body', delta: 'between' });
    pool.upsertToolEvent(tool('b', 'Started'));
    const first = reduceStreamBatch(initial(), pool.drainDirty());
    expect(first.roundsById.r?.itemIds).toEqual(['r:tool:a', 'body', 'r:tool:b']);
    pool.upsertToolEvent(tool('a', 'Progress'));
    const next = reduceStreamBatch(first, pool.drainDirty());
    expect(next.itemsById['r:tool:a']?.toolOutput).toEqual({ percentage: 60 });
    expect(next.roundsById.r?.itemIds).toEqual(first.roundsById.r?.itemIds);
  });
});
