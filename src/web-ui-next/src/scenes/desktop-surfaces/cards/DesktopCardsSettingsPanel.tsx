import { useId, useRef, type RefObject } from 'react';
import { createDesktopCardManager, type DesktopCardManager } from '@/domains/desktop-surfaces/cards';
import { EmptyState, ErrorCard } from '@/ui/feedback';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogTitle, AlertDialogTrigger, Button, Switch } from '@/ui/primitives';
import { snapshotNotice, templateLabel } from './cardData';
import { useCardFeed } from './useCardFeed';

type Manager = Pick<DesktopCardManager, 'list' | 'onChanged' | 'setVisible' | 'setAlwaysOnTop' | 'refresh' | 'delete'>;
export interface DesktopCardsSettingsPanelProps { manager?: Manager }
const readList = (manager: Manager) => manager.list();

function DeleteCard({ title, disabled, onConfirm, fallbackFocus }: {
  title: string;
  disabled: boolean;
  onConfirm: () => Promise<void>;
  fallbackFocus: RefObject<HTMLHeadingElement | null>;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  return <AlertDialog>
    <AlertDialogTrigger ref={trigger} disabled={disabled} aria-label={`删除「${title}」`}
      render={<Button variant="ghost" size="sm" />}>删除</AlertDialogTrigger>
    <AlertDialogContent className="space-y-3 p-4" finalFocus={() => trigger.current ?? fallbackFocus.current}>
      <AlertDialogTitle>删除「{title}」？</AlertDialogTitle>
      <AlertDialogDescription>卡片及其保存的数据将被移除，无法撤销。若只想收起卡片，请取消并关闭“在桌面显示”。</AlertDialogDescription>
      <div className="flex flex-wrap justify-end gap-2">
        <AlertDialogCancel>取消</AlertDialogCancel>
        <AlertDialogAction onConfirm={onConfirm}>确认删除</AlertDialogAction>
      </div>
    </AlertDialogContent>
  </AlertDialog>;
}

/** Main-window settings content. No shell, portal or host connection is needed at import time. */
export function DesktopCardsSettingsPanel({ manager }: DesktopCardsSettingsPanelProps = {}) {
  const { view, error, reload } = useCardFeed(manager, createDesktopCardManager, readList);
  const heading = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);

  return <section data-slot="desktop-cards-settings" aria-labelledby={heading} className="min-w-0 space-y-3 text-text">
    <h2 ref={headingRef} id={heading} tabIndex={-1} className="flint-focus text-base font-semibold">桌面卡片</h2>
    {error !== null ? <ErrorCard title="无法读取桌面卡片" detail={error}
      action={<Button size="sm" onClick={reload}>重试</Button>} /> :
      !view ? <p role="status" className="text-sm text-text-muted">正在读取卡片列表…</p> : <>
        {!view.enabled && <p role="status" className="text-sm text-text-muted">桌面卡片功能已停用，当前设置只读。</p>}
        {!view.cards.length ? <EmptyState title="暂无桌面卡片" /> :
          <ul aria-label="桌面卡片列表" className="divide-y divide-border">
            {view.cards.map(card => {
              const title = card.title || card.id;
              const busy = view.busy.has(card.id);
              const disabled = !view.enabled || busy;
              const notice = snapshotNotice(card);
              return <li key={card.id} data-slot="desktop-cards-settings-row" aria-busy={busy || undefined}
                className="space-y-2 py-3">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <h3 className="min-w-0 break-words text-sm font-semibold">{title}</h3>
                  <span className="text-xs text-text-muted">{templateLabel(card.template.kind)}</span>
                </div>
                {card.subtitle && <p className="break-words text-sm text-text-muted">{card.subtitle}</p>}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <label className="flex min-h-7 items-center gap-2 text-sm">在桌面显示
                    <Switch ariaLabel={`在桌面显示「${title}」`} checked={card.visible} disabled={disabled}
                      onCheckedChange={value => view.run(card.id, port => port.setVisible(card.id, value))} />
                  </label>
                  <label className="flex min-h-7 items-center gap-2 text-sm">窗口置顶
                    <Switch ariaLabel={`窗口置顶「${title}」`} checked={card.alwaysOnTop} disabled={disabled}
                      onCheckedChange={value => view.run(card.id, port => port.setAlwaysOnTop(card.id, value))} />
                  </label>
                  <Button size="sm" aria-label={`刷新「${title}」`} disabled={disabled}
                    onClick={() => view.run(card.id, port => port.refresh(card.id))}>刷新</Button>
                  <DeleteCard title={title} disabled={disabled} fallbackFocus={headingRef} onConfirm={() =>
                    view.confirm(card.id, async port => { await port.delete(card.id); return null; })} />
                </div>
                {notice && <p data-slot="desktop-cards-settings-snapshot" className="break-words text-xs text-text-muted">{notice}</p>}
                {view.errors.has(card.id) && <p role="alert" className="break-words text-sm text-danger">
                  操作失败：{view.errors.get(card.id)}
                </p>}
              </li>;
            })}
          </ul>}
      </>}
  </section>;
}
