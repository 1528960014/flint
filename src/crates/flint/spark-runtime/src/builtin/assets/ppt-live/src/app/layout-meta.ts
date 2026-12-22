import type {
  ContentBlock,
  OutlineCard,
  SlideLayoutId,
  SlideNode,
  SmartLayoutId,
} from './types';

export interface LayoutMeta {
  id: SmartLayoutId;
  labelZh: string;
  labelEn: string;
  shortDescZh: string;
  glyph: 'cover' | 'split' | 'divider' | 'media' | 'bento' | 'kpi' | 'compare' | 'timeline' | 'process' | 'chart' | 'table' | 'closing';
}

export const SMART_LAYOUT_LIST: LayoutMeta[] = [
  { id: 'cover-hero', labelZh: '主封面', labelEn: 'Cover Hero', shortDescZh: '居中标题与副标', glyph: 'cover' },
  { id: 'cover-split', labelZh: '分栏封面', labelEn: 'Cover Split', shortDescZh: '左文右图封面', glyph: 'split' },
  { id: 'section-divider', labelZh: '章节过渡', labelEn: 'Divider', shortDescZh: '大字号章节页', glyph: 'divider' },
  { id: 'split-media', labelZh: '图文分栏', labelEn: 'Split Media', shortDescZh: '要点配视觉锚点', glyph: 'media' },
  { id: 'bento-grid', labelZh: 'Bento 网格', labelEn: 'Bento Grid', shortDescZh: '主次错落卡片', glyph: 'bento' },
  { id: 'kpi-showcase', labelZh: '指标看板', labelEn: 'KPI Showcase', shortDescZh: '三列关键数字', glyph: 'kpi' },
  { id: 'comparison-columns', labelZh: '对比矩阵', labelEn: 'Comparison', shortDescZh: '双栏方案对比', glyph: 'compare' },
  { id: 'timeline-horizontal', labelZh: '横向时间轴', labelEn: 'Timeline', shortDescZh: '阶段演进里程碑', glyph: 'timeline' },
  { id: 'process-steps', labelZh: '流程步骤', labelEn: 'Process Steps', shortDescZh: '编号递进步骤', glyph: 'process' },
  { id: 'chart-insight', labelZh: '图表洞察', labelEn: 'Chart Insight', shortDescZh: '原生图表与结论', glyph: 'chart' },
  { id: 'table-evidence', labelZh: '数据证据表', labelEn: 'Table Evidence', shortDescZh: '结构化明细表', glyph: 'table' },
  { id: 'closing-cta', labelZh: '结尾总结', labelEn: 'Closing CTA', shortDescZh: '行动倡议与收尾', glyph: 'closing' },
];

export const LAYOUT_LABEL_MAP: Record<SlideLayoutId, { zh: string; en: string }> = {
  'cover-hero': { zh: '主封面', en: 'Cover' },
  'cover-split': { zh: '分栏封面', en: 'Split Cover' },
  'section-divider': { zh: '章节过渡', en: 'Section' },
  'split-media': { zh: '图文分栏', en: 'Split Media' },
  'bento-grid': { zh: 'Bento 网格', en: 'Bento' },
  'kpi-showcase': { zh: '指标看板', en: 'KPI' },
  'comparison-columns': { zh: '对比矩阵', en: 'Compare' },
  'timeline-horizontal': { zh: '时间轴', en: 'Timeline' },
  'process-steps': { zh: '流程步骤', en: 'Steps' },
  'chart-insight': { zh: '图表洞察', en: 'Chart' },
  'table-evidence': { zh: '证据表', en: 'Table' },
  'closing-cta': { zh: '结尾', en: 'Closing' },
  'custom-html': { zh: 'HTML 兼容页', en: 'HTML' },
};

export function formatSlideId(index1Based: number): string {
  return `slide-${String(Math.max(1, index1Based)).padStart(2, '0')}`;
}

export function uid(prefix = 'id'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function createBlock(type: ContentBlock['type']): ContentBlock {
  const id = uid(type);
  switch (type) {
    case 'heading':
      return { id, type: 'heading', text: '小节核心结论' };
    case 'text':
      return { id, type: 'text', text: '双击或点击此处直接编辑说明文案，支持原地 AI 改写。' };
    case 'bullets':
      return { id, type: 'bullets', items: ['核心洞察一：清晰定义问题边界', '核心洞察二：量化现状与关键瓶颈', '核心洞察三：给出可落地的下一步'] };
    case 'metric':
      return { id, type: 'metric', value: '92%', label: '目标达成率', detail: '较上季度提升 14%' };
    case 'card-grid':
      return {
        id,
        type: 'card-grid',
        items: [
          { label: '维度 01', title: '策略聚焦', body: '锁定高回报核心场景' },
          { label: '维度 02', title: '协同提效', body: '跨团队统一信息底座' },
          { label: '维度 03', title: '闭环复盘', body: '以数据指标驱动迭代' },
        ],
      };
    case 'comparison':
      return {
        id,
        type: 'comparison',
        items: [
          { label: '现状方案', title: '人工分散处理', body: '耗时长、口径不一、难沉淀复用' },
          { label: '升级方案', title: 'AI 协同工作台', body: '结构化生成、一键换肤、可编辑导出' },
        ],
      };
    case 'timeline':
      return {
        id,
        type: 'timeline',
        items: [
          { label: 'Q1', title: '调研与规划', body: '明确核心场景与原型' },
          { label: 'Q2', title: 'MVP 落地', body: '完成关键链路验证' },
          { label: 'Q3', title: '规模化推广', body: '打通数据与团队协作' },
        ],
      };
    case 'process':
      return {
        id,
        type: 'process',
        items: [
          { label: '01', title: '明确目标', body: '输入受众与主题' },
          { label: '02', title: '审阅大纲', body: '拖拽调整结构节奏' },
          { label: '03', title: '精修成稿', body: '换肤、配图与备注' },
        ],
      };
    case 'chart':
      return {
        id,
        type: 'chart',
        chartType: 'bar',
        categories: ['Q1', 'Q2', 'Q3', 'Q4'],
        series: [
          { name: '实际值', values: [32, 48, 65, 84] },
          { name: '目标值', values: [30, 45, 60, 78] },
        ],
        caption: '示例数据 · 导出 PPTX 后为原生可编辑图表',
      };
    case 'table':
      return {
        id,
        type: 'table',
        columns: ['阶段', '核心交付', '负责人', '状态'],
        rows: [
          ['第一阶段', '完成结构化大纲', '产品组', '已完成'],
          ['第二阶段', '上线主题与版式库', '设计组', '进行中'],
          ['第三阶段', '原生图表与演示视图', '研发组', '计划中'],
        ],
      };
    case 'quote':
      return { id, type: 'quote', text: '优秀的演示文稿不是信息的堆砌，而是观点的精密编排。', attribution: 'PPT 工作台 v2' };
    case 'code':
      return { id, type: 'code', language: 'json', text: '{\n  "schemaVersion": 2,\n  "layout": "bento-grid",\n  "imageMode": "typography"\n}' };
    case 'image':
      return {
        id,
        type: 'image',
        src: 'assets/placeholder.png',
        alt: '待插入或生成的配图',
        caption: '点击右上角上传参考图或通过 ⌘K 调用生图',
        fit: 'cover',
      };
  }
}

export function createSlideForLayout(layout: SmartLayoutId, slideNumber: number, title?: string): SlideNode {
  const id = formatSlideId(slideNumber);
  switch (layout) {
    case 'cover-hero':
      return { id, layout, kicker: 'PRESENTATION', title: title || '演示文稿标题', subtitle: '副标题：用一句话交代核心价值与受众收获', blocks: [], speakerNotes: '' };
    case 'cover-split':
      return { id, layout, kicker: 'OVERVIEW', title: title || '战略升级路线', subtitle: '聚焦关键洞察与可落地计划', blocks: [createBlock('metric'), createBlock('bullets')], speakerNotes: '' };
    case 'section-divider':
      return { id, layout, chapter: `章节 ${slideNumber}`, kicker: `PART 0${slideNumber}`, title: title || '章节核心议题', subtitle: '从问题定义走向行动方案', blocks: [], speakerNotes: '' };
    case 'split-media':
      return { id, layout, title: title || '关键发现与视觉佐证', blocks: [createBlock('bullets'), createBlock('card-grid')], speakerNotes: '' };
    case 'bento-grid':
      return { id, layout, title: title || '核心能力全景', blocks: [createBlock('metric'), createBlock('card-grid')], speakerNotes: '' };
    case 'kpi-showcase':
      return {
        id,
        layout,
        title: title || '关键业务指标',
        blocks: [
          { id: uid('metric'), type: 'metric', value: '98.4%', label: '导出保真度', detail: '原生 OOXML 文本与表格' },
          { id: uid('metric'), type: 'metric', value: '0 ms', label: '换肤延迟', detail: '10 套可视化主题即时切换' },
          { id: uid('metric'), type: 'metric', value: '12 套', label: '智能版式', detail: '内容与排版完全解耦' },
        ],
        speakerNotes: '',
      };
    case 'comparison-columns':
      return { id, layout, title: title || '方案对比分析', blocks: [createBlock('comparison')], speakerNotes: '' };
    case 'timeline-horizontal':
      return { id, layout, title: title || '里程碑时间轴', blocks: [createBlock('timeline')], speakerNotes: '' };
    case 'process-steps':
      return { id, layout, title: title || '执行步骤拆解', blocks: [createBlock('process')], speakerNotes: '' };
    case 'chart-insight':
      return { id, layout, title: title || '数据趋势与核心洞察', blocks: [createBlock('chart'), createBlock('bullets')], speakerNotes: '' };
    case 'table-evidence':
      return { id, layout, title: title || '证据明细对照表', blocks: [createBlock('table')], speakerNotes: '' };
    case 'closing-cta':
      return { id, layout, kicker: 'NEXT STEPS', title: title || '谢谢观看 · 欢迎讨论', subtitle: '立即开始评审大纲并推进第一阶段落地', blocks: [], speakerNotes: '' };
  }
}

export function createOutlineCard(slideNumber: number, title = '新页面', layoutHint: SmartLayoutId = 'bento-grid'): OutlineCard {
  const slideId = formatSlideId(slideNumber);
  return {
    id: uid('outline'),
    slide_id: slideId,
    title,
    bullets: ['要点一', '要点二'],
    layoutHint,
  };
}
