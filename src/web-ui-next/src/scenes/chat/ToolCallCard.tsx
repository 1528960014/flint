import { Bot, Braces, CheckCircle2, FileCode2, FilePenLine, GitCompareArrows, ListChecks, Loader2, MinusCircle, ScanSearch, Terminal, Wrench, XCircle } from 'lucide-react';
import { memo, useMemo } from 'react';
import { useFinishDisclosure } from './useFinishDisclosure';
import { TextShimmer } from '@/ui/motion';
import type { ContentRef } from '@/domains/contracts/layout';
import type { NormalizedChatItem } from '@/domains/contracts/chat';
import { Collapsible, CollapsibleTrigger, AnimatedCollapsible, Card, Button, cn } from '@/ui';
import { ToolDetails } from './ToolDetails';
import { effectiveTool, filePathOf, firstString, specDetails, todoDetails, toolDiff, toolReceipt } from './toolPresentation';

export interface ToolCallCardProps {
  item: NormalizedChatItem;
  workspaceId?: string | null;
  onOpenPreview?: (contentRef: ContentRef) => void;
}

const icons = { runcode: Braces, execcommand: Terminal, exec_command: Terminal, bash: Terminal,
  edit: FilePenLine, write: FilePenLine, gettoolspec: ScanSearch,
  subagent: Bot, agentspawn: Bot, agentwait: Bot, spawn_agent: Bot, todowrite: ListChecks };

export const ToolCallCard = memo(function ToolCallCard({ item, workspaceId, onOpenPreview }: ToolCallCardProps) {
  const [expanded, setExpanded] = useFinishDisclosure(item.status === 'streaming');
  const tool = useMemo(() => effectiveTool(item), [item]);
  const result = useMemo(() => toolReceipt(item.toolOutput), [item.toolOutput]);
  const filePath = filePathOf(tool.input);
  const diff = toolDiff(item.toolOutput, result);
  const Icon = Object.hasOwn(icons, tool.key) ? icons[tool.key as keyof typeof icons] : Wrench;
  const { status } = item;
  const Status = status === 'streaming' ? Loader2 : status === 'failed' ? XCircle : status === 'cancelled' ? MinusCircle : CheckCircle2;
  let summary = filePath || firstString(tool.input, 'description', 'command', 'cmd', 'pattern', 'task', 'agent', 'subagent_type') || item.text;
  if (tool.key === 'gettoolspec') summary = specDetails(tool.input, result).names.join(' · ') || summary;
  if (tool.key === 'todowrite') {
    const todos = todoDetails(tool.input, result);
    summary = `${todos.filter(t => t.status === 'completed').length}/${todos.length} 项完成`;
  }
  return <Collapsible open={expanded} onOpenChange={setExpanded} render={<Card render={<section />} variant="outlined" />} data-tool={tool.name} className={cn(
    'my-2 min-w-0 text-xs',
    status === 'failed' && 'border-danger/55',
  )}>
    <div className="flex items-center gap-1 px-2.5 py-1.5">
      <CollapsibleTrigger
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-1 text-left text-xs">
        <Icon className="size-3.5 shrink-0 text-accent" />
        <strong className="shrink-0 font-mono"><TextShimmer active={item.status === 'streaming'}>{tool.name}</TextShimmer></strong>
        <span className="truncate text-text-muted" title={summary?.slice(0, 500)}>{summary?.slice(0, 240)}</span>
      </CollapsibleTrigger>
      {onOpenPreview && diff && <Button variant="ghost" size="sm" className="h-6 px-1.5" onClick={() =>
        onOpenPreview({ kind: 'diff-preview', workspaceId: workspaceId ?? 'default', path: filePath ?? tool.name, diffText: diff })}>
        <GitCompareArrows className="size-3" />Diff</Button>}
      {onOpenPreview && !diff && filePath && workspaceId && (tool.key === 'edit' || tool.key === 'write') &&
        <Button variant="ghost" size="sm" className="h-6 px-1.5" title="显示当前工作区差异，不是历史工具回执" onClick={() =>
          onOpenPreview({ kind: 'diff-preview', workspaceId, path: filePath })}>工作区 Diff</Button>}
      {onOpenPreview && filePath && <Button variant="ghost" size="sm" className="h-6 px-1.5" onClick={() =>
        onOpenPreview({ kind: 'file-preview', workspaceId: workspaceId ?? 'default', path: filePath })}>
        <FileCode2 className="size-3" />预览</Button>}
      {item.durationMs !== undefined && <span className="font-mono text-text-muted">{item.durationMs} ms</span>}
      <Status role="img" aria-label={({ failed: '执行失败', streaming: '执行中', completed: '已完成', cancelled: '已取消' })[status]}
        className={cn('size-3.5 shrink-0', status === 'failed' ? 'text-danger' : status === 'streaming' ?
          'text-accent' : status === 'cancelled' ? 'text-warning' : 'text-success')} />
    </div>
    <AnimatedCollapsible><div className="space-y-2 border-t-[length:var(--flint-hairline)] border-border bg-canvas p-3">
      <ToolDetails item={item} tool={tool} result={result} diff={diff} />
    </div></AnimatedCollapsible>
  </Collapsible>;
});
