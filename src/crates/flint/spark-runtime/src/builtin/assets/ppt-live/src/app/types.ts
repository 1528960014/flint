export type ColorMode = 'light' | 'dark';
export type DensityLevel = 'spacious' | 'standard' | 'compact';
export type SurfaceStyle = 'flat' | 'bordered' | 'elevated' | 'glass';
export type RadiusToken = 'none' | 'sm' | 'md' | 'lg';
export type ImageMode = 'typography' | 'ai-visual';
export type ViewMode = 'canvas' | 'outline' | 'grid';
export type StageToolMode = 'smart' | 'freeform';
export type ExportFormat = 'pptx' | 'html' | 'pdf' | 'png';

export type SmartLayoutId =
  | 'cover-hero'
  | 'cover-split'
  | 'section-divider'
  | 'split-media'
  | 'bento-grid'
  | 'kpi-showcase'
  | 'comparison-columns'
  | 'timeline-horizontal'
  | 'process-steps'
  | 'chart-insight'
  | 'table-evidence'
  | 'closing-cta';

export type SlideLayoutId = SmartLayoutId | 'custom-html';

export type ChartType = 'bar' | 'line' | 'pie' | 'doughnut';

export interface ThemePalette {
  canvas: string;
  surface: string;
  ink: string;
  muted: string;
  primary: string;
  accent: string;
  border: string;
}

export interface ThemeTypography {
  headingFont?: string;
  bodyFont?: string;
  monoFont?: string;
  scale?: DensityLevel;
}

export interface ThemeConfig {
  presetId?: string;
  colorMode?: ColorMode;
  density?: DensityLevel;
  surfaceStyle?: SurfaceStyle;
  radius?: RadiusToken;
  palette?: Partial<ThemePalette>;
  typography?: ThemeTypography;
}

export interface OutlineCard {
  id: string;
  slide_id: string;
  title: string;
  bullets: string[];
  layoutHint?: SlideLayoutId;
  visualIntent?: string;
  chapter?: string;
}

export interface TitledItem {
  title: string;
  body?: string;
  label?: string;
}

export interface ChartSeries {
  name: string;
  values: number[];
}

export type ContentBlock =
  | { id: string; type: 'heading'; text: string; sourceNote?: string; styleOverride?: ThemeConfig }
  | { id: string; type: 'text'; text: string; sourceNote?: string; styleOverride?: ThemeConfig }
  | { id: string; type: 'bullets'; items: string[]; sourceNote?: string; styleOverride?: ThemeConfig }
  | { id: string; type: 'metric'; label: string; value: string | number; detail?: string; sourceNote?: string; styleOverride?: ThemeConfig }
  | { id: string; type: 'card-grid'; items: TitledItem[]; sourceNote?: string; styleOverride?: ThemeConfig }
  | { id: string; type: 'comparison'; items: TitledItem[]; sourceNote?: string; styleOverride?: ThemeConfig }
  | { id: string; type: 'timeline'; items: TitledItem[]; sourceNote?: string; styleOverride?: ThemeConfig }
  | { id: string; type: 'process'; items: TitledItem[]; sourceNote?: string; styleOverride?: ThemeConfig }
  | { id: string; type: 'chart'; chartType: ChartType; categories: string[]; series: ChartSeries[]; caption?: string; sourceNote?: string; styleOverride?: ThemeConfig }
  | { id: string; type: 'table'; columns: string[]; rows: Array<Array<string | number>>; sourceNote?: string; styleOverride?: ThemeConfig }
  | { id: string; type: 'quote'; text: string; attribution?: string; sourceNote?: string; styleOverride?: ThemeConfig }
  | { id: string; type: 'code'; text: string; language?: string; sourceNote?: string; styleOverride?: ThemeConfig }
  | { id: string; type: 'image'; src: string; alt?: string; caption?: string; fit?: 'contain' | 'cover'; sourceNote?: string; styleOverride?: ThemeConfig };

export interface FreeformOverlay {
  id: string;
  type: 'text' | 'image' | 'shape';
  x: number;
  y: number;
  w: number;
  h: number;
  rotation?: number;
  color?: string;
  text?: string;
  src?: string;
  alt?: string;
  shape?: 'rect' | 'roundRect' | 'ellipse';
}

export interface SlideNode {
  id: string;
  chapter?: string;
  layout: SlideLayoutId;
  kicker?: string;
  title: string;
  subtitle?: string;
  blocks: ContentBlock[];
  overlays?: FreeformOverlay[];
  customHtml?: string;
  speakerNotes?: string;
  styleOverride?: ThemeConfig;
}

export interface AgentSessionBinding {
  id: string;
  workspaceSubdir: string;
  runId: string;
  skillKey: string;
}

export interface ImageContextItem {
  id: string;
  data_url: string;
  mime_type: string;
  name?: string;
  metadata?: Record<string, unknown>;
}

export interface GenerationStep {
  id: string;
  label: string;
  detail: string;
  status: 'pending' | 'active' | 'done' | 'error';
}

export interface AgentStreamEntry {
  id: string;
  timestamp: number;
  role: 'status' | 'tool' | 'text' | 'error';
  title: string;
  detail?: string;
}

export interface GenerationState {
  active: boolean;
  current: string;
  message: string;
  progressDone: number;
  progressTotal: number;
  steps: GenerationStep[];
  events: AgentStreamEntry[];
}

export interface LayoutIssue {
  type: 'canvas_overflow' | 'block_overlap';
  severity: 'warn' | 'error';
  blockIds: string[];
  label: string;
  edges?: string[];
  overflowPx?: number;
  overlapRatio?: number;
  overlapAreaPx?: number;
  message: string;
}

export interface LayoutAuditReport {
  ok: boolean;
  totalIssues: number;
  overflowCount: number;
  overlapCount: number;
  affectedBlockIds: string[];
  issues: LayoutIssue[];
}

export interface DeckSnapshot {
  schemaVersion: 2;
  id: string;
  title: string;
  language: string;
  aspectRatio: '16:9';
  status: 'planning' | 'outline_ready' | 'complete';
  theme: ThemeConfig;
  fontFamily: 'sans' | 'serif';
  imageMode: ImageMode;
  slideTarget: number;
  outline: OutlineCard[];
  slide_order: string[];
  slides: SlideNode[];
  agentSession: AgentSessionBinding;
  referenceImages: ImageContextItem[];
  promptDraft: string;
  lastSubmittedPrompt: string;
  updatedAt: number;
}

export interface HistoryItem {
  id: string;
  title: string;
  updatedAt: number;
  slideCount: number;
  reason?: string;
  prompt?: string;
  snapshot: DeckSnapshot;
}

export interface ExportDiagnosticsSummary {
  severity: 'ok' | 'degrade' | 'error';
  message: string;
  details: string[];
}

export interface CommandBarState {
  open: boolean;
  scope: 'slide' | 'block';
  slideId?: string;
  blockId?: string;
}
