// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RpcCallOptions } from '../../types/common';
import { canUseDesktopVoice, isVoiceCloudEndpoint, voiceDomain as voice } from './voice';

const { invoke, listen } = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, envelope: { request: Record<string, unknown> }, options: RpcCallOptions) => Promise<unknown>>(),
  listen: vi.fn<(event: string, callback: (payload: unknown) => void) => () => void>(),
}));
vi.mock('../../rpcClient', () => ({ daemonRpc: { invoke } }));
vi.mock('../../eventStream', () => ({ daemonEventStream: { listen } }));

// Keep the real desktopCards role check. A config response (even a valid one)
// is never evidence that a card, iframe, or page-owned bridge is the main host.
const entry = 'flint://app/index.html';
const cardRoute = '?openbitfunWindow=desktop-card&cardId=card1';
function page({ kind = 'main', href = entry, mutable = false, child = false } = {}) {
  const win = { location: new URL(href), get top(): unknown { return child ? {} : this; } };
  const main = kind === 'main';
  const host = { host: 'electron', protocolVersion: 1,
    window: { label: main ? 'main' : 'desktop-card-card1', supportsNativeControls: true,
      ...(main ? { listOpenWindows() {} } : { startDragging() {}, startResizeDragging() {} }) },
    transport: { invoke() {}, listen() {}, emit() {}, ...(main && { emitTo() {} }) },
  };
  Object.defineProperty(win, '__FLINT_DESKTOP_HOST__', { value: host, writable: mutable });
  vi.stubGlobal('window', win);
  return win;
}

beforeEach(() => { invoke.mockReset(); listen.mockReset(); page(); });
afterEach(() => { vi.unstubAllGlobals(); });

const path = 'app.ai_experience.voice_input';
const modelId = 'sensevoice-small-int8';
const key = 'test-only-private-credential';
const baseUrl = 'https://speech.example.test/v1';
const profile = { provider: 'cloud', baseUrl, modelId: 'asr-1' } as const;
const raw = { provider: 'cloud', cloud_base_url: baseUrl, cloud_model_id: 'asr-1', cloud_api_key: key };
const updated = 'Configuration updated successfully'; // config.rs set_config
const invalid = 'Invalid voice service response';
const read: RpcCallOptions = { idempotent: true, timeoutTier: 'standard' };
const signal = new AbortController().signal;
const preparation = { phase: 'downloading', step: 'model', resource: 'model.int8.onnx',
  completedBytes: 12, totalBytes: 239549735, source: 'official' };
const model = { id: modelId, name: 'SenseVoice Small', engine: 'sense-voice', languages: ['zh', 'en'],
  ramHint: '1 GB', description: 'Local ASR', recommended: true, downloadBytes: 239549735, preparation };
const catalog = { supported: true, runtimeReady: false, platformId: 'windows-x64', models: [model],
  maxAudioSeconds: 300, maxAudioBytes: 12 * 1024 * 1024 };
const audio = { wavBase64: 'UklGRg==', modelId, provider: 'local', language: 'zh' } as const;
const transcript = { text: 'Flint', modelId, provider: 'local', audioSeconds: 0.25, inferenceSeconds: 0.07 };
const corrected = { text: 'Flint', modelName: 'vocabulary-rules', elapsedMs: 1,
  changes: [{ from: 'fl int', to: 'Flint', inVocabulary: true }] };
const vocabulary = { maxTerms: 300, terms: [{ term: 'Flint', aliases: ['fl int'], source: 'manual', addedAt: '2026-01-02T00:00:00Z' }] };
const added = { vocabulary, added: 1, merged: 0 };

function wire(command: string, request: Record<string, unknown>, options: RpcCallOptions = {}) {
  expect(invoke).toHaveBeenLastCalledWith(command, { request }, { signal, ...options });
}
function deferred() {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<unknown>((ok, fail) => { resolve = ok; reject = fail; });
  return { resolve, reject, promise };
}

describe('remote_spark_voice.rs: voice commands', () => {
  it('reads the catalog and distinguishes an unsupported platform (JSON null) from a ready runtime', async () => {
    invoke.mockResolvedValueOnce(catalog);
    await expect(voice.getCatalog(signal)).resolves.toEqual(catalog);
    wire('flint_voice_get_catalog', {}, read);
    const unsupported = { ...catalog, supported: false, platformId: null, models: [] };
    invoke.mockResolvedValueOnce(unsupported);
    await expect(voice.getCatalog()).resolves.toEqual(unsupported);
  });

  it('starts preparation with a state receipt; cancel and remove accept only JSON null', async () => {
    invoke.mockResolvedValueOnce(preparation).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await expect(voice.prepareModel(modelId, 'mirror', signal)).resolves.toEqual(preparation);
    wire('flint_voice_prepare_model', { modelId, downloadSource: 'mirror' });
    await expect(voice.cancelDownload(modelId, signal)).resolves.toBeUndefined();
    wire('flint_voice_cancel_download', { modelId });
    await expect(voice.removeModel(modelId, signal)).resolves.toBeUndefined();
    wire('flint_voice_remove_model', { modelId });
  });

  it('sends recording fields with the 120 s budget; silence is a real empty transcript', async () => {
    invoke.mockResolvedValueOnce(transcript);
    await expect(voice.transcribe(audio, signal)).resolves.toEqual(transcript);
    wire('flint_voice_transcribe', audio, { timeoutMs: 120_000 });
    const silent = { ...transcript, text: '', inferenceSeconds: 0, provider: 'gemini', modelId: 'gemini-flash-lite-latest' };
    invoke.mockResolvedValueOnce(silent);
    await expect(voice.transcribe({ wavBase64: audio.wavBase64, provider: 'gemini' })).resolves.toEqual(silent);
  });

  it('caps the encoded string itself at 12 MiB before dispatch', async () => {
    const max = 'A'.repeat(12 * 1024 * 1024);
    await expect(voice.transcribe({ ...audio, wavBase64: max + 'A' })).rejects.toThrow('invalid-audio-size-limit');
    await expect(voice.transcribe({ ...audio, wavBase64: '' })).rejects.toThrow('invalid-audio-size-limit');
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockResolvedValueOnce(transcript);
    await expect(voice.transcribe({ ...audio, wavBase64: max })).resolves.toEqual(transcript);
  });

  it('corrects via the daemon, enforcing the requested deadline at the renderer', async () => {
    invoke.mockResolvedValueOnce(corrected);
    await expect(voice.correct({ text: 'fl int', modelId: 'vocabulary-rules', timeoutMs: 3000 }, signal)).resolves.toEqual(corrected);
    wire('flint_voice_correct', { text: 'fl int', modelId: 'vocabulary-rules', timeoutMs: 3000 }, { timeoutMs: 3000 });
  });

  it('lists, adds, removes and scans with distinct wire shapes; never queues a mutation as a read', async () => {
    invoke.mockResolvedValueOnce(vocabulary).mockResolvedValueOnce(added)
      .mockResolvedValueOnce({ terms: [], maxTerms: 300 }).mockResolvedValueOnce({ terms: ['Flint'] });
    await expect(voice.listVocabulary(signal)).resolves.toEqual(vocabulary);
    wire('flint_voice_vocab_list', {}, read);
    await expect(voice.addVocabulary([{ term: 'Flint' }], signal)).resolves.toEqual(added);
    wire('flint_voice_vocab_add', { entries: [{ term: 'Flint', aliases: [], source: 'manual' }] });
    await expect(voice.removeVocabulary('Flint', signal)).resolves.toEqual({ terms: [], maxTerms: 300 });
    wire('flint_voice_vocab_remove', { term: 'Flint' });
    await expect(voice.scanWorkspace('/work', undefined, signal)).resolves.toEqual(['Flint']);
    wire('flint_voice_vocab_scan_workspace', { workspacePath: '/work', limit: 24 }, read);
  });
});


describe('cloud probe and credentials', () => {
  it.each([
    ['cloud', 'Connected (HTTP 200)', false],
    ['cloud', 'Endpoint reachable (provider does not expose /models)', true],
    ['gemini', 'Gemini API connected (asr-1, HTTP 204)', false],
  ] as const)('decodes %s: %s', async (provider, message, reachableOnly) => {
    invoke.mockResolvedValueOnce({ ...raw, provider }).mockResolvedValueOnce({ success: true, elapsedMs: 7, message });
    await expect(voice.testCloud({ ...profile, provider, baseUrl: baseUrl + '/' }, signal)).resolves
      .toEqual({ success: true, elapsedMs: 7, reachableOnly });
    expect(invoke).toHaveBeenCalledTimes(2);
    wire('flint_voice_test_cloud', { ...profile, provider, apiKey: key });
  });

  it.each(['OK', 'Connected (HTTP 401)', 'Gemini API connected (asr-1, HTTP 200)',
    'Authentication failed but 404 reachable', 'Connected (HTTP 200) ' + key])('rejects invented cloud success: %s', async message => {
    invoke.mockResolvedValueOnce(raw).mockResolvedValueOnce({ success: true, elapsedMs: 3, message });
    await expect(voice.testCloud(profile)).rejects.toThrow(invalid);
  });
  it('does not accept a Gemini receipt for another model', async () => {
    invoke.mockResolvedValueOnce({ ...raw, provider: 'gemini' })
      .mockResolvedValueOnce({ success: true, elapsedMs: 3, message: 'Gemini API connected (other, HTTP 200)' });
    await expect(voice.testCloud({ ...profile, provider: 'gemini' })).rejects.toThrow(invalid);
  });
  it('returns a negative probe without its raw error, endpoint, or key', async () => {
    invoke.mockResolvedValueOnce(raw).mockResolvedValueOnce({ success: false, elapsedMs: 8, message: baseUrl + '?' + key });
    await expect(voice.testCloud(profile)).resolves.toStrictEqual({ success: false, elapsedMs: 8, reachableOnly: false });
  });

  it.each(['http://asr.example.test', 'https://user:pass@asr.example.test', baseUrl + '?key=' + key,
    baseUrl + '#' + key, 'file:///tmp/audio', 'https:///missing-authority', 'https://example.test\\@localhost'])(
    'rejects unsafe endpoints before sending credentials: %s', async url => {
      expect(isVoiceCloudEndpoint(url)).toBe(false);
      invoke.mockResolvedValueOnce(raw);
      await expect(voice.testCloud({ ...profile, baseUrl: url, apiKey: key })).rejects.toThrow();
      expect(invoke.mock.calls.map(c => c[0])).toEqual(['get_config']);
    });
  it.each(['http://127.0.0.1:9000/v1', 'http://[::1]/v1', 'http://localhost:5000', baseUrl])(
    'permits TLS and explicit loopback: %s', url => expect(isVoiceCloudEndpoint(url)).toBe(true));

  it.each(['testCloud', 'saveCloudProfile'] as const)('%s never copies a stored key to a different endpoint or provider', async method => {
    invoke.mockResolvedValue(raw);
    for (const change of [
      { baseUrl: baseUrl + '/other' }, { provider: 'gemini' as const },
      { baseUrl: 'https://other.example.test', apiKey: null as unknown as string },
    ]) {
      await expect(voice[method]({ ...profile, ...change })).rejects.toThrow();
    }
    expect(invoke.mock.calls.map(c => c[0])).toEqual(['get_config', 'get_config', 'get_config']);
    expect(JSON.stringify(invoke.mock.calls)).not.toContain(key);
  });

  it('an explicit empty key does not fall through to the stored key on test or save', async () => {
    invoke.mockResolvedValueOnce(raw);
    await expect(voice.testCloud({ ...profile, apiKey: '' })).rejects.toThrow('Cloud API key required');
    expect(invoke).toHaveBeenCalledTimes(1);
    const cleared = { ...raw, cloud_api_key: '' };
    invoke.mockResolvedValueOnce(raw).mockResolvedValueOnce(updated).mockResolvedValueOnce(cleared);
    const result = await voice.saveCloudProfile({ ...profile, apiKey: '' });
    expect(result.hasCloudApiKey).toBe(false);
    expect(invoke.mock.calls[2]?.[1]).toStrictEqual({ request: { path, value: cleared } });
    expect(JSON.stringify(result)).not.toContain(key);
  });
  it('rotates endpoint and key in one subtree write, preserving future settings and updating old aliases', async () => {
    const old = { future: { gain: 2 }, cloudApiKey: key, cloudBaseUrl: baseUrl };
    const next = { ...profile, apiKey: 'replacement', baseUrl: 'https://new.example.test' };
    const value = { future: old.future, cloudApiKey: next.apiKey, cloudBaseUrl: next.baseUrl,
      cloud_api_key: next.apiKey, provider: 'cloud', cloud_base_url: next.baseUrl, cloud_model_id: next.modelId };
    invoke.mockResolvedValueOnce(old).mockResolvedValueOnce(updated).mockResolvedValueOnce(value);
    const result = await voice.saveCloudProfile(next, signal);
    expect(invoke.mock.calls).toStrictEqual([
      ['get_config', { request: { path } }, { ...read, signal }],
      ['set_config', { request: { path, value } }, { signal }],
      ['get_config', { request: { path } }, { ...read, signal }],
    ]);
    expect(result).toMatchObject({ provider: 'cloud', cloud_base_url: next.baseUrl, hasCloudApiKey: true });
    expect(JSON.stringify(result)).not.toMatch(/replacement|test-only-private|cloud_api_key|future/);
  });
  it('does not report saved if the key read back differs, even when hasCloudApiKey is unchanged', async () => {
    invoke.mockResolvedValueOnce(raw).mockResolvedValueOnce(updated).mockResolvedValueOnce(raw);
    await expect(voice.saveCloudProfile({ ...profile, apiKey: 'replacement' })).rejects.toThrow('Cloud settings not confirmed');
  });
});

describe('receipt and authority boundaries', () => {
  // One malformed alternative to every Rust return shape, including a legacy
  // truthy acknowledgement for both commands whose only valid return is null.
  const cases: [string, () => Promise<unknown>, unknown][] = [
    ['catalog: missing platformId', () => voice.getCatalog(), { ...catalog, platformId: undefined }],
    ['catalog: malformed model', () => voice.getCatalog(), { ...catalog, models: [{ ...model, languages: null }] }],
    ['preparation: negative bytes', () => voice.prepareModel(modelId), { ...preparation, completedBytes: -1 }],
    ['cancel: missing receipt', () => voice.cancelDownload(modelId), undefined],
    ['remove: truthy receipt', () => voice.removeModel(modelId), { success: true }],
    ['transcribe: wrong provider', () => voice.transcribe(audio), { ...transcript, provider: 'cloud' }],
    ['transcribe: wrong model', () => voice.transcribe(audio), { ...transcript, modelId: 'other' }],
    ['transcribe: nonfinite timing', () => voice.transcribe(audio), { ...transcript, inferenceSeconds: Infinity }],
    ['test: truthy non-boolean', () => voice.testCloud(profile), { success: 'true', message: 'Connected (HTTP 200)', elapsedMs: 1 }],
    ['correct: wrong fields', () => voice.correct({ text: 'fl int' }), { ...corrected, changes: [{ from: 'fl int', to: 'Flint', in_vocabulary: true }] }],
    ['list: missing addedAt', () => voice.listVocabulary(), { ...vocabulary, terms: [{ term: 'x', aliases: [], source: 'manual' }] }],
    ['add: missing snapshot', () => voice.addVocabulary([{ term: 'x' }]), { added: 1, merged: 0 }],
    ['remove: null instead of snapshot', () => voice.removeVocabulary('x'), null],
    ['scan: malformed list', () => voice.scanWorkspace('/work'), { terms: [null] }],
  ];
  it.each(cases)('rejects %s', async (label, call, receipt) => {
    if (label.startsWith('test:')) invoke.mockResolvedValueOnce(raw);
    invoke.mockResolvedValueOnce(receipt);
    await expect(call()).rejects.toThrow(invalid);
  });

  it.each([
    { kind: 'card', href: entry + cardRoute },
    { kind: 'main', href: entry + cardRoute },
    { child: true }, { mutable: true },
  ])('config does not grant a restricted surface any operation: %j', async options => {
    page(options);
    invoke.mockResolvedValue(raw);
    expect(canUseDesktopVoice()).toBe(false);
    for (const [, call] of cases) await expect(call()).rejects.toThrow('Verified main window');
    for (const call of [() => voice.readConfig(), () => voice.readCaptureConfig(), () => voice.writePreference('enabled', true),
      () => voice.useLocalProvider(), () => voice.saveCloudProfile(profile)]) await expect(call()).rejects.toThrow('Verified main window');
    expect(() => voice.onConfigChanged(vi.fn())).toThrow();
    expect(() => voice.onPreparationProgress(vi.fn())).toThrow();
    expect(invoke).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it('rejects late transcripts after navigation and drops stale config reads before any secret-bearing follow-up', async () => {
    const win = page();
    const late = deferred();
    invoke.mockReturnValueOnce(late.promise);
    const pending = voice.transcribe(audio);
    win.location.search = cardRoute;
    late.resolve(transcript);
    await expect(pending).rejects.toThrow('Verified main window');

    page();
    const old = deferred();
    invoke.mockReturnValueOnce(old.promise);
    const probe = voice.testCloud(profile);
    page(); // Both pages verify as main; they are not the same authority.
    old.resolve(raw);
    await expect(probe).rejects.toThrow('window or route changed');
    expect(invoke.mock.calls.map(c => c[0])).toEqual(['flint_voice_transcribe', 'get_config']);
  });

  it('does not turn an old not-found error into authorized defaults', async () => {
    const old = deferred();
    invoke.mockReturnValueOnce(old.promise);
    const state = voice.readConfig();
    page({ kind: 'card', href: entry + cardRoute });
    old.reject(new Error("Config path not found: '" + path + "'"));
    await expect(state).rejects.toThrow('Verified main window');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('a caller abort discards late success, without exposing even a custom abort reason', async () => {
    const controller = new AbortController();
    const old = deferred();
    invoke.mockReturnValueOnce(old.promise);
    const saving = voice.writePreference('enabled', false, controller.signal);
    controller.abort(new Error(key));
    old.resolve(updated);
    await expect(saving).rejects.toMatchObject({ name: 'AbortError', message: 'Aborted' });
    await expect(voice.getCatalog(controller.signal)).rejects.toMatchObject({ name: 'AbortError', message: 'Aborted' });
    expect(invoke).toHaveBeenCalledTimes(1); // no readback from the aborted write
  });

  it.each([
    ['TIMEOUT', key, 'Voice request timed out'], ['DISCONNECTED', key, 'Voice service unavailable'],
    ['ABORTED', key, 'Aborted'], ['METHOD_NOT_FOUND', key, 'Voice command unsupported'],
    ['OVERSIZED_FRAME', key, 'Voice request too large'], ['RPC_ERROR', 'voice/not-ready: ' + key, 'voice/not-ready'],
    ['RPC_ERROR', 'voice/invalid-audio: ' + key, 'voice/invalid-audio'],
    ['RPC_ERROR', 'voice/failed: cloud STT returned HTTP 400: ' + key, 'voice/failed'],
    ['RPC_ERROR', 'proxy: ' + baseUrl + '?' + key, 'Voice request not confirmed'],
  ])('retains only a safe error category: %s → %s', async (kind, message, safe) => {
    invoke.mockRejectedValueOnce(Object.assign(new Error(message), { kind, data: key, cause: new Error(key) }));
    const error = await voice.transcribe(audio).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(safe);
    expect((error as Error).cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain(key);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('does not disable or extend the correction timeout, nor turn timeout into the original transcript', async () => {
    for (const timeoutMs of [0, -1, NaN]) await expect(voice.correct({ text: 'Flint', timeoutMs })).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    for (const timeoutMs of [undefined, 60_000]) {
      invoke.mockRejectedValueOnce({ kind: 'TIMEOUT' });
      await expect(voice.correct({ text: 'Flint', timeoutMs }, signal)).rejects.toThrow('timed out');
      wire('flint_voice_correct', { text: 'Flint', modelId: undefined, timeoutMs }, { timeoutMs: 15_000 });
    }
  });
});

describe('voice event subscriptions', () => {
  it('forwards only a decoded preparation payload from the current page; teardown also fences queued callbacks', () => {
    const off = vi.fn(), listener = vi.fn();
    listen.mockReturnValue(off);
    const stop = voice.onPreparationProgress(listener);
    const [topic, emit] = listen.mock.calls[0]!;
    expect(topic).toBe('flint://voice-preparation-progress');
    for (const value of [{ payload: { modelId, preparation } }, { modelId: '', preparation },
      { modelId, preparation: { ...preparation, phase: 'done' } }, { modelId, preparation: { ...preparation, step: null } },
      { modelId, preparation: { ...preparation, totalBytes: -1 } }]) emit(value);
    expect(listener).not.toHaveBeenCalled();
    emit({ modelId, preparation: { ...preparation, cloud_api_key: key } });
    expect(listener.mock.calls).toEqual([[{ modelId, preparation }]]);
    emit({ modelId, preparation: { phase: 'failed', completedBytes: 0, totalBytes: 10, error: key } });
    expect(listener.mock.calls[1]?.[0].preparation).toMatchObject({ phase: 'failed', error: 'Voice preparation failed' });
    expect(JSON.stringify(listener.mock.calls)).not.toContain(key);
    stop(); stop();
    emit({ modelId, preparation });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(off).toHaveBeenCalledTimes(1);
  });
  it('listens for changes to the subtree, descendants, ancestors and reset; never forwards event.value', () => {
    const off = vi.fn(), changed = vi.fn();
    listen.mockReturnValue(off);
    const stop = voice.onConfigChanged(changed);
    const [topic, emit] = listen.mock.calls[0]!;
    expect(topic).toBe('config://changed');
    for (const value of [null, {}, { value: raw }, { path: 'app.ai_experience.voice_input_extra' },
      { path: 'other' }, { path: false }]) emit(value);
    expect(changed).not.toHaveBeenCalled();
    for (const p of [path, path + '.cloud_api_key', 'app.ai_experience', 'app', '', null]) emit({ path: p, value: raw });
    expect(changed.mock.calls).toStrictEqual([[], [], [], [], [], []]);
    page({ href: entry + '/different-main-route' });
    emit({ path, value: raw });
    expect(changed).toHaveBeenCalledTimes(6);
    stop();
    expect(off).toHaveBeenCalledOnce();
  });
});

describe('narrow configuration access', () => {
  const capture = { enabled: false, provider: 'cloud', model_id: modelId, cloud_model_id: 'asr-1',
    default_language: 'zh', max_recording_seconds: 180, microphone_device_id: 'mic-2', shortcut_code: 'AltRight',
    correction_enabled: false, correction_model_id: 'rules' };
  const paths = Object.keys(capture).map(k => path + '.' + k);
  const missing = (p: unknown) => new Error("Config path not found: '" + p + "'");

  it('projects settings from a partial legacy object; no raw key, unknown field or credential-bearing URL escapes', async () => {
    invoke.mockResolvedValueOnce({ modelId: 'unused', model_id: modelId, cloudModelId: 'legacy-model',
      cloudApiKey: key, cloudBaseUrl: baseUrl + '?token=' + key, unknownSecret: key, correctionEnabled: false });
    const result = await voice.readConfig(signal);
    wire('get_config', { path }, read);
    expect(result).toMatchObject({ model_id: modelId, cloud_model_id: 'legacy-model', cloud_base_url: '',
      max_recording_seconds: 60, hasCloudApiKey: true, correction_enabled: false });
    expect(JSON.stringify(result)).not.toMatch(/test-only-private|cloudApiKey|unknownSecret/);
  });
  it('uses defaults only for the exact requested missing subtree, not denied, failed or corrupt reads', async () => {
    invoke.mockRejectedValueOnce(missing(path));
    await expect(voice.readConfig()).resolves.toMatchObject({ provider: 'local', model_id: modelId, hasCloudApiKey: false });
    for (const error of [missing('ai'), new Error('forbidden: ' + missing(path).message),
      Object.assign(missing(path), { kind: 'DISCONNECTED' }), new Error(key)]) {
      invoke.mockRejectedValueOnce(error);
      await expect(voice.readConfig()).rejects.toThrow();
    }
    for (const value of [null, [], { enabled: 'true' }, { provider: 'unregistered' }, { cloud_api_key: false }]) {
      invoke.mockResolvedValueOnce(value);
      await expect(voice.readConfig()).rejects.toThrow(invalid);
    }
  });
  it('the recording path asks for only its ten leaves and ignores injected extras', async () => {
    invoke.mockResolvedValueOnce({ ...Object.fromEntries(Object.entries(capture).map(([k, v]) => [path + '.' + k, v])),
      [path + '.cloud_api_key']: key, auto_submit: true });
    await expect(voice.readCaptureConfig(signal)).resolves.toStrictEqual({ enabled: false, provider: 'cloud',
      modelId: 'asr-1', language: 'zh', maxSeconds: 180, microphoneId: 'mic-2', shortcut: 'AltRight', correct: false, correctionModelId: 'rules' });
    wire('get_configs', { paths }, read);
  });
  it('a missing batch leaf falls back only to individual non-secret leaves, including old spellings', async () => {
    const leaves: Record<string, unknown> = { provider: 'gemini', cloudModelId: 'gemini-1', enabled: false, max_recording_seconds: 900 };
    const allowed = new Set(paths.concat(paths.map(p => path + '.' + p.slice(path.length + 1).replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()))));
    invoke.mockImplementation(async (cmd, { request }) => {
      if (cmd === 'get_configs') throw missing(paths[2]);
      const p = String(request.path);
      expect(cmd).toBe('get_config');
      expect(allowed.has(p)).toBe(true);
      const k = p.slice(path.length + 1);
      if (Object.hasOwn(leaves, k)) return leaves[k];
      throw missing(p);
    });
    await expect(voice.readCaptureConfig()).resolves.toStrictEqual({ enabled: false, provider: 'gemini',
      modelId: 'gemini-1', language: 'auto', maxSeconds: 300, microphoneId: '', shortcut: 'ControlRight', correct: true, correctionModelId: '' });
  });
  it('an incomplete batch success or rejected method is not a missing-path receipt', async () => {
    invoke.mockResolvedValueOnce({ [path + '.enabled']: true }).mockRejectedValueOnce({ kind: 'METHOD_NOT_FOUND', message: key });
    await expect(voice.readCaptureConfig()).rejects.toThrow(invalid);
    await expect(voice.readCaptureConfig()).rejects.toThrow('unsupported');
    expect(invoke.mock.calls.map(c => c[0])).toEqual(['get_configs', 'get_configs']);
  });
  it('requires the set_config receipt and exact leaf readback to confirm a preference or local provider', async () => {
    invoke.mockResolvedValueOnce(updated).mockResolvedValueOnce(false);
    await voice.writePreference('enabled', false, signal);
    expect(invoke.mock.calls[0]).toEqual(['set_config', { request: { path: path + '.enabled', value: false } }, { signal }]);
    wire('get_config', { path: path + '.enabled' }, read);
    invoke.mockResolvedValueOnce(updated).mockResolvedValueOnce('local');
    await voice.useLocalProvider(signal);
    expect(invoke.mock.calls[2]).toEqual(['set_config', { request: { path: path + '.provider', value: 'local' } }, { signal }]);
    wire('get_config', { path: path + '.provider' }, read);
    invoke.mockResolvedValueOnce({ success: true });
    await expect(voice.writePreference('enabled', false)).rejects.toThrow(invalid);
    invoke.mockResolvedValueOnce(updated).mockResolvedValueOnce('cloud');
    await expect(voice.useLocalProvider()).rejects.toThrow('not confirmed');
    invoke.mockResolvedValueOnce(updated).mockResolvedValueOnce(true);
    await expect(voice.writePreference('enabled', false)).rejects.toThrow('not confirmed');
  });
  it('does not allow a dynamic preference call to bypass the cloud-profile method', async () => {
    for (const k of ['cloud_api_key', 'cloud_base_url', 'cloud_model_id', 'provider', 'cloudBaseUrl', '__proto__', 'unknown.leaf']) {
      await expect(voice.writePreference(k as 'model_id', 'value')).rejects.toThrow();
    }
    await expect(voice.writePreference('max_recording_seconds', 301)).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });
});
