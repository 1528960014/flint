import {useState} from 'react';
import {Button, Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow} from '@/ui/primitives';
type Cell = string|number|boolean|null;
export interface DataTableProps {title:string; columns:readonly string[]; rows:readonly (readonly Cell[])[]; selected?:number; onSelect?:(i:number)=>void; pageSize?:number}
export function DataTable({title,columns,rows,selected,onSelect,pageSize=24}:DataTableProps){
  const [page,setPage]=useState(0);
  const pages=Math.max(1,Math.ceil(rows.length/pageSize)), current=Math.min(page,pages-1);
  return <div data-slot="visual-data-table" className="grid gap-2"><Table viewportProps={{tabIndex:0,role:'region','aria-label':title}}><TableCaption>{title}</TableCaption>
    <TableHeader><TableRow>{columns.map((c,j)=><TableHead key={j} scope="col">{c}</TableHead>)}</TableRow></TableHeader>
    <TableBody>{rows.slice(current*pageSize,(current+1)*pageSize).map((r,index)=>{
      const i=current*pageSize+index;
      return <TableRow key={i}>{r.map((v,j)=><TableCell key={j} className={typeof v==='number'?'text-end tabular-nums':undefined}>
        {j===0 && onSelect?<Button variant={selected===i?'secondary':'ghost'} size="sm" aria-pressed={selected===i} onClick={()=>onSelect(i)}>{String(v??'—')}</Button>:String(v??'—')}</TableCell>)}</TableRow>;
    })}</TableBody></Table>
    {pages>1 && <div className="flex items-center justify-end gap-2 text-xs"><Button size="sm" disabled={!current} onClick={()=>setPage(current-1)}>上一页</Button>
      <span>{current+1} / {pages}</span><Button size="sm" disabled={current+1>=pages} onClick={()=>setPage(current+1)}>下一页</Button></div>}
  </div>;
}
