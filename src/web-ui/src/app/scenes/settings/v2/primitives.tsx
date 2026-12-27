import { isValidElement, useId, useRef, type ReactNode, type PointerEvent } from 'react';
import { ChevronLeft, ChevronRight, CircleHelp } from 'lucide-react';
import { Tooltip } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import type { ClientId, Policy } from '../catalog';
import { labels } from '../catalog/labels';
import './primitives.scss';

type Children = { children: ReactNode };
export function SettingsPageHeader({ title, description, actions }: {
  title: ReactNode; description?: ReactNode; actions?: ReactNode;
}) {
  return <header className="sv-head" data-openbitfun-scene="settings" data-openbitfun-part="header">
    <div><h1>{title}</h1>{description && <p>{description}</p>}</div>{actions}
  </header>;
}

export function SettingsRowGroup({ title, count, actions, children, note }: Children & {
  title?: ReactNode; count?: number; actions?: ReactNode; note?: ReactNode;
}) {
  const glide = useRef<HTMLDivElement>(null);
  const follow = (event: PointerEvent<HTMLDivElement>) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-glide]');
    const layer = glide.current;
    if (!layer || !row || row.parentElement !== event.currentTarget || event.pointerType === 'touch') return;
    const transform = `translate3d(0,${row.offsetTop + 2}px,0) scaleY(${Math.max(1, row.offsetHeight - 4)})`;
    if (layer.style.transform !== transform) layer.style.transform = transform;
    layer.style.opacity = '1';
  };
  return <section className="sv-group" data-openbitfun-scene="settings" data-openbitfun-part="group">
    {(title || actions || count != null) && <div className="sv-caption">
      <h2>{title}{count != null && <span> · {count}</span>}</h2>{actions}
    </div>}
    <div className="sv-card" onPointerOver={follow}
      onPointerLeave={() => { if (glide.current) glide.current.style.opacity = '0'; }}>
      <div ref={glide} aria-hidden="true" className="sv-glide" />{children}
    </div>
    {note && <div className="sv-note">{note}</div>}
  </section>;
}

interface Feedback { saved: boolean; pending: boolean; error: string | null; retry: () => void }
type RowIdProps = { id: ClientId; title?: never } | { id: string; title: string };
export function SettingsRow({ id, title, children, description, hint, width = 'choice', feedback, policy = 'immediate' }: Children & RowIdProps & {
  description?: ReactNode; hint?: string; width?: 'switch' | 'choice' | 'input' | 'block';
  feedback?: Feedback; policy?: Policy;
}) {
  const key = useId();
  const descKey = useId();
  const { i18n } = useTranslation('settings');
  const copy = labels(i18n?.language);
  const message = policy === 'immediate' ? copy.saved : policy === 'next_session' ? copy.next : copy.restart;
  return <div role="group" aria-labelledby={key} aria-describedby={description ? descKey : undefined} className="sv-row" data-glide="" data-setting-row={id} data-width={width}
    data-openbitfun-scene="settings" data-openbitfun-part="row">
    <div className="sv-info">
      <span id={key}>{title ?? copy[id as ClientId]}</span>
      {hint && <Tooltip content={hint}><button className="sv-help" type="button" aria-label={hint}>
        <CircleHelp size={14} />
      </button></Tooltip>}
      {description && <div id={descKey} className="sv-desc">{description}</div>}
    </div>
    <div className="sv-control" aria-busy={feedback?.pending}>
      {children}
      {feedback?.saved && <span className="sv-saved" role="status">{message}</span>}
      {feedback && feedback.error !== null && <div role="alert" className="sv-error">
        {feedback.error || copy.failed} <button type="button" onClick={feedback.retry}>{copy.retry}</button>
      </div>}
    </div>
  </div>;
}

type DrillProps = { icon: ReactNode; onClick: () => void; status?: ReactNode; count?: number; summary?: ReactNode }
  & ({ id: ClientId; title?: never } | { id: string; title: string });
export function SettingsDrillRow({ id, title, icon, summary, status, count, onClick }: DrillProps) {
  const { i18n } = useTranslation('settings');
  return <button type="button" data-glide="" data-setting-row={id} data-drill={id} className="sv-row sv-drill" onClick={onClick}
    data-openbitfun-scene="settings" data-openbitfun-part="drillRow">
    <span className="sv-icon" aria-hidden="true">{icon}</span>
    <span className="sv-info">{title ?? labels(i18n?.language)[id as ClientId]}
      {summary && <span className="sv-desc">{summary}</span>}
    </span>
    {status && (isValidElement(status) ? status : <span className="sv-pill">{status}</span>)}{count != null && <span>{count}</span>}
    <ChevronRight size={15} aria-hidden="true" />
  </button>;
}

export function SettingsSubPage({ parent, onBack, children }: Children & { parent: string; onBack: () => void }) {
  const { i18n } = useTranslation('settings');
  return <div className="sv-sub">
    <button type="button" className="sv-back" data-settings-back="" onClick={onBack}>
      <ChevronLeft size={14} />{labels(i18n?.language).back} {parent}
    </button>{children}
  </div>;
}
