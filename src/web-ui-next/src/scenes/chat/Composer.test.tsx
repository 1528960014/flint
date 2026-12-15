import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk, type AcpSessionOptions } from '@/daemon-sdk';
import { catalogModels } from '@/domains/chat-engine/composerControls';
import { clearComposerContent, updateComposer, type ComposerDraft } from '@/domains/chat-engine/composerDraft';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { ChatInput } from './ChatInput';
import { captureAttachment, captureToDraft } from './captureAttachments';

const sid = 'compose';
const scopes = { workspaceId: 'w', workspacePath: '/repo' };
const draft = (id = sid) => useChatInteractionStore.getState().draftsBySession[id] as ComposerDraft | undefined;
const setText = (text: string) => useChatInteractionStore.getState().setDraftText(sid, text);
const models = catalogModels({ version: 1, default_models: { primary: 'one' }, models: [
  { id: 'one', model_name: 'm', name: 'One', enabled: true, provider: 'openai', capabilities: ['vision'], context_window: 1000,
    reasoning: { presets: [{ id: 'high', label: 'High' }] } },
  { id: 'two', model_name: 'n', name: 'Two', enabled: true, provider: 'openai', capabilities: [] },
  { id: 'off', model_name: 'off', name: 'Disabled', enabled: false, provider: 'anthropic', capabilities: [] },
] });
const presets = ['standard', 'code', 'research'].map(id => ({ id, name: id.toUpperCase() }));

describe('composer', () => {
  let host: HTMLDivElement, root: Root;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useChatStreamStore.getState().resetAll(); useChatInteractionStore.getState().resetAll();
    useSessionCatalogStore.getState().reset();
    useChatInteractionStore.getState().setAvailableModels(models);
    vi.spyOn(daemonSdk.chat, 'listTurnQueue').mockResolvedValue([]);
    vi.spyOn(daemonSdk.rpc, 'invoke').mockResolvedValue(presets);
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const draw = async (sessionId = sid, disabled = false) => {
    await act(async () => { root.render(<ChatInput sessionId={sessionId} {...scopes} disabled={disabled} />); });
  };
  const button = (s: string, base: ParentNode = host) => [...base.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === s || b.textContent === s)!;
  const click = async (s: string) => { await act(async () => button(s).click()); };
  const choose = async (label: string, value: string) => {
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]');
    if (select) {
      await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
      return;
    }
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="' + label + '"]')!;
    await act(async () => { trigger.click(); });
    const stop = document.querySelector<HTMLButtonElement>('button[data-effort-stop="' + value + '"]')!;
    await act(async () => { stop.click(); });
  };
  const transfer = (type: 'drop' | 'paste', files: File[], itemsOnly = false) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, type === 'drop' ? 'dataTransfer' : 'clipboardData', { value: {
      files: itemsOnly ? [] : files, items: itemsOnly ? files.map(f => ({ kind: 'file', getAsFile: () => f })) : [],
    } });
    host.querySelector('textarea')!.dispatchEvent(e);
    return e;
  };

  it('captures clipboard items synchronously, previews the same image bytes, and drops removable file snapshots', async () => {
    await draw();
    const pic = new File(['png'], 'demo.png', { type: 'image/png' });
    const files = [pic];
    await act(async () => {
      expect(transfer('paste', files, true).defaultPrevented).toBe(true);
      files.length = 0;
      await vi.waitFor(() => expect(draft()?.snapshots?.length).toBe(1));
    });
    const thumb = host.querySelector('img')!.src;
    expect(thumb).toBe('data:image/png;base64,cG5n');
    await click('查看大图 demo.png');
    expect(document.querySelector<HTMLImageElement>('[role="dialog"] img')?.src).toBe(thumb);
    await act(async () => button('关闭大图', document).click());
    await act(async () => {
      transfer('drop', [new File(['old bytes'], 'notes.md')]);
      await vi.waitFor(() => expect(draft()?.snapshots?.length).toBe(2));
    });
    expect(draft()?.snapshots?.[1]).toMatchObject({ name: 'notes.md', text: 'old bytes' });
    await click('移除附件 demo.png');
    expect(host.querySelector('img')).toBeNull();
    expect(button('发送消息').disabled).toBe(false);
  });
  it('does not intercept ordinary text paste, send opaque binary as a filename, or accept oversized snapshots', async () => {
    await draw();
    expect(transfer('paste', []).defaultPrevented).toBe(false);
    await expect(captureAttachment(new File([new Uint8Array([0, 1, 2])], 'a.bin'))).resolves.toMatchObject({ kind: 'asset', base64: 'AAEC' });
    await expect(captureAttachment(new File([new Uint8Array(4 * 1024 * 1024 + 1)], 'a.txt'))).rejects.toThrow(/4 MiB/);
    expect(button('发送消息').disabled).toBe(true);
  });
  it('keeps a binary snapshot removable without project writes and requires explicit copy consent before send', async () => {
    await draw();
    const rpc = vi.mocked(daemonSdk.rpc.invoke);
    const start = vi.spyOn(daemonSdk.chat, 'startTurn').mockResolvedValue({ success: true, message: 'admitted' });
    await act(async () => {
      transfer('drop', [new File([new Uint8Array([1, 2, 3])], 'audio.bin')]);
      await vi.waitFor(() => expect(draft()?.snapshots?.length).toBe(1));
    });
    expect(button('发送消息').disabled).toBe(true);
    expect(rpc.mock.calls.some(r => r[0] === 'workspace_file_upload')).toBe(false);
    await act(async () => host.querySelector<HTMLInputElement>('[aria-label="允许保存附件副本"]')!.click());
    expect(button('发送消息').disabled).toBe(false);
    rpc.mockResolvedValueOnce({ status: 'completed', bytesWritten: 3, path: '/repo/chat-attachments/fixture/1-audio.bin' });
    await click('发送消息');
    expect(start.mock.calls[0]?.[0].userInput).toContain('/repo/chat-attachments/fixture/1-audio.bin');
    expect(start.mock.calls[0]?.[0].originalUserInput).toBe('@audio.bin');
  });
  it('does not leak slow attachment capture into the new session or resurrect a cleared draft', async () => {
    await draw();
    let read!: Promise<void>;
    act(() => { read = captureToDraft(sid, [new File(['a'], 'one.txt')]); });
    await draw('other');
    await read;
    expect(draft('other')?.snapshots).toBeUndefined();
    expect(host.textContent).not.toContain('one.txt');
    await draw();
    expect(host.textContent).toContain('one.txt');
    await act(async () => {
      const later = captureToDraft(sid, [new File(['b'], 'two.txt')]);
      clearComposerContent(sid); await later;
    });
    expect(draft()?.snapshots).toBeUndefined();
  });
  it('round-trips model and Harness choices and sends both speed and effort to session preparation', async () => {
    const selectModel = vi.spyOn(daemonSdk.chat, 'updateSessionModel').mockImplementation(async (sessionId, modelId, opts) =>
      ({ success: true, sessionId, modelId, reasoningPreset: opts?.reasoningPreset ?? null, routingMode: null }));
    const selectMode = vi.spyOn(daemonSdk.chat, 'updateSessionMode').mockImplementation(async (sessionId, modeId) =>
      ({ success: true, sessionId, modeId, presetId: modeId }));
    const start = vi.spyOn(daemonSdk.chat, 'startTurn').mockResolvedValue({ success: true, message: 'admitted' });
    await draw();
    expect(host.textContent).not.toContain('Disabled');
    await choose('选择 AI 模型', 'two');
    expect(selectModel).toHaveBeenCalledWith(sid, 'two', undefined);
    expect(host.querySelector<HTMLSelectElement>('[aria-label="思考强度"]')?.disabled).toBe(true);
    await choose('选择 AI 模型', 'one');
    await choose('Harness', 'research'); await choose('思考强度', 'high'); await choose('速度档', 'priority');
    expect(selectMode).toHaveBeenCalledWith(sid, 'research');
    act(() => setText('  preserve text  '));
    vi.mocked(daemonSdk.rpc.invoke).mockResolvedValue({ sessionId: sid });
    await click('发送消息');
    expect(daemonSdk.rpc.invoke).toHaveBeenCalledWith('ensure_coordinator_session', { request: { sessionId: sid, ...scopes, modelId: 'one', presetId: 'research', reasoningEffort: 'high', serviceTier: 'priority' } }, expect.anything());
    expect(start.mock.calls[0]?.[0].userInput).toBe('  preserve text  ');
    expect(draft()?.text).toBe('');
  });
  it('only exposes advertised ACP controls and sends boolean fast-mode with the actual config id', async () => {
    const opts: AcpSessionOptions = { currentModelId: 'backend', availableModels: [{ id: 'backend', name: 'Agent model', description: null }], modelConfigId: 'model',
      contextUsage: null, configOptions: [{ id: 'agent-speed-2', name: 'Fast mode', description: null, type: 'boolean', currentValue: false }] };
    updateComposer(sid, () => ({ restoredMode: 'acp:engine' }));
    vi.spyOn(daemonSdk.acp, 'getSessionOptions').mockResolvedValue(opts);
    await draw();
    expect(host.textContent).not.toContain('Harness');
    vi.mocked(daemonSdk.rpc.invoke).mockResolvedValue({ ...opts, configOptions: [{ ...opts.configOptions[0], currentValue: true }] });
    await choose('Fast mode', 'true');
    expect(daemonSdk.rpc.invoke).toHaveBeenCalledWith('set_acp_session_config_option', { request: { ...scopes, sessionId: sid, clientId: 'engine',
      configId: 'agent-speed-2', value: { type: 'boolean', value: true } } }, expect.anything());
    expect(host.querySelector<HTMLSelectElement>('[aria-label="Fast mode"]')?.value).toBe('true');
  });
  it('keeps the original turn, uses the chosen queue/steer mode, and stops only the displayed turn', async () => {
    useChatStreamStore.getState().ensureTurn({ sessionId: sid, turnId: 'live', userText: 'first' });
    const submit = vi.spyOn(daemonSdk.chat, 'enqueueOrSteer').mockImplementation(async (sessionId, content, mode = 'queue') => ({
      id: 'q', sessionId, content, mode, status: mode === 'steer' ? 'dispatched' : 'pending', createdAt: 'now' }));
    const cancel = vi.spyOn(daemonSdk.chat, 'cancelTurn').mockResolvedValue({ status: 'cancelled', dialogTurnId: 'live' });
    await draw();
    for (const [mode, label] of [['queue', '排队'], ['steer', '插队']]) {
      act(() => setText('follow-up'));
      await click(label!);
      expect(submit.mock.calls.at(-1)?.slice(0, 3)).toEqual([sid, 'follow-up', mode]);
      expect(draft()?.text).toBe('');
    }
    await click('中断当前生成');
    expect(cancel).toHaveBeenCalledWith(sid, 'live');
    expect(useChatStreamStore.getState().sessionsById[sid]?.turnIds).toEqual(['live']);
    expect(useChatStreamStore.getState().sessionsById[sid]?.phase).toBe('streaming'); // events settle it
  });
  it('renders live cache/window without adding cached tokens and edits a previous prompt without mutating history', async () => {
    const stream = useChatStreamStore.getState();
    stream.ensureTurn({ sessionId: sid, turnId: 'prev', userText: 'previous', status: 'completed' });
    stream.setSessionUsage(sid, { inputTokens: 120, outputTokens: 20, cachedTokens: 80, contextLimit: 1000 });
    await draw();
    await click('上下文占用');
    expect(host.textContent).toContain('12%');
    expect(document.querySelector('[data-slot=popover-content] dl')?.textContent).toContain('缓存命中 Tokens80');
    await click('编辑上一轮');
    expect(draft()?.text).toBe('previous');
    expect(button('编辑上一轮').disabled).toBe(true);
    expect(useChatStreamStore.getState().sessionsById[sid]?.turnIds).toEqual(['prev']);
  });
  it('marks only file drags, clears the hover and rejects a composing Enter without losing the draft', async () => {
    const start = vi.spyOn(daemonSdk.chat,'startTurn').mockResolvedValue({success:true,message:'ok'});
    await draw();
    act(()=>setText('中文'));
    const field=host.querySelector('textarea')!;
    const tray=host.querySelector('[data-chat-composer]')!;
    for (const types of [['text/plain'], ['Files']]) {
      const event=new Event('dragover',{bubbles:true,cancelable:true});
      Object.defineProperty(event,'dataTransfer',{value:{types}});
      act(()=>field.dispatchEvent(event));
      expect(tray.getAttribute('data-chat-drop')).toBe(types[0]==='Files'?'true':null);
    }
    act(()=>field.dispatchEvent(new Event('dragleave',{bubbles:true})));
    expect(tray.hasAttribute('data-chat-drop')).toBe(false);
    await act(async()=>{ field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true})); });
    expect(start).not.toHaveBeenCalled(); expect(draft()?.text).toBe('中文');
    await act(async()=>{
      field.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
      field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
    });
    expect(start).not.toHaveBeenCalled(); expect(draft()?.text).toBe('中文');
    await act(async()=>{
      field.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));
      field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
    });
    expect(start).toHaveBeenCalledTimes(1);
  });
  it('remote read-only mode disables send, stop, attachments and model changes', async () => {
    setText('never send'); await draw(sid, true);
    expect(button('发送消息').disabled).toBe(true);
    expect(button('附加文件上下文').disabled).toBe(true);
    expect(daemonSdk.rpc.invoke).not.toHaveBeenCalled();
    expect(daemonSdk.chat.listTurnQueue).not.toHaveBeenCalled();
    expect([...host.querySelectorAll('select')].every(s => s.disabled)).toBe(true);
    act(() => useChatStreamStore.getState().ensureTurn({ sessionId: sid, turnId: 'running' }));
    expect(button('中断当前生成').disabled).toBe(true);
  });
});
