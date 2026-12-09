import {
  Bot,
  FileCode2,
  GitBranch,
  MessageSquare,
  Sparkles,
  SquareTerminal,
} from 'lucide-react';
import type { ComponentType } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { SceneId } from '@/domains/contracts/navigation';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';
import { cn } from '@/ui';

interface SceneNavItem {
  readonly id: SceneId;
  readonly label: string;
  readonly icon: ComponentType<{ className?: string }>;
}

const PRIMARY_SCENE_ITEMS: readonly SceneNavItem[] = [
  { id: 'chat', label: '对话', icon: MessageSquare },
  { id: 'editor', label: '编辑器', icon: FileCode2 },
  { id: 'git', label: 'Git', icon: GitBranch },
  { id: 'terminal', label: '终端', icon: SquareTerminal },
  { id: 'super-agent', label: 'Super Agent', icon: Bot },
  { id: 'sparks', label: 'Sparks', icon: Sparkles },
];

export function SceneNavRail() {
  const { activeScene, setActiveScene } = useAppShellStore(
    useShallow(s => ({
      activeScene: s.activeScene,
      setActiveScene: s.setActiveScene,
    })),
  );

  const pendingApprovals = useOrchestrationStore(
    s => s.approvals.filter(a => a.status === 'pending' || a.status === 'needs_review').length,
  );

  return (
    <nav aria-label="场景导航" data-scene-nav-rail="true" className="grid grid-cols-2 gap-1">
      {PRIMARY_SCENE_ITEMS.map(item => {
        const Icon = item.icon;
        const active = activeScene === item.id;
        const badgeCount = item.id === 'super-agent' ? pendingApprovals : 0;
        return (
          <button
            key={item.id}
            type="button"
            data-scene-nav={item.id}
            aria-current={active ? 'page' : undefined}
            onClick={() => setActiveScene(item.id)}
            className={cn(
              'flex h-7 items-center gap-1.5 rounded-md border px-2 text-left text-[11px] font-medium transition-colors cursor-pointer',
              active
                ? 'border-border-strong bg-selection text-text'
                : 'border-transparent bg-surface/60 text-text-muted hover:bg-surface hover:text-text',
            )}
          >
            <Icon className={cn('h-3.5 w-3.5 shrink-0', active ? 'text-accent' : 'opacity-75')} />
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {badgeCount > 0 ? (
              <span
                data-scene-badge="super-agent-approvals"
                className="shrink-0 rounded-full bg-warning px-1.5 text-[10px] font-semibold text-canvas"
              >
                {badgeCount}
              </span>
            ) : null}
          </button>
        );
      })}
    </nav>
  );
}
