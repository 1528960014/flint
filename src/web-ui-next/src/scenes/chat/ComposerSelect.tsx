import { NativeSelect } from '@/ui';
import type { Choice } from '@/domains/chat-engine/composerControls';

export function ComposerSelect({ label, shortLabel, value, options, onChange, disabled }: {
  label: string; shortLabel?: string; value: string; options: readonly Choice[]; onChange: (value: string) => void; disabled?: boolean;
}) {
  const visibleLabel = shortLabel === undefined ? label : shortLabel;
  return <label title={label} className="inline-flex min-w-0 items-center gap-1 rounded-lg bg-hover-wash px-1.5 py-0.5 text-meta text-text-muted transition-colors hover:bg-hover">
    {visibleLabel ? <span className="shrink-0">{visibleLabel}</span> : null}
    <NativeSelect aria-label={label} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}
      className="h-6 max-w-36 min-w-0 border-0 bg-transparent px-0.5 text-xs font-medium text-text shadow-none focus:ring-0">
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </NativeSelect>
  </label>;
}
