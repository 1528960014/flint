import { act, StrictMode, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VoiceCaptureSettings, VoiceDictationPorts } from '@/domains/desktop-surfaces/voice/dictation';
import { VoiceComposerSlot, type VoiceComposerSlotProps } from './VoiceComposerSlot';

const ports = vi.hoisted(() => ({
  record: vi.fn<VoiceDictationPorts['record']>(),
  transcribe: vi.fn<VoiceDictationPorts['transcribe']>(),
  correct: vi.fn<VoiceDictationPorts['correct']>(),
}));
vi.mock('@/domains/desktop-surfaces/voice/voiceRuntime', () => ({
  desktopVoicePorts: ports, canCaptureDesktopVoice: () => true,
  readCapturePreferences: vi.fn(), watchVoiceConfiguration: () => () => {},
}));

const config: VoiceCaptureSettings = { enabled: true, correct: false, correctionModelId: '', provider: 'local',
  maxSeconds: 10, modelId: 'fixture', microphoneId: '', language: 'auto', shortcut: 'ControlRight' };

function Harness(props: VoiceComposerSlotProps) {
  const composer = useRef<HTMLDivElement>(null);
  return <><div ref={composer}><textarea aria-label="Draft" /><VoiceComposerSlot {...props} composerRef={composer} /></div>
    <input aria-label="Other input" /></>;
}

let root: Root, container: HTMLDivElement;
const insert = vi.fn(), send = vi.fn();
const rec = { finish: vi.fn(async () => ({ audioBase64: 'fixture', durationMs: 1000 })), cancel: vi.fn() };
async function show(draftKey = '1') {
  await act(async () => root.render(<StrictMode><Harness target={{ sessionId: 'one', draftKey }} settings={config}
    onInsertDraft={insert} onSubmit={send} /></StrictMode>));
}
function click(name: string) {
  const b = [...container.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === name);
  expect(b, name).toBeTruthy();
  return act(async () => { b!.click(); });
}
async function rightCtrl() {
  const input = container.querySelector('textarea')!;
  await act(async () => {
    input.focus();
    for (const type of ['keydown', 'keyup']) input.dispatchEvent(new KeyboardEvent(type, {
      code: 'ControlRight', key: 'Control', ctrlKey: type === 'keydown', bubbles: true, cancelable: true,
    }));
  });
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  ports.record.mockResolvedValue(rec);
  ports.transcribe.mockResolvedValue('dictated');
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete document.documentElement.dataset.flintReducedMotion;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('composer lifecycle', () => {
  it.each(['draft switch', 'window blur', 'other input'] as const)('discards late explicit sends on %s', async kind => {
    let done!: (text: string) => void;
    ports.transcribe.mockReturnValueOnce(new Promise(resolve => { done = resolve; }));
    await show();
    await click('开始语音听写');
    await click('完成并发送');
    expect(ports.transcribe).toHaveBeenCalledOnce();
    if (kind === 'draft switch') await show('2');
    if (kind === 'window blur') await act(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')); });
    if (kind === 'other input') await act(() => { container.querySelector('input')!.focus(); });
    await act(async () => done('late'));
    expect(insert).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(ports.record.mock.calls[0]![0].signal.aborted).toBe(true);
  });

  it('registers one window gesture in StrictMode and uses draft-only by default', async () => {
    await show();
    await rightCtrl(); await rightCtrl();
    expect(ports.record).toHaveBeenCalledOnce();
    expect(insert).toHaveBeenCalledExactlyOnceWith({ sessionId: 'one', draftKey: '1' }, 'dictated');
    expect(send).not.toHaveBeenCalled();
  });

  it('finishes a recording on the second modifier keydown, without waiting for release or starting again', async () => {
    await show();
    await rightCtrl();
    const input = container.querySelector('textarea')!;
    const press = (type: 'keydown' | 'keyup', repeat = false) => act(async () => {
      input.dispatchEvent(new KeyboardEvent(type, {
        code: 'ControlRight', key: 'Control', ctrlKey: type === 'keydown', repeat, bubbles: true,
      }));
    });
    await press('keydown');
    expect(insert).toHaveBeenCalledExactlyOnceWith({ sessionId: 'one', draftKey: '1' }, 'dictated');
    await press('keydown', true);
    await press('keyup');
    expect(ports.record).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not claim a shortcut in another input when mounted without a composer ref', async () => {
    await act(async () => root.render(<><textarea aria-label="Unrelated draft" />
      <VoiceComposerSlot target={{ sessionId: 'one', draftKey: '1' }} settings={config} onInsertDraft={insert} /></>));
    await rightCtrl();
    expect(ports.record).not.toHaveBeenCalled();
    await act(async () => { container.querySelector('button')!.focus(); });
    await click('开始语音听写');
    expect(ports.record).toHaveBeenCalledOnce();
  });

  it('cancels a mounted live recorder, and an outstanding permission request on unmount', async () => {
    await show(); await click('开始语音听写'); await click('取消');
    expect(rec.cancel).toHaveBeenCalledOnce();
    let open!: (handle: typeof rec) => void;
    ports.record.mockReturnValueOnce(new Promise(resolve => { open = resolve; }));
    await click('开始语音听写');
    await act(async () => root.render(null));
    await act(async () => open(rec));
    expect(rec.cancel).toHaveBeenCalledTimes(2);
    expect(ports.transcribe).not.toHaveBeenCalled();
  });

  it.each(['application', 'system'])('keeps a static, readable signal with %s reduced motion', async mode => {
    if (mode === 'application') document.documentElement.dataset.flintReducedMotion = 'reduce';
    vi.stubGlobal('matchMedia', () => ({ matches: mode === 'system', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    await show(); await click('开始语音听写');
    expect(container.querySelector('[data-slot="voice-live-trace"]')).toBeNull();
    expect(container.textContent).toContain('未检测到声音');
    await act(() => ports.record.mock.calls[0]![0].onLevel(0.6));
    expect(container.textContent).toContain('检测到输入');
    await click('取消');
    expect(container.querySelector('[data-slot="voice-waveform"]')).toBeNull();
  });

  it('shows sampled input rather than a synthetic activity animation', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    await show(); await click('开始语音听写');
    const bars = container.querySelectorAll('[data-slot="voice-live-trace"] line');
    const quiet = bars[bars.length - 1]?.getAttribute('y1');
    await act(() => ports.record.mock.calls[0]![0].onLevel(0.6));
    expect(bars[bars.length - 1]?.getAttribute('y1')).not.toBe(quiet);
  });
});
