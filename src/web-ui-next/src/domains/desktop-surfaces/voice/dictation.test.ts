import { describe, expect, it, vi } from 'vitest';
import {
  VoiceDictation, voiceFailureText, type VoiceBinding, type VoiceCaptureSettings,
  type VoiceDictationPorts, type VoiceRecording,
} from './dictation';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function rig() {
  const settings: VoiceCaptureSettings = {
    enabled: true, provider: 'local', modelId: 'local-one', language: 'auto', maxSeconds: 30,
    microphoneId: 'mic-a', correct: true, correctionModelId: '', shortcut: 'ControlRight',
  };
  const rec = { cancel: vi.fn(), finish: vi.fn(async () => ({ audioBase64: 'fixture', durationMs: 2000 })) };
  const ports = {
    record: vi.fn<VoiceDictationPorts['record']>(async () => rec),
    transcribe: vi.fn<VoiceDictationPorts['transcribe']>(async () => ' heard '),
    correct: vi.fn<VoiceDictationPorts['correct']>(async () => ' Heard. '),
  };
  const d = new VoiceDictation(ports);
  const binding = { target: { sessionId: 'A', draftKey: '1' }, accepts: vi.fn(() => true),
    settings, onInsertDraft: vi.fn<VoiceBinding['onInsertDraft']>(), onSubmit: vi.fn<NonNullable<VoiceBinding['onSubmit']>>() };
  d.bind(binding);
  return { rec, ports, d, binding };
}

describe('one recording, one destination', () => {
  it.each(['draft', 'submit'] as const)('delivers once with explicit intent %s', async intent => {
    const { ports, rec, d, binding } = rig();
    await Promise.all([d.start(), d.start()]);
    await Promise.all([d.finish(intent), d.finish(intent === 'draft' ? 'submit' : 'draft')]);
    expect(ports.record).toHaveBeenCalledOnce();
    expect(rec.finish).toHaveBeenCalledOnce();
    expect(ports.transcribe).toHaveBeenCalledOnce();
    const sink = intent === 'draft' ? binding.onInsertDraft : binding.onSubmit;
    expect(sink).toHaveBeenCalledExactlyOnceWith(binding.target, 'Heard.');
    expect(intent === 'draft' ? binding.onSubmit : binding.onInsertDraft).not.toHaveBeenCalled();
    expect(d.getSnapshot().phase).toBe('idle');
  });

  it.each(['session', 'draft', 'unmount', 'blur'] as const)('late STT after %s cannot insert or send, even after returning', async change => {
    const { d, ports, binding } = rig();
    const result = deferred<string>();
    ports.transcribe.mockReturnValueOnce(result.promise);
    await d.start();
    const task = d.finish(change === 'draft' ? 'draft' : 'submit');
    await Promise.resolve();
    expect(ports.transcribe).toHaveBeenCalledOnce();
    if (change === 'session') d.bind({ ...binding, target: { ...binding.target, sessionId: 'B' } });
    if (change === 'draft') d.bind({ ...binding, target: { ...binding.target, draftKey: '2' } });
    if (change === 'unmount') d.bind(null);
    if (change === 'blur') d.cancel();
    d.bind(binding); // same ids again must not revive the request
    result.resolve('late');
    await task;
    expect(ports.transcribe.mock.calls[0]![2].aborted).toBe(true);
    expect(ports.correct).not.toHaveBeenCalled();
    expect(binding.onInsertDraft).not.toHaveBeenCalled();
    expect(binding.onSubmit).not.toHaveBeenCalled();
  });

  it('rechecks synchronous active-target guard after correction without waiting for a rerender', async () => {
    const { d, binding, ports } = rig();
    const reply = deferred<string>();
    ports.correct.mockReturnValueOnce(reply.promise);
    await d.start();
    const task = d.finish('submit');
    await vi.waitFor(() => expect(d.getSnapshot().phase).toBe('correcting'));
    binding.accepts.mockReturnValue(false);
    reply.resolve('late correction');
    await task;
    expect(binding.onSubmit).not.toHaveBeenCalled();
    expect(binding.onInsertDraft).not.toHaveBeenCalled();
    expect(d.getSnapshot()).toEqual({ phase: 'idle' });
  });

  it('cancels a late permission grant without touching a newer recording', async () => {
    const { rec, ports, d, binding } = rig();
    const grant = deferred<VoiceRecording>();
    ports.record.mockReturnValueOnce(grant.promise);
    const opening = d.start();
    d.bind(null);
    d.bind(binding);
    await d.start();
    const stale = { finish: vi.fn(), cancel: vi.fn() };
    grant.resolve(stale);
    await opening;
    expect(stale.cancel).toHaveBeenCalledOnce();
    expect(rec.cancel).not.toHaveBeenCalled();
    expect(d.getSnapshot().phase).toBe('recording');
    d.cancel();
    expect(rec.cancel).toHaveBeenCalledOnce();
  });

  it('queues a stop while requesting permission and enforces draft-only limit stops', async () => {
    const { ports, d, binding } = rig();
    const opening = d.start();
    ports.record.mock.calls[0]![0].onLimit();
    await opening;
    expect(binding.onInsertDraft).toHaveBeenCalledOnce();
    expect(binding.onSubmit).not.toHaveBeenCalled();
  });

  it.each(['failed', 'empty'] as const)('keeps the original in the draft when correction is %s', async how => {
    const { ports, d, binding } = rig();
    if (how === 'failed') ports.correct.mockRejectedValueOnce(new Error('timeout'));
    else ports.correct.mockResolvedValueOnce('   ');
    await d.start();
    await d.finish('submit');
    expect(binding.onSubmit).not.toHaveBeenCalled();
    expect(binding.onInsertDraft).toHaveBeenCalledExactlyOnceWith(binding.target, 'heard');
    expect(d.getSnapshot().message).toContain('原始转写');
  });

  it('uses the latest draft callback and does not turn a revoked submit permission into a send', async () => {
    const { ports, d, binding } = rig();
    const grant = deferred<string>();
    ports.transcribe.mockReturnValueOnce(grant.promise);
    await d.start();
    const task = d.finish('submit');
    const insert = vi.fn();
    d.bind({ ...binding, onSubmit: undefined, onInsertDraft: insert });
    grant.resolve('text');
    await task;
    expect(insert).toHaveBeenCalledExactlyOnceWith(binding.target, 'Heard.');
    expect(binding.onInsertDraft).not.toHaveBeenCalled();
    expect(binding.onSubmit).not.toHaveBeenCalled();
  });

  it('keeps text locally on a missing submit ACK; never retries the send', async () => {
    const { d, binding } = rig();
    binding.onSubmit.mockRejectedValueOnce(new Error('lost ACK'));
    await d.start();
    await d.finish('submit');
    expect(binding.onSubmit).toHaveBeenCalledOnce();
    expect(binding.onInsertDraft).toHaveBeenCalledExactlyOnceWith(binding.target, 'Heard.');
    expect(d.getSnapshot().issue).toBe(true);
  });

  it('rejects disabled targets and delivers no empty, too-short or failed transcription', async () => {
    const { rec, d, binding, ports } = rig();
    d.bind({ ...binding, settings: { ...binding.settings, enabled: false } });
    await d.start(); expect(ports.record).not.toHaveBeenCalled();
    d.bind(binding);
    rec.finish.mockResolvedValueOnce({ audioBase64: 'tiny', durationMs: 60 });
    await d.start(); await d.finish();
    expect(ports.transcribe).not.toHaveBeenCalled();
    ports.transcribe.mockResolvedValueOnce('  ');
    await d.start(); await d.finish('submit');
    expect(d.getSnapshot().message).toContain('没有识别');
    ports.transcribe.mockRejectedValueOnce(new Error('sensitive provider response'));
    await d.start(); await d.finish('submit');
    expect(d.getSnapshot().issue).toBe(true);
    expect(JSON.stringify(d.getSnapshot())).not.toMatch(/sensitive/);
    expect(ports.correct).not.toHaveBeenCalled();
    expect(binding.onInsertDraft).not.toHaveBeenCalled();
    expect(binding.onSubmit).not.toHaveBeenCalled();
  });

  it('does not double-correct Gemini and clears raw review text when the target changes', async () => {
    const { d, ports, binding } = rig();
    await d.start(); await d.finish();
    expect(d.getSnapshot().original).toBe('heard');
    d.bind({ ...binding, target: { ...binding.target, draftKey: 'new' }, settings: { ...binding.settings, provider: 'gemini' } });
    expect(d.getSnapshot().original).toBeUndefined();
    await d.start(); await d.finish();
    expect(ports.correct).toHaveBeenCalledTimes(1);
    expect(binding.onInsertDraft.mock.calls.at(-1)?.[1]).toBe('heard');
  });

  it('only exposes actionable, non-sensitive failure categories', () => {
    expect(voiceFailureText(new DOMException('', 'NotAllowedError'))).toContain('权限');
    expect(voiceFailureText(new DOMException('', 'NotReadableError'))).toContain('占用');
    expect(voiceFailureText(new Error('voice/not-ready: missing model'))).toContain('未就绪');
  });
});
