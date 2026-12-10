/** A destination is a pair, not "the current input" looked up after an await. */
export interface VoiceTarget {
  readonly sessionId: string;
  readonly draftKey: string;
}

export type VoiceIntent = 'draft' | 'submit';
export type VoicePhase = 'idle' | 'starting' | 'recording' | 'transcribing' | 'correcting' | 'submitting';

/** Only capture settings travel with a recording. Never retain a cloud key here. */
export type VoiceCaptureSettings = import('@/daemon-sdk/domains/desktop-surfaces/voice').VoiceCaptureConfig;

export interface VoiceClip {
  audioBase64: string;
  durationMs: number;
}

export interface VoiceRecording {
  finish(): Promise<VoiceClip>;
  cancel(): void;
}

export interface VoiceDictationPorts {
  record(options: {
    deviceId?: string;
    maxSeconds: number;
    signal: AbortSignal;
    onLevel: (rms: number) => void;
    onLimit: () => void;
    onError: (error: unknown) => void;
  }, settings: VoiceCaptureSettings): Promise<VoiceRecording>;
  transcribe(clip: VoiceClip, settings: VoiceCaptureSettings, signal: AbortSignal): Promise<string>;
  correct(raw: string, settings: VoiceCaptureSettings, signal: AbortSignal): Promise<string>;
}

export interface VoiceBinding {
  target: VoiceTarget;
  settings: VoiceCaptureSettings;
  /** Checked immediately before *each* asynchronous side effect and delivery. */
  accepts: (target: VoiceTarget) => boolean;
  /** Append atomically to this target's latest draft, not the draft at record-start. */
  onInsertDraft(target: VoiceTarget, text: string): void;
  /** An explicit, separate operation. Recheck normal composer send guards here. */
  onSubmit?: (target: VoiceTarget, text: string) => void | Promise<void>;
}

export interface VoiceSnapshot {
  phase: VoicePhase;
  startedAt?: number;
  message?: string;
  issue?: boolean;
  /** Kept only for review in the originating focused composer; never logged or persisted. */
  original?: string;
}

interface Run {
  target: VoiceTarget;
  settings: VoiceCaptureSettings;
  abort: AbortController;
  recording?: VoiceRecording;
  finishIntent?: VoiceIntent;
}

const IDLE: VoiceSnapshot = Object.freeze({ phase: 'idle' });
const MIN_CLIP_MS = 350;

function sameTarget(a?: VoiceTarget, b?: VoiceTarget) {
  return a?.sessionId === b?.sessionId && a?.draftKey === b?.draftKey;
}

/** Never echo provider or native exception bodies: they can contain user text or credentials. */
export function voiceFailureText(error: unknown): string {
  const e = error as { name?: string; code?: string; message?: string } | null;
  const tag = [e?.name, e?.code, e?.message].join(' ');
  if (/NotAllowed|SecurityError|permission/i.test(tag)) return '麦克风权限被拒绝。请在系统设置中允许 Flint 使用麦克风。';
  if (/NotFound|Overconstrained|no-device/i.test(tag)) return '所选麦克风不可用，请重新选择输入设备。';
  if (/NotReadable|device-busy/i.test(tag)) return '无法打开麦克风，请检查设备是否被占用。';
  if (/interrupted|device-ended/i.test(tag)) return '麦克风已断开，本次听写已取消。';
  if (/not-ready|unknown-provider/i.test(tag)) return '语音引擎未就绪，请在语音设置中检查模型或云端配置。';
  if (/invalid-audio|too-large|too-long|limit|exceeds/i.test(tag)) return '录音格式或大小超出限制，请分段重录。';
  if (/timeout|timed out/i.test(tag)) return '语音服务未及时响应。未自动重试，也未发送消息。';
  if (/unavailable|unsupported/i.test(tag)) return '当前设备无法采集音频，请检查麦克风和桌面宿主。';
  return '听写未完成。请检查输入设备和语音服务后重试。';
}

const SILENCE = Array<number>(24).fill(0);

/** Live samples, not a decorative looping animation. Subscribed only by the meter. */
export class VoiceLevels {
  private history: readonly number[] = SILENCE;
  private listeners = new Set<() => void>();
  private nextSample = 0;
  get = () => this.history;
  audible = () => this.history.slice(-4).some(v => v > 0.006);
  listen = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  push(rms: number, now = performance.now()) {
    if (now < this.nextSample || !Number.isFinite(rms)) return;
    this.nextSample = now + 65;
    const sample = Math.min(1, Math.max(0, rms));
    if (this.history.every(v => v === sample)) return;
    this.history = [...this.history.slice(1), sample];
    for (const listener of this.listeners) listener();
  }
  reset() {
    this.nextSample = 0;
    if (this.history === SILENCE) return;
    this.history = SILENCE;
    for (const listener of this.listeners) listener();
  }
}

/** A single-flight transaction from permission request through delivery.
 * Object identity also defeats A → B → A, blur → focus, and cancelled RPCs
 * which can still return from the host. There is no autonomous send or retry.
 */
export class VoiceDictation {
  readonly levels = new VoiceLevels();
  private run: Run | null = null;
  private binding: VoiceBinding | null = null;
  private view: VoiceSnapshot = IDLE;
  private listeners = new Set<() => void>();

  constructor(private readonly ports: VoiceDictationPorts) {}
  getSnapshot = () => this.view;
  listen = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  private publish(next: VoiceSnapshot) {
    if (this.view === next) return;
    this.view = next;
    for (const listener of this.listeners) listener();
  }

  bind(binding: VoiceBinding | null) {
    if (!binding?.settings.enabled || !sameTarget(this.binding?.target, binding.target)) this.cancel();
    this.binding = binding;
  }

  cancel = () => {
    const run = this.run;
    this.run = null; // invalidate before abort callbacks or late permission resolutions
    run?.abort.abort();
    run?.recording?.cancel();
    this.levels.reset();
    this.publish(IDLE);
  };

  private current(run: Run) {
    if (this.run !== run) return false;
    const b = this.binding;
    if (!b?.settings.enabled || !sameTarget(b.target, run.target) || !b.accepts(run.target)) {
      this.cancel();
      return false;
    }
    return true;
  }

  private fail(run: Run, error: unknown) {
    if (!this.current(run)) return;
    this.cancel();
    this.publish({ phase: 'idle', issue: true, message: voiceFailureText(error) });
  }

  canToggle = () => {
    const b = this.binding;
    return !!b?.settings.enabled && !!b.target.sessionId.trim() && !!b.target.draftKey.trim() &&
      (this.view.phase === 'idle' || this.view.phase === 'starting' || this.view.phase === 'recording') && b.accepts(b.target);
  };

  start = async () => {
    const b = this.binding;
    if (this.run || !b?.settings.enabled || !b.target.sessionId.trim() || !b.target.draftKey.trim() || !b.accepts(b.target)) return;
    const run: Run = { target: { ...b.target }, settings: { ...b.settings }, abort: new AbortController() };
    this.run = run;
    this.publish({ phase: 'starting' });
    try {
      const recording = await this.ports.record({
        deviceId: run.settings.microphoneId || undefined,
        maxSeconds: run.settings.maxSeconds,
        signal: run.abort.signal,
        onLevel: rms => { if (this.run === run) this.levels.push(rms); },
        // Hitting the time limit NEVER grants permission to send a message.
        onLimit: () => { if (this.run === run) void this.finish('draft'); },
        onError: error => this.fail(run, error),
      }, run.settings);
      if (!this.current(run)) { recording.cancel(); return; }
      run.recording = recording;
      this.publish({ phase: 'recording', startedAt: Date.now() });
      if (run.finishIntent) await this.finish(run.finishIntent);
    } catch (error) { this.fail(run, error); }
  };

  finish = async (intent: VoiceIntent = 'draft') => {
    const run = this.run;
    if (!run || !this.current(run)) return;
    if (this.view.phase === 'starting') { run.finishIntent ??= intent; return; }
    if (this.view.phase !== 'recording' || !run.recording) return;
    this.publish({ phase: 'transcribing' });
    try {
      const clip = await run.recording.finish();
      if (!this.current(run)) return;
      run.recording = undefined; // finish() has already released its capture resources
      if (!clip.audioBase64 || clip.durationMs < MIN_CLIP_MS) {
        this.complete(run, { message: '录音太短，请至少说半秒后再完成。' });
        return;
      }
      const heard = (await this.ports.transcribe(clip, run.settings, run.abort.signal)).trim();
      if (!this.current(run)) return;
      if (!heard) { this.complete(run, { message: '没有识别到语音，草稿未修改。' }); return; }
      let text = heard;
      let correctionFailed = false;
      if (run.settings.correct && run.settings.provider !== 'gemini') {
        this.publish({ phase: 'correcting' });
        try {
          const corrected = (await this.ports.correct(heard, run.settings, run.abort.signal)).trim();
          if (corrected) text = corrected;
          else correctionFailed = true;
        } catch { correctionFailed = true; }
      }
      if (!this.current(run)) return;
      const sink = this.binding!;
      if (intent === 'submit' && sink.onSubmit && !correctionFailed) {
        this.publish({ phase: 'submitting' });
        try {
          await sink.onSubmit(run.target, text);
        } catch {
          // A missing ACK is not permission to submit twice.
          if (this.current(run)) {
            this.binding!.onInsertDraft(run.target, text);
            this.complete(run, { issue: true, message: '未能确认提交。听写已保留在草稿中，请检查会话后再发送。' });
          }
          return;
        }
        this.complete(run, { message: '听写已提交。' });
      } else {
        sink.onInsertDraft(run.target, text);
        this.complete(run, {
          message: correctionFailed ? '纠错未完成，原始转写已保留在草稿中，未发送。'
            : intent === 'submit' ? '当前不能提交，听写已插入草稿。'
            : text === heard ? '听写已插入草稿。' : '纠错后的听写已插入草稿。',
          original: text !== heard ? heard : undefined,
        });
      }
    } catch (error) { this.fail(run, error); }
  };

  private complete(run: Run, feedback: Omit<VoiceSnapshot, 'phase'>) {
    if (!this.current(run)) return;
    this.run = null;
    this.levels.reset();
    this.publish({ phase: 'idle', ...feedback });
  }

  toggle = (intent: VoiceIntent = 'draft') => {
    if (!this.run) void this.start();
    else void this.finish(intent);
  };
}
