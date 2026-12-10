import type { ReactNode } from 'react';

export function PanelHeading({ index, label, title, aside }:
  { index: string; label: string; title: string; aside?: ReactNode }) {
  return (
    <header className="mb-4 flex flex-wrap items-end justify-between gap-x-3 gap-y-1.5">
      <div>
        <div className="home-eyebrow mb-1"><span>{index}</span> / {label}</div>
        <h2 className="text-base font-semibold tracking-tight">{title}</h2>
      </div>
      {aside && <span className="text-meta text-text-muted">{aside}</span>}
    </header>
  );
}
