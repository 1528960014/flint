import { memo, useLayoutEffect, useRef } from 'react';
import { Crosshair, Link2, Plus } from 'lucide-react';
import { Badge, Card, cn } from '@/ui';
import { canUseUpstream, statusLabel, statusTone } from './missionPresentation';
import type { DagNodeLayout } from './types';
import './dagMotion.css';

const port = 'absolute z-10 grid size-6 place-items-center rounded-full border-[length:var(--flint-hairline)] border-control-edge bg-surface-elevated text-text shadow-control transition-colors hover:border-accent focus-visible:outline-accent cursor-crosshair';
export const DagCard = memo(function DagCard({ node: n, draft, selected, linking, busy, added }: {
  node: DagNodeLayout; draft: boolean; selected: boolean; linking: boolean; busy: boolean; added: boolean;
}) {
  const previous = useRef(n.status);
  const was = previous.current;
  useLayoutEffect(() => { previous.current = n.status; }, [n.status]);
  return <div data-card={n.id} className="absolute" style={{ left: n.x, top: n.y, width: n.width, height: n.height }}>
    <Card render={<button type="button" />} variant="outlined" data-dag-node={n.id}
      aria-pressed={selected} data-new={added || undefined}
      className={cn('flint-focus flex size-full flex-col justify-between px-3.5 py-2.5 text-left text-text transition-colors hover:border-control-hover focus-visible:outline-accent cursor-grab',
        selected ? 'border-accent bg-surface-elevated ring-1 ring-accent/35' : 'border-border')}>
      <span className="flex items-start justify-between gap-2">
        <span className="line-clamp-2 break-words text-xs font-semibold">{n.title}</span>
        <span className="relative shrink-0" key={n.status}>
          <Badge tone={statusTone[n.status]}>{statusLabel[n.status]}</Badge>
          {was !== n.status && <span data-slot="dag-previous-status" aria-hidden="true" className="pointer-events-none absolute end-0 top-0 hidden">
            <Badge tone={statusTone[was]}>{statusLabel[was]}</Badge>
          </span>}
        </span>
      </span>
      <span className="flex items-center justify-between gap-1 text-meta text-text-muted">
        <span className="truncate">{n.subtitle}</span><span className="shrink-0">{n.kind === 'draft' ? '蓝图' : n.kind === 'squad' ? '小队' : '单兵'}{n.artifactCount ? ' · ' + n.artifactCount + ' 产物' : ''}</span>
      </span>
    </Card>
    {draft && <button type="button" data-inlet aria-label={'设为下游：' + n.title} disabled={!linking || busy}
      className={cn(port, '-left-3 top-1/2 -mt-3')}><Crosshair size={11} /></button>}
    {(n.status === 'draft' || canUseUpstream(n.status)) && <button type="button" data-outlet
      aria-label={(draft ? '从此步骤连线：' : '接续派单：') + n.title} disabled={busy}
      className={cn(port, '-right-3 top-1/2 -mt-3')}>{draft ? <Link2 size={12} /> : <Plus size={12} />}</button>}
  </div>;
});
