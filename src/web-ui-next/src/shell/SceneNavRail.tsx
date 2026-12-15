import { Bot, BookOpen, FileCode2, GitBranch, House, ListChecks, MessageSquare, Sparkles,
  SquareTerminal, Users, type LucideIcon } from 'lucide-react';
import { memo, useId } from 'react';
import { PRIMARY_SCENES, type PrimarySceneId } from '@/domains/contracts/primaryScenes';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';
import { Badge, Button, SpringPill, cn } from '@/ui';

const icons = {
  home: House, assistants: Users, memory: BookOpen, chat: MessageSquare,
  operations: ListChecks, editor: FileCode2, git: GitBranch, terminal: SquareTerminal, 'super-agent': Bot, sparks: Sparkles,
} satisfies Record<PrimarySceneId, LucideIcon>;

// Only the previous and new destinations change when navigating. Leave the
// other press faces, tooltip anchors and their layout subscriptions alone.
const Destination = memo(function Destination({ item, pill, count, onNavigate }: {
  item: (typeof PRIMARY_SCENES)[number]; pill: string; count: number; onNavigate?: () => void;
}) {
  const active = useAppShellStore(s => s.activeScene === item.id);
  const Icon = icons[item.id];
  return <div className="relative isolate min-w-0 rounded-lg">
    {active && <SpringPill layoutId={pill} className="bg-pill shadow-control ring-[length:var(--flint-hairline)] ring-inset ring-control-edge" />}
    <Button variant="ghost" size="sm" type="button" data-scene-nav={item.id} aria-current={active ? 'page' : undefined}
      onClick={() => { useAppShellStore.getState().setActiveScene(item.id); onNavigate?.(); }}
      faceClassName="px-2"
      className={cn('h-8 w-full min-w-0 justify-start gap-1.5 border-0 text-start text-label',
        active ? 'font-semibold text-text hover:bg-transparent' : 'text-text-muted hover:text-text')}>
      <Icon aria-hidden size={14} className={cn('shrink-0', active && 'text-accent')} />
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {count > 0 && <Badge tone="warning" data-scene-badge="super-agent-approvals" className="shrink-0 tabular-nums">{count}</Badge>}
    </Button>
  </div>;
});

export const SceneNavRail = memo(function SceneNavRail({ onNavigate }: { onNavigate?: () => void } = {}) {
  const pill = useId();
  const pending = useOrchestrationStore(s => s.approvals.filter(a => a.status === 'pending' || a.status === 'needs_review').length);
  return <nav aria-label="场景导航" data-scene-nav-rail="true" className="relative isolate grid grid-cols-2 gap-1">
    {PRIMARY_SCENES.map(item => <Destination key={item.id} item={item} pill={pill}
      count={item.id === 'super-agent' ? pending : 0} onNavigate={onNavigate} />)}
  </nav>;
});
