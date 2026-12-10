import { useSyncExternalStore } from 'react';
import { AudioLines, MicOff } from 'lucide-react';
import type { VoiceLevels } from '@/domains/desktop-surfaces/voice/dictation';

function reduced() {
  return document.documentElement.dataset.flintReducedMotion === 'reduce' ||
    !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}
function watchMotion(notify: () => void) {
  const media = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  media?.addEventListener('change', notify);
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-flint-reduced-motion'] });
  return () => { media?.removeEventListener('change', notify); observer.disconnect(); };
}

function LiveTrace({ levels }: VoiceWaveformProps) {
  const samples = useSyncExternalStore(levels.listen, levels.get, levels.get);
  return <svg data-slot="voice-live-trace" aria-hidden="true" viewBox="0 0 96 24" className="h-6 w-24 shrink-0 text-accent">
    {samples.map((level, i) => {
      const amplitude = 1 + Math.min(10, Math.sqrt(level) * 18);
      return <line key={i} x1={2 + i * 4} x2={2 + i * 4} y1={12 - amplitude} y2={12 + amplitude}
        stroke="currentColor" strokeWidth="2" strokeLinecap="round" />;
    })}
  </svg>;
}

export interface VoiceWaveformProps { levels: VoiceLevels }

export function VoiceWaveform({ levels }: VoiceWaveformProps) {
  const isReduced = useSyncExternalStore(watchMotion, reduced, () => true);
  const audible = useSyncExternalStore(levels.listen, levels.audible, () => false);
  const Icon = audible ? AudioLines : MicOff;
  return <span data-slot="voice-waveform" className="inline-flex min-w-0 items-center gap-2 text-xs text-text-muted">
    {isReduced ? <Icon aria-hidden="true" className="size-4 shrink-0" /> : <LiveTrace levels={levels} />}
    <span>{audible ? '检测到输入' : '未检测到声音'}</span>
  </span>;
}
