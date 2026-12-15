import { Archive, ArchiveRestore, MessageSquare, MoreHorizontal, Pin, PinOff, Trash2 } from 'lucide-react';
import { useRef } from 'react';
import type { SessionLifecycleState, SessionMetadata } from '@/daemon-sdk/types/session';
import { Badge, MenuContent, MenuItem, MenuSeparator, MenuTrigger, cn } from '@/ui';
import { SpringPill } from '@/ui/motion';
import { RailMenu } from './SidebarContext';

function activityDotClass(state?: SessionLifecycleState): string | null {
  switch (state) {
    case 'streaming':
    case 'running':
      return 'bg-accent';
    case 'waiting_approval':
    case 'waiting_question':
      return 'bg-warning';
    case 'error':
      return 'bg-danger';
    default:
      return null;
  }
}

export interface SidebarSessionRowProps {
  session: SessionMetadata;
  pillId: string;
  active: boolean;
  activityState?: SessionLifecycleState;
  unreadCount?: number;
  onSelect: () => void;
  onTogglePin: () => void;
  onArchiveToggle: () => void;
  onDelete: () => void;
}

export function SidebarSessionRow({
  session,
  pillId,
  active,
  activityState,
  unreadCount = 0,
  onSelect,
  onTogglePin,
  onArchiveToggle,
  onDelete,
}: SidebarSessionRowProps) {
  const dotClass = activityDotClass(activityState ?? session.state);
  const row = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // Focus in a Base portal is outside LayoutList's DOM snapshot. Retain
  // the owning slot, not the departing button, for an async catalog refresh.
  const origin = useRef<{ list: HTMLElement; index: number } | null>(null);
  const rememberSlot = () => {
    const item = row.current?.closest('li');
    const list = item?.parentElement;
    if (item && list) {
      origin.current = {
        list,
        index: Array.from(list.children).filter(n => !n.hasAttribute('inert')).indexOf(item),
      };
    }
  };
  const finalFocus = () => {
    const activeEl = document.activeElement;
    if (activeEl && activeEl !== document.body && !menu.current?.contains(activeEl) && !row.current?.contains(activeEl)) {
      return false;
    }
    if (row.current?.isConnected && !row.current.closest('[inert],[hidden]')) return true;
    const slot = origin.current;
    if (!slot?.list.isConnected || slot.list.closest('[inert],[hidden]')) return false;
    const survivors = Array.from(slot.list.children).filter(
      node => !node.matches('[inert],[hidden]') && !node.contains(row.current),
    );
    const item = survivors[Math.min(Math.max(0, slot.index), survivors.length - 1)];
    return (
      item?.querySelector<HTMLElement>('[data-slot="sidebar-session"] > button') ??
      slot.list.closest('aside')?.querySelector<HTMLElement>('input[type="search"]') ??
      false
    );
  };

  return (
    <div
      ref={row}
      data-slot="sidebar-session"
      data-session-id={session.sessionId}
      className={cn(
        'group relative isolate flex items-center gap-1 rounded-lg px-2 py-1.5 text-label transition-colors',
        active ? 'text-text' : 'text-text-muted hover:bg-hover-wash hover:text-text',
      )}
    >
      <SpringPill
        active={active}
        layoutId={pillId}
        className="bg-pill shadow-control ring-[length:var(--flint-hairline)] ring-inset ring-control-edge"
      />
      <button
        type="button"
        aria-current={active || undefined}
        onClick={onSelect}
        className="flint-focus flex min-h-6 min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
      >
        {dotClass ? (
          <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', dotClass)} />
        ) : (
          <MessageSquare className={cn('h-3.5 w-3.5 shrink-0', active && 'text-accent')} />
        )}
        <span className={cn('truncate', active ? 'font-semibold' : 'font-medium')}>
          {session.title || '未命名会话'}
        </span>
      </button>

      {unreadCount > 0 ? (
        <Badge tone="accent" className="tabular-nums">
          {unreadCount}
        </Badge>
      ) : null}

      <RailMenu onOpening={rememberSlot}>
        <MenuTrigger
          aria-label={`会话操作 ${session.title}`}
          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-0 transition-opacity hover:bg-hover-wash group-hover:opacity-100 focus-visible:opacity-100"
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </MenuTrigger>
        <MenuContent ref={menu} finalFocus={finalFocus} align="end">
          {!session.archived ? (
            <MenuItem onClick={onTogglePin}>
              {session.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
              <span>{session.pinned ? '取消置顶' : '置顶会话'}</span>
            </MenuItem>
          ) : null}
          <MenuItem onClick={onArchiveToggle}>
            {session.archived ? (
              <ArchiveRestore className="h-3.5 w-3.5" />
            ) : (
              <Archive className="h-3.5 w-3.5" />
            )}
            <span>{session.archived ? '取消归档' : '归档会话'}</span>
          </MenuItem>
          <MenuSeparator />
          <MenuItem onClick={onDelete} className="text-danger">
            <Trash2 className="h-3.5 w-3.5" />
            <span>删除会话</span>
          </MenuItem>
        </MenuContent>
      </RailMenu>
    </div>
  );
}
