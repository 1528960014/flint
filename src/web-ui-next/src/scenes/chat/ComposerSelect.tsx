import { NativeSelect } from '@/ui';
import type { Choice } from '@/domains/chat-engine/composerControls';

export function ComposerSelect({ label, value, options, onChange, disabled }: {
  label: string; value: string; options: readonly Choice[]; onChange: (value: string) => void; disabled?: boolean;
}) {
  return <label className="inline-flex min-w-0 items-center gap-1 rounded-lg border border-border bg-surface px-2 py-1 text-[11px] text-text-muted">
    <span className="shrink-0">{label}</span>
    <NativeSelect aria-label={label} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}
      className="max-w-40 min-w-0 text-xs">
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </NativeSelect>
  </label>;
}
