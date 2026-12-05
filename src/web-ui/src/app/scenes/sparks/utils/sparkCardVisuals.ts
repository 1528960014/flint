import type { MiniAppMeta } from '@/infrastructure/api/service-api/MiniAppAPI';
import { isEmojiIcon, isSkeuoIcon } from './miniAppIcons';

export type SparkIconKind = 'skeuo' | 'emoji' | 'glyph';

export type SparkIconPalette =
  | 'indigo'
  | 'sky'
  | 'emerald'
  | 'amber'
  | 'rose'
  | 'violet'
  | 'teal'
  | 'orange';

const PALETTES: readonly SparkIconPalette[] = [
  'indigo',
  'sky',
  'emerald',
  'amber',
  'rose',
  'violet',
  'teal',
  'orange',
];

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Derive a deterministic icon palette from app identity + icon name rather than
 * category, so adjacent apps in the same category stay visually distinct.
 */
export function resolveSparkIconPalette(app: Pick<MiniAppMeta, 'id' | 'icon'>): SparkIconPalette {
  const seed = `${app.id}:${app.icon || 'box'}`;
  return PALETTES[fnv1a(seed) % PALETTES.length];
}

export function isSparkEmojiIcon(icon?: string): boolean {
  return isEmojiIcon(icon || '');
}

export function resolveSparkIconKind(icon?: string): SparkIconKind {
  if (isSkeuoIcon(icon)) return 'skeuo';
  if (isEmojiIcon(icon || '')) return 'emoji';
  return 'glyph';
}

/**
 * Format a relative last-opened timestamp for subtle card metadata.
 */
export function formatSparkRelativeTime(timestampMs: number, language: string, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  const isZh = language.toLowerCase().startsWith('zh');

  if (diffSec < 60) return isZh ? '刚刚使用' : 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return isZh ? `${diffMin} 分钟前` : `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return isZh ? `${diffHr} 小时前` : `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return isZh ? `${diffDay} 天前` : `${diffDay}d ago`;
  const diffMonth = Math.floor(diffDay / 30);
  return isZh ? `${diffMonth} 个月前` : `${diffMonth}mo ago`;
}
