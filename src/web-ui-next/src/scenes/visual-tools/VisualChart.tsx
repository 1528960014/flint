import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import type {EChartsType,EChartsCoreOption} from 'echarts/core';
import {Button} from '@/ui/primitives';
import type {VisualSpec,VisualTable} from '@/domains/visual-tools/visual/document';
import {chartOptions} from '@/domains/visual-tools/visual/chartOptions';
import {withOverlays} from '@/domains/visual-tools/visual/chartOverlays';
import {loadChartEngine} from '@/domains/visual-tools/visual/chartEngine';
import {errorText} from '@/domains/visual-tools/scope';
import {useVisualPalette} from './useVisualPalette';

export interface VisualChartProps {spec:VisualSpec;table:VisualTable;title:string;height?:number|null;onSelect?:(index:number)=>void;selected?:number;hidden:string[];onLegend:(hidden:string[])=>void}
export function VisualChart({spec,table,title,height,onSelect,selected,hidden,onLegend}:VisualChartProps){
  const el=useRef<HTMLDivElement>(null), chart=useRef<EChartsType|null>(null);
  const [error,setError]=useState('');
  const skin=useVisualPalette(), handlers=useRef({spec,table,onSelect}); handlers.current={spec,table,onSelect};
  const option=useMemo<EChartsCoreOption>(()=>{
    const base=chartOptions(spec,table,[skin.accent,skin.success,skin.warning,skin.info,skin.danger,skin.textMuted],skin.text,skin.border,new Set(hidden));
    if(base.legend)base.legend={...base.legend,show:false,selected:Object.fromEntries(hidden.map(n=>[n,false]))};
    return {...withOverlays(base,spec,table),backgroundColor:'transparent'};
  },[spec,table,skin,hidden]);
  const highlight=useCallback((instance:EChartsType)=>{
    instance.dispatchAction({type:'downplay'});
    if(selected===undefined || selected<0 || ['histogram','flame-chart','sankey'].includes(spec.kind) || spec.kind==='box-plot' && table.columns.length===2)return;
    const series:({silent?:boolean;data?:unknown[]}|undefined)[]=Array.isArray(option.series)?option.series:[option.series];
    series.forEach((s,index)=>{
      if(!s || s.silent || !Array.isArray(s.data))return;
      const mapped=s.data.some((d:unknown)=>d && typeof d==='object' && 'rowIndex' in d);
      const ix=mapped?s.data.findIndex(d=>d && typeof d==='object' && 'rowIndex' in d && d.rowIndex===selected):
        selected+(spec.kind==='waterfall' && (spec.options?.beginning!==undefined || spec.options?.ending!==undefined)?1:0);
      if(ix>=0 && ix<s.data.length)instance.dispatchAction({type:'highlight',seriesIndex:index,dataIndex:ix});
    });
  },[option,selected,spec,table]);
  const latestHighlight=useRef(highlight);latestHighlight.current=highlight;
  useEffect(()=>{if(chart.current)highlight(chart.current);},[highlight]);
  // Observe once per element. A data/skin update reuses the chart. StrictMode
  // or a stale import must never resurrect an instance after its node is gone.
  useEffect(()=>{
    const observer=new ResizeObserver(()=>chart.current?.resize());observer.observe(el.current!);
    return ()=>{observer.disconnect();chart.current?.dispose();chart.current=null;};
  },[]);
  useEffect(()=>{
    let active=true;setError('');
    void loadChartEngine(option).then(core=>{
      if(!active || !el.current)return;
      if(!chart.current){
        chart.current=core.init(el.current,undefined,{renderer:'svg'});
        chart.current.on('click',e=>{
          const {spec,table,onSelect}=handlers.current;
          if(e.componentType!=='series' || ['histogram','flame-chart'].includes(spec.kind) ||
            (spec.kind==='box-plot' && table.columns.length===2) ||
            (spec.kind==='sankey' && (spec.options?.staged || table.columns.length>3 || e.dataType!=='edge')))return;
          let i=(e.data as {rowIndex?:number})?.rowIndex??e.dataIndex;
          if(spec.kind==='waterfall' && (spec.options?.beginning!==undefined || spec.options?.ending!==undefined))i--;
          if(Number.isInteger(i) && i>=0 && i<table.rows.length)onSelect?.(i);
        });
      }
      chart.current.setOption(option,{notMerge:true});latestHighlight.current(chart.current);
    }).catch(e=>{if(active){chart.current?.dispose();chart.current=null;setError(errorText(e));}});
    return ()=>{active=false;};
  },[option]);
  const names=spec.options?.showLegend===false?[]:spec.kind==='pie'&&spec.options?.showLegend?table.rows.map(r=>String(r[0])):
    spec.kind==='scatter'&&table.columns.length===3?[...new Set(table.rows.map(r=>String(r[2]))) ]:
    !spec.options?.uncertainty && ['bar','line','area'].includes(spec.kind) && (table.columns.length>2 || spec.options?.showLegend)?table.columns.slice(1):[];
  return <div data-slot="visual-chart"><div data-slot="visual-chart-plot" role="img" aria-label={title+'；数值见数据表'} ref={el}
    style={{height:Math.min(800,Math.max(144,height??288))}}/>
    {error && <p role="status">图表不可用：{error}。仍可查看数据表。</p>}
    {!!names.length && <div role="group" aria-label="系列" className="flex flex-wrap gap-1">{[...new Set(names)].map(n=>
      <Button size="sm" variant={hidden.includes(n)?'ghost':'secondary'} key={n} aria-pressed={!hidden.includes(n)} onClick={()=>onLegend(hidden.includes(n)?hidden.filter(x=>x!==n):[...hidden,n])}>{n}</Button>)}</div>}
  </div>;
}
