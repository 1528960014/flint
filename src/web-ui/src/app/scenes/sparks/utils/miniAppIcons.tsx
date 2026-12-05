import React from 'react';
import { Icon, type IconName, type IconSize, type IconSource } from '@openbitfun/ui';
import pptLiveShowcase from '@/assets/miniapps/showcases/ppt-live.webp';
import regexPlaygroundShowcase from '@/assets/miniapps/showcases/regex-playground.webp';
import {
  getSkeuoIconUrl,
  isSkeuoIcon,
  parseSkeuoIconId,
  SPARK_SKEUO_ICON_PREFIX,
} from './sparkSkeuoIconCatalog';
import {
  Aperture,
  BarChart3,
  BookOpen,
  Bot,
  Box,
  Brain,
  Calculator,
  Calendar,
  Camera,
  CheckSquare,
  Clipboard,
  Clock,
  Code,
  Coins,
  Compass,
  Cpu,
  Database,
  FileCode,
  FileText,
  Flame,
  Folder,
  Gamepad2,
  GitPullRequest,
  Globe,
  Grid3x3,
  Heart,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  ListTodo,
  MessageSquare,
  Music,
  Palette,
  PenTool,
  PieChart,
  Presentation,
  Regex,
  Rocket,
  Search,
  Share2,
  Shield,
  Sparkles,
  Star,
  Swords,
  Table,
  Terminal,
  Timer,
  Video,
  Wifi,
  Workflow,
  Wrench,
  Zap,
  type LucideIcon,
} from 'lucide-react';

const MINI_APP_CATALOG: Record<string, IconName> = {
  AppWindow: 'floating-window',
  Globe: 'browser',
  Image: 'image',
  Settings: 'settings',
  Sparkles: 'spark',
  Terminal: 'terminal',
};

const ICON_GRADIENTS = [
  'linear-gradient(135deg, color-mix(in srgb, var(--openbitfun-color-accent-hover) 35%, transparent) 0%, color-mix(in srgb, var(--openbitfun-color-accent-secondary) 25%, transparent) 100%)',
  'linear-gradient(135deg, color-mix(in srgb, var(--openbitfun-color-status-success-content) 30%, transparent) 0%, color-mix(in srgb, var(--openbitfun-color-accent-hover) 25%, transparent) 100%)',
  'linear-gradient(135deg, color-mix(in srgb, var(--openbitfun-color-status-warning-content) 30%, transparent) 0%, color-mix(in srgb, var(--openbitfun-color-status-danger-content) 20%, transparent) 100%)',
  'linear-gradient(135deg, color-mix(in srgb, var(--openbitfun-color-accent-secondary) 35%, transparent) 0%, color-mix(in srgb, var(--openbitfun-color-status-danger-content) 20%, transparent) 100%)',
  'linear-gradient(135deg, color-mix(in srgb, var(--openbitfun-domain-generative-ui) 30%, transparent) 0%, color-mix(in srgb, var(--openbitfun-color-accent-hover) 25%, transparent) 100%)',
  'linear-gradient(135deg, color-mix(in srgb, var(--openbitfun-color-status-danger-content) 25%, transparent) 0%, color-mix(in srgb, var(--openbitfun-color-status-warning-content) 20%, transparent) 100%)',
];

const MINI_APP_ICONS = {
  Aperture,
  BarChart: BarChart3,
  BarChart3,
  BookOpen,
  Bot,
  Box,
  Brain,
  Calculator,
  Calendar,
  Camera,
  CheckSquare,
  Clipboard,
  Clock,
  Code,
  Coins,
  Compass,
  Cpu,
  Database,
  FileCode,
  FileText,
  Flame,
  Folder,
  Gamepad: Gamepad2,
  Gamepad2,
  GitPullRequest,
  Globe,
  Grid3x3,
  Heart,
  Image: ImageIcon,
  Layers,
  LayoutGrid,
  ListTodo,
  MessageSquare,
  Music,
  Palette,
  PenTool,
  PieChart,
  Presentation,
  Regex,
  Rocket,
  Search,
  Share2,
  Shield,
  Sparkles,
  Star,
  Swords,
  Table,
  Terminal,
  Timer,
  Video,
  Wifi,
  Workflow,
  Wrench,
  Zap,
} satisfies Record<string, LucideIcon>;

const BUILTIN_MINI_APP_SHOWCASE_ASSETS: Readonly<Record<string, string>> = {
  'builtin-ppt-live': pptLiveShowcase,
  'builtin-regex-playground': regexPlaygroundShowcase,
};

export function getMiniAppShowcaseAsset(id: string): string | undefined {
  return BUILTIN_MINI_APP_SHOWCASE_ASSETS[id];
}

export { isSkeuoIcon, parseSkeuoIconId, getSkeuoIconUrl };

export function isEmojiIcon(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 10) return false;
  if (trimmed.toLowerCase().startsWith(SPARK_SKEUO_ICON_PREFIX)) return false;
  return !/^[a-zA-Z0-9_-]+$/.test(trimmed);
}

const SIZE_PX_MAP: Partial<Record<IconSize, number>> = {
  '2xs': 10,
  xs: 12,
  sm: 14,
  md: 16,
  lg: 20,
};

export function renderMiniAppIcon(name: string, size: number | IconSize = 28): React.ReactNode {
  const trimmed = (name || '').trim();
  const skeuoId = parseSkeuoIconId(trimmed);
  if (skeuoId) {
    const px = typeof size === 'number' ? size : (SIZE_PX_MAP[size] ?? 20);
    return (
      <img
        className="miniapp-icon-skeuo"
        src={getSkeuoIconUrl(skeuoId)}
        alt=""
        aria-hidden="true"
        draggable={false}
        decoding="async"
        loading="lazy"
        style={{
          width: `${px}px`,
          height: `${px}px`,
          objectFit: 'contain',
          display: 'block',
          userSelect: 'none',
          pointerEvents: 'none',
        }}
      />
    );
  }

  if (isEmojiIcon(trimmed)) {
    const px = typeof size === 'number' ? size : (SIZE_PX_MAP[size] ?? 20);
    return (
      <span
        className="miniapp-icon-emoji"
        aria-hidden="true"
        style={{
          fontSize: `${Math.round(px * 0.94)}px`,
          lineHeight: 1,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          userSelect: 'none',
        }}
      >
        {trimmed}
      </span>
    );
  }

  const key = trimmed
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('') as keyof typeof MINI_APP_ICONS;
  const catalogName = MINI_APP_CATALOG[key];
  const LucideGlyph = MINI_APP_ICONS[key];
  const iconSource: IconSource = catalogName
    ? { name: catalogName }
    : { glyph: LucideGlyph ?? Box };

  const style = typeof size === 'number' ? { width: size, height: size } : undefined;
  const iconSize: IconSize = typeof size === 'number' ? 'lg' : size;

  return (
    <Icon
      {...iconSource}
      size={iconSize}
      style={style}
    />
  );
}

export function getMiniAppIconGradient(icon: string): string {
  const idx = (icon.charCodeAt(0) || 0) % ICON_GRADIENTS.length;
  return ICON_GRADIENTS[idx];
}

export const SPARK_CATEGORIES = [
  'all',
  'productivity',
  'utilities',
  'developer',
  'entertainment',
  'creative',
  'data',
  'education',
  'other',
] as const;

export type SparkCategory = (typeof SPARK_CATEGORIES)[number];

const CATEGORY_ALIASES: Readonly<Record<string, Exclude<SparkCategory, 'all'>>> = {
  productivity: 'productivity',
  efficiency: 'productivity',
  office: 'productivity',
  效率: 'productivity',
  办公: 'productivity',
  utilities: 'utilities',
  utility: 'utilities',
  tool: 'utilities',
  tools: 'utilities',
  实用工具: 'utilities',
  工具: 'utilities',
  developer: 'developer',
  dev: 'developer',
  development: 'developer',
  code: 'developer',
  coding: 'developer',
  开发: 'developer',
  开发工具: 'developer',
  entertainment: 'entertainment',
  game: 'entertainment',
  games: 'entertainment',
  gaming: 'entertainment',
  fun: 'entertainment',
  游戏: 'entertainment',
  娱乐: 'entertainment',
  creative: 'creative',
  design: 'creative',
  media: 'creative',
  创意: 'creative',
  设计: 'creative',
  data: 'data',
  analytics: 'data',
  数据: 'data',
  education: 'education',
  learning: 'education',
  study: 'education',
  教育: 'education',
  学习: 'education',
  other: 'other',
  其他: 'other',
};

export function normalizeSparkCategory(raw?: string | null): Exclude<SparkCategory, 'all'> {
  const key = (raw || '').trim().toLowerCase();
  if (!key) return 'other';
  return CATEGORY_ALIASES[key] ?? CATEGORY_ALIASES[(raw || '').trim()] ?? 'other';
}
