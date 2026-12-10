import { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, RefreshCw } from 'lucide-react';
import { Button, NativeSelect } from '@/ui/primitives';

export interface SettingsMicrophoneProps { value: string; disabled: boolean; onChange(id: string): void }
type Device = { id: string; name: string };

/** Enumeration never opens the mic. Only the explicit permission action requests
 * audio, and its tracks are released even if permission resolves after unmount. */
export function SettingsMicrophone({ value, disabled, onChange }: SettingsMicrophoneProps) {
  const [devices, setDevices] = useState<Device[]>([]);
  const [error, setError] = useState('');
  const [authorizing, setAuthorizing] = useState(false);
  const enumeration = useRef<AbortController | null>(null);
  const access = useRef<AbortController | null>(null);
  const media = navigator.mediaDevices;

  const refresh = useCallback(async () => {
    enumeration.current?.abort();
    const request = enumeration.current = new AbortController();
    try {
      if (!media?.enumerateDevices) throw new Error();
      const all = await media.enumerateDevices();
      if (request.signal.aborted) return;
      setDevices(all.filter(item => item.kind === 'audioinput' && item.deviceId && item.deviceId !== 'default')
        .map((item, i) => ({ id: item.deviceId, name: item.label || '麦克风 ' + (i + 1) })));
      setError('');
    } catch {
      if (!request.signal.aborted) {
        setDevices([]);
        setError('未能读取输入设备。请检查麦克风权限或刷新设备列表。');
      }
    }
  }, [media]);

  useEffect(() => {
    void refresh();
    media?.addEventListener?.('devicechange', refresh);
    return () => {
      enumeration.current?.abort();
      access.current?.abort();
      media?.removeEventListener?.('devicechange', refresh);
    };
  }, [media, refresh]);

  async function authorize() {
    if (access.current || !media?.getUserMedia) return;
    const ctrl = access.current = new AbortController();
    setAuthorizing(true);
    let stream: MediaStream | undefined;
    const stopTracks = () => { stream?.getTracks().forEach(track => track.stop()); stream = undefined; };
    ctrl.signal.addEventListener('abort', stopTracks, { once: true });
    try {
      stream = await media.getUserMedia({ audio: true, video: false });
      if (!ctrl.signal.aborted) await refresh();
    } catch (e) {
      if (!ctrl.signal.aborted) setError(e instanceof DOMException && e.name === 'NotAllowedError'
        ? '麦克风访问被拒绝。请在系统隐私设置中允许 Flint 使用麦克风。'
        : '无法打开麦克风。请检查设备是否连接、是否被占用。');
    } finally {
      stopTracks();
      ctrl.signal.removeEventListener('abort', stopTracks);
      access.current = null;
      if (!ctrl.signal.aborted) setAuthorizing(false);
    }
  }

  return <div data-slot="voice-settings-microphone" className="grid gap-2">
    <label className="grid gap-1 text-sm">输入设备
      <NativeSelect value={value} disabled={disabled} onChange={e => onChange(e.currentTarget.value)}>
        <option value="">系统默认麦克风</option>
        {value && !devices.some(d => d.id === value) && <option value={value}>已选设备（当前未枚举到）</option>}
        {devices.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
      </NativeSelect>
    </label>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="ghost" disabled={!media?.enumerateDevices || authorizing} onClick={() => void refresh()}>
        <RefreshCw size={14} aria-hidden="true" />刷新设备
      </Button>
      <Button size="sm" disabled={disabled || !media?.getUserMedia || authorizing} onClick={() => void authorize()}>
        <Mic size={14} aria-hidden="true" />{authorizing ? '正在读取设备…' : '授权读取麦克风名称'}
      </Button>
    </div>
    <p className="text-xs text-text-muted">授权只用于读取本机设备名称，不保存或上传音频。</p>
    {error && <p role="alert" className="text-xs text-danger">{error}</p>}
  </div>;
}
