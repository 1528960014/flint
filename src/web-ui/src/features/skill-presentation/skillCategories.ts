import type { LucideIcon } from 'lucide-react';
import {
  BookOpen,
  CheckCircle2,
  Code2,
  Compass,
  FileText,
  Globe,
  Palette,
  Server,
  Sparkles,
} from 'lucide-react';

export type SkillCategoryId =
  | 'ai'
  | 'browser'
  | 'coding'
  | 'testing'
  | 'office'
  | 'design'
  | 'devops'
  | 'planning'
  | 'general';

export const SKILL_CATEGORY_ORDER: readonly SkillCategoryId[] = [
  'ai',
  'coding',
  'design',
  'browser',
  'testing',
  'office',
  'devops',
  'planning',
  'general',
] as const;

export interface SkillCategoryDefinition {
  id: SkillCategoryId;
  labelKey: string;
  fallbackLabelZh: string;
  fallbackLabelEn: string;
  icon: LucideIcon;
}

export const SKILL_CATEGORIES: Record<SkillCategoryId, SkillCategoryDefinition> = {
  ai: {
    id: 'ai',
    labelKey: 'categories.scene.ai',
    fallbackLabelZh: 'AI 与智能体',
    fallbackLabelEn: 'AI & Agents',
    icon: Sparkles,
  },
  browser: {
    id: 'browser',
    labelKey: 'categories.scene.browser',
    fallbackLabelZh: '网页与桌面',
    fallbackLabelEn: 'Web & Desktop',
    icon: Globe,
  },
  coding: {
    id: 'coding',
    labelKey: 'categories.scene.coding',
    fallbackLabelZh: '编程与调试',
    fallbackLabelEn: 'Coding & Debug',
    icon: Code2,
  },
  testing: {
    id: 'testing',
    labelKey: 'categories.scene.testing',
    fallbackLabelZh: '测试与评审',
    fallbackLabelEn: 'Test & Review',
    icon: CheckCircle2,
  },
  office: {
    id: 'office',
    labelKey: 'categories.scene.office',
    fallbackLabelZh: '办公与文档',
    fallbackLabelEn: 'Docs & Office',
    icon: FileText,
  },
  design: {
    id: 'design',
    labelKey: 'categories.scene.design',
    fallbackLabelZh: '设计与画布',
    fallbackLabelEn: 'Design & Canvas',
    icon: Palette,
  },
  devops: {
    id: 'devops',
    labelKey: 'categories.scene.devops',
    fallbackLabelZh: '运维与数据库',
    fallbackLabelEn: 'DevOps & Data',
    icon: Server,
  },
  planning: {
    id: 'planning',
    labelKey: 'categories.scene.planning',
    fallbackLabelZh: '规划与协作',
    fallbackLabelEn: 'Plan & Workflow',
    icon: Compass,
  },
  general: {
    id: 'general',
    labelKey: 'categories.scene.general',
    fallbackLabelZh: '通用能力',
    fallbackLabelEn: 'General',
    icon: BookOpen,
  },
};

export function isSkillCategoryId(value: unknown): value is SkillCategoryId {
  return typeof value === 'string' && value in SKILL_CATEGORIES;
}

const BUILTIN_GROUP_TO_CATEGORY: Record<string, SkillCategoryId> = {
  'computer-use': 'browser',
  office: 'office',
  canvas: 'design',
  miniapp: 'coding',
  debugging: 'coding',
  planning: 'planning',
  coordination: 'planning',
  meta: 'planning',
};

const CATEGORY_KEYWORD_RULES: ReadonlyArray<{ category: SkillCategoryId; pattern: RegExp }> = [
  {
    category: 'ai',
    pattern: /\b(agent|agents|llm|prompt|rag|embedding|vector|openai|anthropic|claude|gemini|gpt|langchain|langgraph|autogen|crewai|mcp[-_\s]?server|find[-_\s]?skills|skill[-_\s]?finder|subagent|swarm|ai[-_\s]?assistant)\b|智能体|大模型|提示词|向量检索/i,
  },
  {
    category: 'browser',
    pattern: /\b(browser|cdp|chrome|devtools|playwright|puppeteer|slipwing|selenium|web\s*scraping|crawl|desktop\s*automation|computer[-_\s]?use|electron|slack)\b|浏览器|网页|桌面操控/i,
  },
  {
    category: 'devops',
    pattern: /\b(devops|docker|kubernetes|k8s|ci\/?cd|terraform|iac|ansible|nginx|linux|deploy|deployment|infra|infrastructure|database|sql|postgres|mysql|sqlite|oltp|redis|mongo|cloud|aws|vercel|sandbox|helm|grafana|prometheus)\b|运维|部署|数据库|容器/i,
  },
  {
    category: 'design',
    pattern: /\b(color|palette|design|ui|ux|figma|canvas|css|tailwind|typography|skin|theme|visual|svg|animation|motion|brand|layout|artifact|frontend[-_\s]?design|chart|diagram|mermaid|visualize)\b|设计|配色|色彩|画布|视觉|皮肤|主题/i,
  },
  {
    category: 'testing',
    pattern: /\b(test|testing|review|code[-_\s]?review|qa|verify|verification|audit|lint|benchmark|e2e|unit\s*test|dogfood|security[-_\s]?audit|pr[-_\s]?review)\b|测试|评审|验证|审查/i,
  },
  {
    category: 'office',
    pattern: /\b(doc|docx|word|pdf|ppt|pptx|slide|presentation|excel|xlsx|csv|spreadsheet|markdown|writing|copywriting|translate|translation|email|mail|report|resume|note|summary|research|paper|academic|latex)\b|文档|办公|表格|幻灯片|报告|翻译|写作/i,
  },
  {
    category: 'planning',
    pattern: /\b(plan|planning|roadmap|workflow|orchestrat|coordinat|brainstorm|spec|architecture|adr|skill[-_\s]?creator|writing[-_\s]?skills|meta|product|prd|agile|sprint|meeting|schedule)\b|规划|方案|协作|调度|技能编写/i,
  },
  {
    category: 'coding',
    pattern: /\b(git|commit|push|pr|pull\s*request|debug|debugging|refactor|code|coding|rust|python|typescript|javascript|react|vue|next|node|api|sdk|mcp|spark|miniapp|backend|frontend|compiler|algorithm|webmcp|client)\b|编程|开发|代码|排错|调试|提交/i,
  },
];

export function inferSkillCategory(
  name: string,
  description?: string,
  groupKey?: string | null,
): SkillCategoryId {
  const normalizedGroup = groupKey?.trim().toLowerCase();
  if (normalizedGroup && normalizedGroup in BUILTIN_GROUP_TO_CATEGORY) {
    return BUILTIN_GROUP_TO_CATEGORY[normalizedGroup];
  }

  const combined = `${name} ${description ?? ''}`;
  for (const rule of CATEGORY_KEYWORD_RULES) {
    if (rule.pattern.test(combined)) {
      return rule.category;
    }
  }

  return 'general';
}
