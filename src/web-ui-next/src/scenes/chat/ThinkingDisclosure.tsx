import { Brain } from 'lucide-react';
import { useId, type Ref } from 'react';
import { useFinishDisclosure } from './useFinishDisclosure';
import type { NormalizedChatItem } from '@/domains/contracts/chat';
import { AnimatedCollapsible, Collapsible, CollapsibleTrigger, TextShimmer } from '@/ui';

export function ThinkingDisclosure({ item, ref }: { item: NormalizedChatItem; ref?: Ref<HTMLDivElement> }) {
  const [open, setOpen] = useFinishDisclosure(item.status === 'streaming');
  const panelId = useId();
  const thinking = item.status === 'streaming';
  const summary = !open && !thinking ? item.text.slice(0, 120).trim().split(/\r?\n/, 1)[0] : '';
  return <Collapsible ref={ref} data-thinking-row open={open} onOpenChange={setOpen} className="relative min-w-0">
    <CollapsibleTrigger aria-controls={panelId} aria-label={open ? '收起思考过程' : '展开思考过程'}
      aria-describedby={summary ? panelId + '-summary' : undefined}
      className="relative my-1.5 max-w-full min-h-6 text-xs text-text-muted transition-colors hover:text-text"
      indicator={<Brain aria-hidden className="absolute [inset-inline-end:100%] me-2 size-4 group-aria-expanded/disclosure:text-accent" />}>
      <TextShimmer active={thinking}>{thinking ? '正在思考…' : '思考过程'}</TextShimmer>
      {summary && <span id={panelId + '-summary'} className="min-w-0 truncate font-normal text-text-muted">{summary}</span>}
    </CollapsibleTrigger>
    <AnimatedCollapsible id={panelId} keepMounted aria-hidden={!open}>
      <div className="whitespace-pre-wrap break-words pb-2.5 pt-0.5 text-[13px] leading-[1.65] text-text-muted">{item.text}</div>
    </AnimatedCollapsible>
  </Collapsible>;
}
