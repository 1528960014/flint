import type {EChartsCoreOption} from 'echarts/core';
const charts = {
  'line': () => import('echarts/lib/chart/line/install.js'),
  'bar': () => import('echarts/lib/chart/bar/install.js'),
  'pie': () => import('echarts/lib/chart/pie/install.js'),
  'scatter': () => import('echarts/lib/chart/scatter/install.js'),
  'funnel': () => import('echarts/lib/chart/funnel/install.js'),
  'sankey': () => import('echarts/lib/chart/sankey/install.js'),
  'boxplot': () => import('echarts/lib/chart/boxplot/install.js'),
  'heatmap': () => import('echarts/lib/chart/heatmap/install.js'),
  'custom': () => import('echarts/lib/chart/custom/install.js'),
};
const components = {
  'grid': () => import('echarts/lib/component/grid/install.js'),
  'aria': () => import('echarts/lib/component/aria/install.js'),
  'tooltip': () => import('echarts/lib/component/tooltip/install.js'),
  'legend': () => import('echarts/lib/component/legend/install.js'),
  'title': () => import('echarts/lib/component/title/install.js'),
  'visualMap': () => import('echarts/lib/component/visualMap/install.js'),
  'markLine': () => import('echarts/lib/component/marker/installMarkLine.js'),
  'markArea': () => import('echarts/lib/component/marker/installMarkArea.js'),
  'markPoint': () => import('echarts/lib/component/marker/installMarkPoint.js'),
  'dataZoomInside': () => import('echarts/lib/component/dataZoom/installDataZoomInside.js'),
};
/** Resolve dependencies from trusted compiled options, never use an authored import path.
 * Only call pure installers explicitly. Importing side-effect registration shims
 * would register unrelated types when the integration build co-locates chunks. */
export async function loadChartEngine(option:EChartsCoreOption) {
  const required=new Set<keyof typeof components>(['aria','tooltip']);
  if(option.grid || option.xAxis)required.add('grid');
  if(option.legend)required.add('legend');
  if(option.title)required.add('title');
  if(option.visualMap)required.add('visualMap');
  if(option.dataZoom)required.add('dataZoomInside');
  const kinds=new Set<keyof typeof charts>();
  for(const s of Array.isArray(option.series)?option.series:[option.series]){
    if(!s || !Object.hasOwn(charts,s.type))throw Error('图表类型未注册');
    kinds.add(s.type as keyof typeof charts);
    for(const k of ['markLine','markArea','markPoint'] as const)if(s[k])required.add(k);
  }
  const [core,{SVGRenderer},...modules]=await Promise.all([import('echarts/core'), import('echarts/renderers'),
    ...[...kinds].map(k=>charts[k]()), ...[...required].map(k=>components[k]())]);
  core.use([SVGRenderer,...modules.map(m=>m.install)]);return core;
}
