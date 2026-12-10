import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { canUseDesktopVoice, voiceDomain, type VoiceDomain, type VoiceInputConfig } from '@/domains/desktop-surfaces/voice/settings';
import { ErrorCard } from '@/ui/feedback';
import { Button, Input, NativeSelect, Switch } from '@/ui/primitives';
import { SettingsCloud } from './SettingsCloud';
import { SettingsMicrophone } from './SettingsMicrophone';
import { SettingsModels } from './SettingsModels';
import { SettingsShortcut } from './SettingsShortcut';
import { SettingsVocabulary } from './SettingsVocabulary';

export interface VoiceSettingsPanelProps { workspacePath?: string; sdk?: VoiceDomain }
type Preference = Parameters<VoiceDomain['writePreference']>[0];
type Save = <K extends Preference>(key: K, value: VoiceInputConfig[K]) => void;
type Feedback = { error: boolean; text: string };
const preferenceLabels: Record<Preference, string> = {
  enabled: '语音输入', default_language: '默认识别语言', max_recording_seconds: '最长录音时长',
  correction_enabled: '术语纠错', correction_model_id: '纠错模型', model_id: '本地识别模型',
  download_source: '下载来源', microphone_device_id: '输入设备', shortcut_code: '听写快捷键',
};
const languages: Record<string, string> = { auto: '自动检测', zh: '中文', en: 'English', ja: '日本語', ko: '한국어', yue: '粤语' };

function useVoiceConfig(sdk: VoiceDomain) {
  const [snapshot, setSnapshot] = useState<{ sdk: VoiceDomain; config: VoiceInputConfig } | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [busy, setBusy] = useState(false);
  const [watchFailed, setWatchFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const session = useRef<{ refresh(): void; save: Save } | null>(null);
  const refreshConfig = useCallback(() => session.current?.refresh(), []);
  const retry = () => setAttempt(n => n + 1);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let version = 0, writing = false, invalidated = false;
    setSnapshot(null);
    setWatchFailed(false);
    setBusy(false);
    setFeedback(null);

    async function read() {
      const id = ++version;
      try {
        const config = await sdk.readConfig(signal);
        if (signal.aborted || id !== version || (writing && invalidated)) return;
        setSnapshot({ sdk, config });
        return config;
      } catch {
        if (signal.aborted || id !== version || (writing && invalidated)) return;
        setSnapshot(null);
        setFeedback({ error: true, text: '无法读取当前语音配置。请检查桌面服务后重试。' });
      }
    }
    function refresh() {
      if (signal.aborted) return;
      if (writing) { invalidated = true; return; }
      setFeedback(null);
      void read();
    }
    async function save<K extends Preference>(key: K, value: VoiceInputConfig[K]) {
      if (writing || signal.aborted || !canUseDesktopVoice()) return;
      writing = true;
      ++version;
      setBusy(true);
      setFeedback({ error: false, text: '正在写入并核对配置…' });
      let accepted = true;
      try { await sdk.writePreference(key, value, signal); }
      catch { accepted = false; }
      if (signal.aborted) return;
      // A rejected write may still have reached the daemon. Recover the real
      // state either way; an event arriving during the read invalidates it.
      let actual: VoiceInputConfig | undefined;
      do { invalidated = false; actual = await read(); } while (invalidated && !signal.aborted);
      if (signal.aborted) return;
      if (actual) {
        const confirmed = accepted && actual[key] === value;
        setFeedback(confirmed ? { error: false, text: '已回读确认：' + preferenceLabels[key] + '。' }
          : { error: true, text: preferenceLabels[key] + '更改未获确认，当前显示服务回读的配置。' });
      }
      writing = false;
      setBusy(false);
    }
    session.current = { refresh, save };
    let off: (() => void) | undefined;
    try { off = sdk.onConfigChanged(refresh); }
    catch { setWatchFailed(true); }
    refresh();
    return () => { controller.abort(); session.current = null; off?.(); };
  }, [sdk, attempt]);

  const save: Save = (key, value) => session.current?.save(key, value);
  return { config: snapshot?.sdk === sdk ? snapshot.config : null, feedback, busy, watchFailed, refreshConfig, retry, save };
}

/** A text/number draft is never presented as a confirmed setting. */
function EditablePreference({ label, value, seconds, disabled, onSave }: {
  label: string; value: string; seconds?: boolean; disabled: boolean; onSave(value: string): void;
}) {
  const [draft, setDraft] = useState(value);
  const hint = useId();
  const valid = !seconds || (/^\d+$/.test(draft) && Number(draft) >= 10 && Number(draft) <= 300);
  return <div data-slot="voice-preference-editor" className="grid gap-1">
    <label className="grid gap-1 text-sm">{label}
      <Input type={seconds ? 'number' : 'text'} min={seconds ? 10 : undefined} max={seconds ? 300 : undefined}
        step={seconds ? 1 : undefined} value={draft} disabled={disabled} invalid={!valid}
        aria-describedby={hint} onChange={e => setDraft(e.currentTarget.value)} />
    </label>
    <div className="flex flex-wrap items-center gap-2">
      <span id={hint} className="break-all text-xs text-text-muted">当前配置：{value || '跟随默认模型'}
        {seconds && ' 秒（可设为 10–300 秒的整数）'}</span>
      <Button size="sm" disabled={disabled || !valid || draft.trim() === value}
        aria-label={'保存' + label} onClick={() => onSave(draft.trim())}>保存</Button>
    </div>
  </div>;
}

function MainWindowSettings({ sdk, workspacePath }: { sdk: VoiceDomain; workspacePath?: string }) {
  const { config, feedback, busy, watchFailed, refreshConfig, retry, save } = useVoiceConfig(sdk);
  const heading = useId();
  return <section data-slot="voice-settings-panel" aria-labelledby={heading} className="min-w-0 space-y-4 text-text">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id={heading} className="text-base font-semibold">语音输入</h2>
      {config && <Button size="sm" disabled={busy} onClick={refreshConfig}>重读配置</Button>}
    </div>
    {!config ? feedback?.error ? <ErrorCard title={feedback.text} action={<Button size="sm" onClick={retry}>重试</Button>} />
      : <p role="status" className="text-sm text-text-muted">正在读取语音配置…</p> : <>
      {watchFailed && <p role="alert" className="text-sm text-danger">无法订阅配置变更，请手动重读配置。</p>}
      <div data-slot="voice-settings-preferences" aria-busy={busy} className="grid gap-4">
        <label className="flex items-center justify-between gap-2 text-sm">启用语音输入
          <Switch ariaLabel="启用语音输入" checked={config.enabled} disabled={busy}
            onCheckedChange={v => save('enabled', v)} />
        </label>
        <label className="grid gap-1 text-sm">默认识别语言
          <NativeSelect value={config.default_language} disabled={busy} onChange={e => save('default_language', e.currentTarget.value)}>
            {!Object.hasOwn(languages, config.default_language) &&
              <option value={config.default_language}>{config.default_language || '未指定'}</option>}
            {Object.entries(languages).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </NativeSelect>
        </label>
        <EditablePreference key={'seconds:' + config.max_recording_seconds} label="最长录音时长（秒）" seconds
          value={String(config.max_recording_seconds)} disabled={busy} onSave={v => save('max_recording_seconds', Number(v))} />
        <label className="flex items-center justify-between gap-2 text-sm">启用术语纠错
          <Switch ariaLabel="启用术语纠错" checked={config.correction_enabled} disabled={busy}
            onCheckedChange={v => save('correction_enabled', v)} />
        </label>
        <EditablePreference key={'correction:' + config.correction_model_id} label="纠错模型 ID" value={config.correction_model_id}
          disabled={busy || !config.correction_enabled} onSave={v => save('correction_model_id', v)} />
        <SettingsMicrophone value={config.microphone_device_id} disabled={busy} onChange={v => save('microphone_device_id', v)} />
        <SettingsShortcut value={config.shortcut_code} disabled={busy} onChange={v => save('shortcut_code', v)} />
        {feedback && <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'text-sm text-danger' : 'text-sm text-text-muted'}>
          {feedback.text}
        </p>}
      </div>
      <SettingsModels sdk={sdk} config={config} disabled={busy} onModelChange={v => save('model_id', v)}
        onSourceChange={v => save('download_source', v)} />
      <SettingsCloud sdk={sdk} config={config} onSaved={refreshConfig} />
      <SettingsVocabulary sdk={sdk} workspacePath={workspacePath} />
    </>}
  </section>;
}

/** Verify the surface before mounting anything that reads settings, listens
 * for progress or enumerates microphones. Injecting an SDK is not authority. */
export function VoiceSettingsPanel({ workspacePath, sdk = voiceDomain }: VoiceSettingsPanelProps = {}) {
  if (!canUseDesktopVoice()) return <ErrorCard title="语音设置仅可在已验证的桌面主窗口中使用。" />;
  return <MainWindowSettings sdk={sdk} workspacePath={workspacePath} />;
}
