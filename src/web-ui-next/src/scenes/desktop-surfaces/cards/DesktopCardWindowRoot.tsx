import { useId } from 'react';
import { Activity, AlarmClock, Bell, CalendarClock, ChartColumn, ChartPie, CircleCheck, Clock, Cloud,
  Code2, DollarSign, Ellipsis, EyeOff, Flag, GitPullRequest, Globe, HardDrive, Info, LayoutGrid,
  ListChecks, MessageSquare, PanelsTopLeft, Pin, PinOff, Package, RefreshCw, Rocket, Server,
  SquareTerminal, Star, StickyNote, Sun, Timer, TrendingUp, X, Zap, type LucideIcon } from 'lucide-react';
import { Button, Card, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, ScrollArea, cn } from '@/ui/primitives';
import { createDesktopCardClient, type DesktopCardClient } from '@/domains/desktop-surfaces/cards';
import { EnterTransition } from '@/ui/motion/EnterTransition';
import { useCardPlacement } from './useCardPlacement';
import { CardBody } from './CardTemplates';
import { snapshotNotice, text, toneClass } from './cardData';
import { useCardFeed } from './useCardFeed';
import './desktopCardWindow.css';

const icons: Readonly<Record<string, LucideIcon>> = {
  activity: Activity, alarm: AlarmClock, bell: Bell, calendar: CalendarClock, chart: ChartColumn,
  check: CircleCheck, clock: Clock, cloud: Cloud, code: Code2, dollar: DollarSign, flag: Flag,
  'git-pull-request': GitPullRequest, globe: Globe, 'hard-drive': HardDrive, info: Info, list: ListChecks,
  note: StickyNote, package: Package, 'pie-chart': ChartPie, rocket: Rocket, server: Server, star: Star,
  sun: Sun, terminal: SquareTerminal, timer: Timer, 'trending-up': TrendingUp, zap: Zap,
  countdown: Timer, checklist: ListChecks, progress: Activity, metrics: Activity, cronJob: CalendarClock, custom: LayoutGrid,
};

type WindowPort = Omit<DesktopCardClient, 'delete'>;
export interface DesktopCardWindowRootProps { client?: WindowPort }
async function readOwn(client: WindowPort) {
  const card = await client.get();
  return { ownId: card.id, enabled: true, cards: [card] };
}

/** Standalone lazy entry. No main-window provider, route, or unscoped client. */
export function DesktopCardWindowRoot({ client }: DesktopCardWindowRootProps = {}) {
  const { view, error, reload } = useCardFeed(client, createDesktopCardClient, readOwn);
  const heading = useId();
  const card = view?.cards[0];
  const face = useCardPlacement(error === null ? card : undefined);
  const kind = text(card?.template?.kind);
  const key = card?.icon && Object.hasOwn(icons, card.icon) ? card.icon : kind;
  const Icon = (Object.hasOwn(icons, key) && icons[key]) || LayoutGrid;
  const busy = card ? view?.busy.has(card.id) : false;
  const notice = card && snapshotNotice(card);
  return <main data-slot="desktop-card-window" className="h-dvh min-w-0 overflow-hidden bg-transparent p-1 font-sans text-text">
    {error !== null ? <Card className="h-full space-y-2 p-3">
        <p role="alert" className="break-words text-sm text-danger">无法读取桌面卡片：{error}</p>
        <Button size="sm" onClick={reload}>重试</Button>
      </Card> : !view || !card || !card.visible ? <Card className="h-full p-3">
        <p role="status" className="text-sm text-text-muted">{!view ? '正在读取卡片…' : card ? '卡片已隐藏' : '卡片已删除'}</p>
      </Card> : <EnterTransition variant="popover" className="h-full"><Card ref={face} data-slot="desktop-card-face"
        className="flex h-full min-h-0 flex-col">
        <header data-slot="desktop-card-header" className="flex shrink-0 items-center gap-2 px-3 pt-2">
          <Icon size={20} strokeWidth={1.75} aria-hidden="true" className={cn('shrink-0', toneClass(card.accent, 'text-accent'))} />
          <div className="min-w-0 flex-1">
            <h1 id={heading} title={card.title} className="truncate text-sm/5 font-semibold">{card.title}</h1>
            {card.subtitle && <p title={card.subtitle} className="truncate text-xs text-text-muted">{card.subtitle}</p>}
          </div>
          <div data-slot="desktop-card-actions" className="flex shrink-0 items-center">
            <Button size="icon" variant="ghost" className="size-7" title="刷新卡片" aria-label="刷新卡片" disabled={busy}
              onClick={() => view.run(card.id, port => port.refresh())}><RefreshCw size={14} aria-hidden="true" /></Button>
            <Menu>
              <MenuTrigger render={<Button size="icon" variant="ghost" className="size-7" aria-label="卡片菜单" title="卡片菜单" />}>
                <Ellipsis size={16} aria-hidden="true" />
              </MenuTrigger>
              <MenuContent align="end" data-slot="desktop-card-menu">
                <MenuItem disabled={busy} onClick={() => view.run(card.id, port => port.showMainWindow())}>
                  <PanelsTopLeft size={16} aria-hidden="true" />打开主窗口
                </MenuItem>
                {card.origin?.sessionId && <MenuItem disabled={busy} onClick={() => view.run(card.id, port => port.openSourceSession())}>
                  <MessageSquare size={16} aria-hidden="true" />打开来源会话
                </MenuItem>}
                <MenuSeparator />
                <MenuItem disabled={busy} onClick={() => view.run(card.id, port => port.setAlwaysOnTop(!card.alwaysOnTop))}>
                  {card.alwaysOnTop ? <PinOff size={16} aria-hidden="true" /> : <Pin size={16} aria-hidden="true" />}
                  {card.alwaysOnTop ? '取消置顶' : '窗口置顶'}
                </MenuItem>
                <MenuItem disabled={busy} onClick={() => view.run(card.id, port => port.setVisible(false))}>
                  <EyeOff size={16} aria-hidden="true" />隐藏卡片
                </MenuItem>
              </MenuContent>
            </Menu>
            <Button size="icon" variant="ghost" className="size-7" title="隐藏卡片" aria-label="隐藏卡片" disabled={busy}
              onClick={() => view.run(card.id, port => port.setVisible(false))}><X size={14} aria-hidden="true" /></Button>
          </div>
        </header>
        <ScrollArea className="min-h-0 flex-1" viewportClassName="px-3 py-2" viewportProps={{ 'aria-labelledby': heading }}>
          <div data-slot="desktop-card-body" className="space-y-2 break-words text-sm">
            {view.errors.has(card.id) && <p role="alert" className="text-danger">操作失败：{view.errors.get(card.id)}</p>}
            <CardBody card={card} disabled={!!busy} onToggle={(id, done) => view.run(card.id, port => port.setChecklistItem(id, done))} />
            {notice && <footer data-slot="desktop-card-snapshot" className={cn('text-xs', card.lastData?.error ? 'text-danger' : 'text-text-muted')}>
              {notice}
            </footer>}
          </div>
        </ScrollArea>
      </Card></EnterTransition>}
  </main>;
}
