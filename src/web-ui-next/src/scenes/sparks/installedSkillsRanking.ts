import type { SkillItemView } from '@/domains/stores/orchestrationStore';
import type { SkillReceipt } from './skillMarket';

export type InstalledCategoryCode =
  | 'ai-agents'
  | 'frontend-design'
  | 'backend-arch'
  | 'dev-debug'
  | 'ops-security'
  | 'data-db'
  | 'automation-tools'
  | 'content-growth'
  | 'business-commerce'
  | 'mobile-frontier';

export type InstalledSortMode = 'comprehensive' | 'status' | 'scope' | 'name';
export type InstalledStatusFilter = 'all' | 'enabled' | 'disabled';

export interface InstalledCategoryMeta {
  code: InstalledCategoryCode;
  name: string;
  color: string;
}

export const INSTALLED_CATEGORIES: readonly InstalledCategoryMeta[] = [
  { code: 'ai-agents', name: 'AI 与智能体', color: '#a78bfa' },
  { code: 'frontend-design', name: '前端与 UI 设计', color: '#38bdf8' },
  { code: 'backend-arch', name: '后端与架构', color: '#60a5fa' },
  { code: 'dev-debug', name: '研发与调试', color: '#34d399' },
  { code: 'ops-security', name: '运维与安全', color: '#f97316' },
  { code: 'data-db', name: '数据与数据库', color: '#2dd4bf' },
  { code: 'automation-tools', name: '效率与自动化', color: '#8ac5c0' },
  { code: 'content-growth', name: '内容与增长', color: '#f472b6' },
  { code: 'business-commerce', name: '商业与电商', color: '#fbbf24' },
  { code: 'mobile-frontier', name: '移动 / 游戏与前沿', color: '#c084fc' },
];

export const INSTALLED_CATEGORY_MAP: ReadonlyMap<InstalledCategoryCode, InstalledCategoryMeta> =
  new Map(INSTALLED_CATEGORIES.map(c => [c.code, c]));

const CATEGORY_RULES: ReadonlyArray<{ code: InstalledCategoryCode; pattern: RegExp }> = [
  {
    code: 'ai-agents',
    pattern:
      /\b(agent|llm|prompt|rag|embedding|vector|claude|openai|gemini|gpt|mcp|swarm|subagent|find[-_\s]?skills|writing[-_\s]?skills|skill[-_\s]?creator)\b|智能体|提示词|大模型/i,
  },
  {
    code: 'frontend-design',
    pattern:
      /\b(react|vue|svelte|next\.?js|nuxt|tailwind|css|html|ui|ux|figma|canvas|design|theme|skin|palette|typography|frontend|svg|mermaid|chart)\b|前端|设计|配色|画布|视觉/i,
  },
  {
    code: 'data-db',
    pattern:
      /\b(sql|postgres|mysql|sqlite|mongo|redis|prisma|drizzle|database|analytics|etl|pandas|excel|csv|bi|warehouse)\b|数据库|数据|表格/i,
  },
  {
    code: 'ops-security',
    pattern:
      /\b(docker|kubernetes|k8s|nginx|terraform|ansible|ci\/?cd|deploy|devops|linux|shell|ssh|security|audit|tls|ssl|auth|oauth|cloud|aws|vercel)\b|运维|部署|安全|容器/i,
  },
  {
    code: 'dev-debug',
    pattern:
      /\b(git|commit|push|pr|test|testing|vitest|jest|playwright|e2e|review|debug|debugging|verify|verification|lint|refactor|spark[-_\s]?dev|tdd)\b|调试|测试|评审|验证|提交|排错/i,
  },
  {
    code: 'backend-arch',
    pattern:
      /\b(api|graphql|grpc|rest|backend|microservice|architecture|rust|golang|go|java|spring|fastapi|express|nest|email|mailtrap|webhook|queue)\b|后端|架构|接口|服务/i,
  },
  {
    code: 'content-growth',
    pattern:
      /\b(ppt|pptx|slide|doc|docx|pdf|markdown|writing|copywriting|seo|blog|translate|translation|newsletter|video|social|marketing)\b|文档|写作|翻译|幻灯片|内容|增长/i,
  },
  {
    code: 'business-commerce',
    pattern:
      /\b(stripe|payment|invoice|shopify|commerce|crm|sales|finance|accounting|pricing|product|prd|roadmap)\b|商业|电商|支付|财务|产品/i,
  },
  {
    code: 'mobile-frontier',
    pattern:
      /\b(ios|swift|android|kotlin|flutter|react[-_\s]?native|unity|godot|game|web3|blockchain|3d|webgl|xr|iot)\b|移动|游戏|小程序/i,
  },
];

export function classifyInstalledSkill(
  skill: Pick<SkillItemView, 'name' | 'key' | 'description'>,
): InstalledCategoryCode {
  const haystack = `${skill.name} ${skill.key} ${skill.description}`;
  for (const rule of CATEGORY_RULES) {
    if (rule.pattern.test(haystack)) return rule.code;
  }
  return 'automation-tools';
}

export interface RankedInstalledSkill {
  skill: SkillItemView;
  receipt?: SkillReceipt;
  category: InstalledCategoryCode;
  score: number;
  globalRank: number;
  categoryRank: number;
}

export function installedRankBadgeClass(rank: number): string {
  if (rank === 1) {
    return 'border-amber-500/45 bg-amber-500/15 text-amber-700 dark:border-amber-400/50 dark:text-amber-300';
  }
  if (rank === 2) {
    return 'border-slate-400/45 bg-slate-400/15 text-slate-700 dark:border-slate-300/40 dark:text-slate-200';
  }
  if (rank === 3) {
    return 'border-orange-500/40 bg-orange-500/15 text-orange-700 dark:border-orange-400/45 dark:text-orange-300';
  }
  return 'border-border bg-surface text-text-muted';
}

export function rankInstalledSkillsNext(
  skills: readonly SkillItemView[],
  receiptByKey: ReadonlyMap<string, SkillReceipt>,
  sortMode: InstalledSortMode = 'comprehensive',
): RankedInstalledSkill[] {
  const scored = skills.map(skill => {
    const receipt = receiptByKey.get(skill.key);
    const category = classifyInstalledSkill(skill);
    let score = 0;
    if (!skill.disabled) score += 1000;
    if (skill.level === 'project') score += 120;
    else score += 80;
    if (receipt?.installationId) score += 90;
    else if (receipt && !receipt.isBuiltin) score += 60;
    else score += 40;
    if (skill.description.trim().length > 10) score += 20;
    return { skill, receipt, category, score };
  });

  const cmpName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });

  scored.sort((left, right) => {
    switch (sortMode) {
      case 'status':
        return (
          Number(left.skill.disabled) - Number(right.skill.disabled) ||
          right.score - left.score ||
          cmpName(left.skill.name, right.skill.name)
        );
      case 'scope':
        return (
          Number(right.skill.level === 'project') - Number(left.skill.level === 'project') ||
          right.score - left.score ||
          cmpName(left.skill.name, right.skill.name)
        );
      case 'name':
        return cmpName(left.skill.name, right.skill.name);
      case 'comprehensive':
      default:
        return right.score - left.score || cmpName(left.skill.name, right.skill.name);
    }
  });

  const perCategory = new Map<InstalledCategoryCode, number>();
  return scored.map((entry, idx) => {
    const nextCatRank = (perCategory.get(entry.category) ?? 0) + 1;
    perCategory.set(entry.category, nextCatRank);
    return {
      ...entry,
      globalRank: idx + 1,
      categoryRank: nextCatRank,
    };
  });
}
