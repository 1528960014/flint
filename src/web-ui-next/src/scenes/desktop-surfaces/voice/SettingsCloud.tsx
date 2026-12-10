import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  isVoiceCloudEndpoint, type VoiceCloudProfile, type VoiceDomain, type VoiceInputConfig, type VoiceProvider,
} from '@/domains/desktop-surfaces/voice/settings';
import { Button, Input, NativeSelect } from '@/ui/primitives';

export interface SettingsCloudProps {
  sdk: VoiceDomain;
  config: VoiceInputConfig;
  onSaved: () => void;
}

type Profile = { provider: VoiceProvider; baseUrl: string; modelId: string; hasKey: boolean };
type Notice = { text: string; error?: boolean; field?: 'url' | 'model' | 'key' };
const labels = { local: '本地识别', cloud: '云端（OpenAI 兼容）', gemini: 'Google Gemini' };
const defaults = {
  cloud: { baseUrl: 'https://api.siliconflow.cn/v1', modelId: 'FunAudioLLM/SenseVoiceSmall' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com', modelId: 'gemini-flash-lite-latest' },
};
const endpoint = (value: string) => value.trim().replace(/\/+$/, '');
function snapshot(c: Pick<VoiceInputConfig, 'provider' | 'cloud_base_url' | 'cloud_model_id' | 'hasCloudApiKey'>): Profile {
  return { provider: c.provider, baseUrl: isVoiceCloudEndpoint(c.cloud_base_url) ? endpoint(c.cloud_base_url) : '',
    modelId: c.cloud_model_id, hasKey: c.hasCloudApiKey };
}
function same(a: Profile, b: Profile) {
  return a.provider === b.provider && a.baseUrl === b.baseUrl && a.modelId === b.modelId && a.hasKey === b.hasKey;
}

export function SettingsCloud({ sdk, config, onSaved }: SettingsCloudProps) {
  const { provider, cloud_base_url, cloud_model_id, hasCloudApiKey } = config;
  const incoming = useMemo(() => snapshot({ provider, cloud_base_url, cloud_model_id, hasCloudApiKey }),
    [provider, cloud_base_url, cloud_model_id, hasCloudApiKey]);
  const [applied, setApplied] = useState(incoming);
  const [draft, setDraft] = useState(incoming);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const secret = useRef<HTMLInputElement>(null);
  const receipt = useRef<Profile | null>(null);
  const flight = useRef<{ controller: AbortController; expected?: Profile } | null>(null);
  const noticeId = useId();

  useLayoutEffect(() => () => {
    flight.current?.controller.abort();
    flight.current = null;
    receipt.current = null;
  }, [sdk]);

  useLayoutEffect(() => {
    // The panel may publish our own write before or after its readback. Neither
    // echo should cancel verification, erase the success message or clobber later edits.
    if ((receipt.current && same(receipt.current, incoming)) ||
        (flight.current?.expected && same(flight.current.expected, incoming))) return;
    const interruptedSave = !!flight.current?.expected;
    flight.current?.controller.abort();
    flight.current = null;
    receipt.current = null;
    if (secret.current) secret.current.value = '';
    setApplied(incoming);
    setDraft(incoming);
    setBusy(null);
    setNotice(interruptedSave ? { error: true, text: '配置已更新，本次保存未获确认。当前显示重新读回的设置。' } : null);
  }, [sdk, incoming]);

  const canKeepKey = applied.hasKey && endpoint(draft.baseUrl) === applied.baseUrl &&
    (draft.provider === applied.provider || applied.provider === 'local');
  function changeProvider(next: string) {
    if (next !== 'local' && next !== 'cloud' && next !== 'gemini') return;
    if (secret.current) secret.current.value = '';
    const profile = next === 'local' || next === applied.provider || (next === 'cloud' && applied.provider === 'local')
      ? applied : defaults[next];
    setDraft({ ...applied, ...profile, provider: next });
    setNotice(null);
  }

  async function run(action: 'test' | 'save') {
    if (flight.current) return;
    const target = { ...draft, baseUrl: endpoint(draft.baseUrl), modelId: draft.modelId.trim() };
    let profile: VoiceCloudProfile | undefined;
    if (target.provider !== 'local') {
      if (!isVoiceCloudEndpoint(target.baseUrl)) {
        setNotice({ error: true, field: 'url', text: '请输入不含凭据、查询参数或片段的 HTTPS 地址；本机回环地址可用 HTTP。' });
        return;
      }
      if (!target.modelId) {
        setNotice({ error: true, field: 'model', text: '请输入云端模型 ID。' });
        return;
      }
      const key = secret.current?.value.trim();
      if (!key && !canKeepKey) {
        setNotice({ error: true, field: 'key', text: '请为此端点输入 API Key，不会沿用其他端点的密钥。' });
        return;
      }
      target.hasKey = true;
      profile = { provider: target.provider, baseUrl: target.baseUrl, modelId: target.modelId,
        ...(key ? { apiKey: key } : {}) };
    }
    const controller = new AbortController();
    const { signal } = controller;
    flight.current = { controller, expected: action === 'save' ? target : undefined };
    setBusy(action);
    setNotice(null);
    try {
      if (action === 'test') {
        if (!profile) return;
        const result = await sdk.testCloud(profile, signal);
        if (!signal.aborted) setNotice(!result.success ? { error: true, text: '连接测试未通过，请检查端点、模型和密钥。' }
          : { text: result.reachableOnly ? '端点可达；尚未验证密钥或语音识别能力。' : '连接测试通过；未发送音频，也未应用设置。' });
        return;
      }
      // saveCloudProfile returns the SDK's verified, secret-free readback.
      let verified: Profile;
      if (profile) {
        verified = snapshot(await sdk.saveCloudProfile(profile, signal));
      } else {
        await sdk.useLocalProvider(signal);
        if (signal.aborted) return;
        verified = snapshot(await sdk.readConfig(signal));
      }
      if (signal.aborted) return;
      receipt.current = verified;
      setApplied(verified);
      setDraft(verified);
      if (secret.current) secret.current.value = '';
      if (verified.provider !== target.provider || (profile && !same(target, verified))) {
        setNotice({ error: true, text: '读回的设置与所选配置不符，未确认保存。当前显示读回值。' });
        return;
      }
      setNotice({ text: '已保存并读回确认：' + labels[verified.provider] + '。' });
    } catch {
      if (!signal.aborted) setNotice({ error: true, text: action === 'test'
        ? '未能测试连接，请检查端点、模型和密钥后重试。' : '未能确认设置已保存，请检查配置后重试。' });
      return;
    } finally {
      if (flight.current?.controller === controller) { flight.current = null; setBusy(null); }
    }
    onSaved();
  }
  const describedBy = (field: Notice['field']) => notice?.field === field ? noticeId : undefined;
  return <section data-slot="voice-settings-cloud" className="grid min-w-0 gap-3" aria-label="识别服务">
    <h3 className="text-base font-semibold">识别服务</h3>
    <label className="grid gap-1 text-sm">识别方式
      <NativeSelect value={draft.provider} disabled={!!busy} onChange={e => changeProvider(e.currentTarget.value)}>
        <option value="local">{labels.local}</option><option value="cloud">{labels.cloud}</option><option value="gemini">{labels.gemini}</option>
      </NativeSelect>
    </label>
    {draft.provider !== 'local' && <>
      <label className="grid gap-1 text-sm">服务地址（Base URL）
        <Input type="url" autoComplete="off" spellCheck={false} value={draft.baseUrl} disabled={!!busy}
          invalid={notice?.field === 'url'} aria-describedby={describedBy('url')} onChange={e => {
            if (secret.current) secret.current.value = '';
            setDraft({ ...draft, baseUrl: e.currentTarget.value }); setNotice(null);
          }} />
      </label>
      <label className="grid gap-1 text-sm">云端模型 ID
        <Input value={draft.modelId} disabled={!!busy} spellCheck={false} invalid={notice?.field === 'model'}
          aria-describedby={describedBy('model')} onChange={e => { setDraft({ ...draft, modelId: e.currentTarget.value }); setNotice(null); }} />
      </label>
      <label className="grid gap-1 text-sm">API Key
        <Input ref={secret} type="password" autoComplete="new-password" disabled={!!busy} spellCheck={false}
          placeholder={canKeepKey ? '留空以保留此端点已保存的密钥' : '输入此端点的密钥'}
          invalid={notice?.field === 'key'} aria-describedby={describedBy('key')} onChange={() => setNotice(null)} />
      </label>
      <p className="text-xs text-text-muted">测试只检查连接，不会发送音频。应用后，听写音频将发送至此端点。</p>
    </>}
    <div className="flex flex-wrap items-center gap-2">
      {draft.provider !== 'local' && <Button size="sm" disabled={!!busy} onClick={() => void run('test')}>
        {busy === 'test' ? '正在测试…' : '测试连接'}
      </Button>}
      <Button size="sm" variant="primary" disabled={!!busy} onClick={() => void run('save')}>
        {busy === 'save' ? '正在保存…' : '应用识别设置'}
      </Button>
      <span className="text-xs text-text-muted">上次确认：{labels[applied.provider]}</span>
    </div>
    {notice && <p id={noticeId} role={notice.error ? 'alert' : 'status'}
      className={notice.error ? 'text-xs text-danger' : 'text-xs text-text-muted'}>{notice.text}</p>}
  </section>;
}
