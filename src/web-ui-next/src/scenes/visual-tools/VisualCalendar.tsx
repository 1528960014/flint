import {useState} from 'react';
import {ChevronLeft,ChevronRight} from 'lucide-react';
import {Button,NativeSelect} from '@/ui/primitives';
import {visualFormat} from '@/domains/visual-tools/format';
export type CalendarView='day'|'week'|'month';
export interface CalendarEvent {id?:string|number;title:string;start:string;end:string;detail?:string}
export interface VisualCalendarProps {date:string;events:CalendarEvent[];initialView?:CalendarView;timeZone?:string;emptyLabel?:string}
const move=(day:Date,days:number)=>new Date(day.getFullYear(),day.getMonth(),day.getDate()+days);
export function VisualCalendar({date,events,initialView='day',timeZone,emptyLabel}:VisualCalendarProps){
  const [view,setView]=useState(initialView),[anchor,setDay]=useState(()=>new Date(date.slice(0,10)+'T00:00'));
  const start=view==='week'?move(anchor,-((anchor.getDay()+6)%7)):view==='month'?new Date(anchor.getFullYear(),anchor.getMonth(),1):anchor;
  const days=view==='day'?1:view==='week'?7:new Date(start.getFullYear(),start.getMonth()+1,0).getDate();
  const navigate=(n:number)=>setDay(view==='month'?new Date(start.getFullYear(),start.getMonth()+n,1):move(start,n*days));
  return <section data-slot="visual-calendar" className="grid gap-3"><div className="flex items-center gap-2">
    <span className="me-auto text-sm font-medium" aria-live="polite">{visualFormat.formatDate(start,{month:'long',year:'numeric'})} {timeZone}</span>
    <Button size="icon" variant="ghost" aria-label="上个周期" onClick={()=>navigate(-1)}><ChevronLeft size={16}/></Button>
    <NativeSelect aria-label="日历视图" value={view} onChange={e=>setView(e.target.value as CalendarView)}><option value="day">日</option><option value="week">周</option><option value="month">月</option></NativeSelect>
    <Button size="icon" variant="ghost" aria-label="下个周期" onClick={()=>navigate(1)}><ChevronRight size={16}/></Button>
  </div><div className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,9rem),1fr))]">
    {Array.from({length:days},(_,i)=>{const day=move(start,i),next=move(day,1);
      const agenda=events.filter(e=>new Date(e.start)<next && new Date(e.end)>day);
      return <section key={day.getTime()} className="grid content-start gap-2 rounded-lg border border-border p-2">
        <h4 className="text-xs font-semibold">{visualFormat.formatDate(day,{weekday:'short',day:'numeric',month:'short'})}</h4>
        {agenda.map((e,j)=><div key={e.id??j} className="grid gap-1 border-s-2 border-accent ps-2"><strong className="text-sm">{e.title}</strong><small><time dateTime={e.start}>{e.start.slice(11)}</time> – <time dateTime={e.end}>{e.end.slice(11)}</time></small>
          {e.detail && <p className="text-xs text-text-muted">{e.detail}</p>}</div>)}
        {!agenda.length && <span className="text-xs text-text-muted">{emptyLabel??'无日程'}</span>}
      </section>;
    })}
  </div></section>;
}
