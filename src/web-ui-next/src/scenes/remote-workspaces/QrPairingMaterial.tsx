import { useEffect, useRef, useState } from 'react';
import { ClipboardCopy, Timer } from 'lucide-react';
import type { PairingMaterial } from '@/domains/remote-workspaces/pairing';
import { Badge, Button, Input } from '@/ui/primitives';

function DisplayCountdown({ until }: { until: number }) {
  const secondsLeft = () => Math.max(0, Math.ceil((until - Date.now()) / 1000));
  const [seconds, setSeconds] = useState(secondsLeft);
  useEffect(() => {
    let tick: ReturnType<typeof setTimeout>;
    const sync = () => {
      const ms = Math.max(0, until - Date.now());
      setSeconds(Math.ceil(ms / 1000));
      // Align to the deadline, including a host expiry between whole seconds.
      // The session itself removes the material at the final boundary.
      if (ms > 1000) tick = setTimeout(sync, ms % 1000 || 1000);
    };
    sync();
    return () => clearTimeout(tick);
  }, [until]);

  const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
  const ss = String(seconds % 60).padStart(2, '0');
  return <Badge icon={<Timer />} size="md" tone="neutral" role="timer" aria-label="本地展示剩余时间" aria-live="off">
    本地展示剩余 <span className="font-mono tabular-nums">{mm}:{ss}</span>
  </Badge>;
}

interface CopyFieldProps {
  label: string;
  read: () => string | null;
}

function CopyField({ label, read }: CopyFieldProps) {
  const [revealed, setRevealed] = useState<string | null>(null);
  const manual = revealed !== null;
  const [feedback, setFeedback] = useState('');
  const ticket = useRef(0);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => () => { ++ticket.current; }, []);
  useEffect(() => { if (manual) { field.current?.focus(); field.current?.select(); } }, [manual]);

  async function copy() {
    const text = read();
    if (!text) return;
    const current = ++ticket.current;
    try {
      await navigator.clipboard.writeText(text);
      if (ticket.current === current && read() === text) setFeedback('已复制。请仅发给预期的接收方。');
    } catch {
      if (ticket.current === current && read() === text) {
        setRevealed(text);
        setFeedback('无法写入剪贴板，请选中文本后手动复制。');
      }
    }
  }

  // Read at user action time, not at render time: the wall-clock deadline
  // still applies when Chromium has throttled the expiry timer.
  function show() {
    const text = read();
    if (text) setRevealed(text);
  }

  return <div data-slot="pairing-copy-field" className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" onClick={() => void copy()}><ClipboardCopy aria-hidden size={14} />复制{label}</Button>
      <Button size="sm" variant="ghost" aria-expanded={manual} onClick={() => {
        ++ticket.current; // a late clipboard denial must not undo an explicit hide
        if (manual) { setRevealed(null); setFeedback(''); }
        else show();
      }}>{manual ? '隐藏' : '手动复制'}{label}</Button>
    </div>
    {manual && <Input ref={field} aria-label={label} readOnly value={revealed ?? ''} spellCheck={false}
      autoComplete="off" dir="ltr" className="w-full font-mono" onFocus={e => e.currentTarget.select()}
      onCopy={e => { if (read() !== e.currentTarget.value) e.preventDefault(); }} />}
    {feedback && <p role="status" className="text-xs text-text-muted">{feedback}</p>}
  </div>;
}

export interface QrPairingMaterialProps {
  material: PairingMaterial & { displayUntil?: number };
  copyValue: (field: 'link' | 'code') => string | null;
}
export function QrPairingMaterial({ material, copyValue }: QrPairingMaterialProps) {
  const [imageFailed, setImageFailed] = useState(false);
  return <section data-slot="qr-pairing-material" aria-label="配对材料"
    className="grid gap-3 rounded-lg border border-border bg-surface p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">配对材料</h3>
      {material.displayUntil !== undefined && <DisplayCountdown until={material.displayUntil} />}
    </div>
    {material.kind === 'invite' && (material.image && !imageFailed
      ? <figure className="space-y-2">
          <img data-slot="pairing-qr-image" src={material.image} alt="用手机扫描的配对二维码"
            draggable={false} referrerPolicy="no-referrer" className="mx-auto aspect-square w-52 max-w-full"
            onError={() => setImageFailed(true)} />
          <figcaption className="text-sm text-text-muted">用自己的手机扫码，核对 Relay 和目标设备后再确认。</figcaption>
        </figure>
      : <p className="text-sm text-text-muted">没有可安全显示的二维码。请复制邀请链接，在手机上打开。</p>)}
    {material.kind === 'bot' && <CopyField label="配对码" read={() => copyValue('code')} />}
    {material.link && <CopyField label={material.kind === 'bot' ? '机器人链接' : material.kind === 'lan-address' ? '局域网地址' : '邀请链接'}
      read={() => copyValue('link')} />}
    <p className="text-xs text-text-muted">倒计时结束后，本窗口会隐藏材料并停止提供复制。线路不会因此停用，已复制的内容也不会被清除。</p>
  </section>;
}
