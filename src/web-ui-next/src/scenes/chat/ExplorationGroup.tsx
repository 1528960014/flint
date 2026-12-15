import { ScanSearch } from 'lucide-react';
import { useFinishDisclosure } from './useFinishDisclosure';
import { TextShimmer } from '@/ui/motion';
import { AnimatedCollapsible, Collapsible, CollapsibleTrigger, cn } from '@/ui';
import { MessageBubble, type MessageBubbleProps } from './MessageBubble';
import type { TranscriptRow } from './transcriptRows';

export function ExplorationGroup({ row, ...props }: Omit<MessageBubbleProps, 'itemId'> & {
  row: Extract<TranscriptRow, { kind: 'exploration' }>;
}) {
  const [expanded, setExpanded] = useFinishDisclosure(row.running > 0);
  return <Collapsible open={expanded} onOpenChange={setExpanded} className="py-1">
    <CollapsibleTrigger
      className={cn('inline-flex cursor-pointer items-center gap-2 rounded-full border-[length:var(--flint-hairline)] border-control-edge bg-surface px-3 py-1.5 text-xs text-text-muted shadow-control transition-colors hover:border-control-hover hover:text-text',
        row.failed > 0 && !expanded && 'border-danger/60 text-danger')}>
      <ScanSearch className="size-3.5" />{row.ids.length} 次探索与执行
      {row.failed > 0 && <span>{row.failed} 次失败</span>}
      {row.running > 0 && <TextShimmer active>执行中</TextShimmer>}
    </CollapsibleTrigger>
    <AnimatedCollapsible>{row.ids.map(id => <MessageBubble key={id} itemId={id} {...props} />)}</AnimatedCollapsible>
  </Collapsible>;
}
