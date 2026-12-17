import React, { useId } from 'react';

export type VibeProviderBrand =
  | 'all'
  | 'antigravity'
  | 'codex'
  | 'claude'
  | 'grok'
  | 'kimi'
  | 'minimax'
  | 'deepseek'
  | 'gemini'
  | 'generic';

export function detectProviderBrand(nameOrKey: string): VibeProviderBrand {
  const s = nameOrKey.toLowerCase();
  if (s === '__all__' || s === 'all') return 'all';
  if (/\bnot[-_\s]?antigravity\b/.test(s)) return 'generic';
  if (s.includes('antigravity') || /\bagy\b/.test(s)) return 'antigravity';
  if (s.includes('codex') || s.includes('openai') || s.includes('gpt')) return 'codex';
  if (s.includes('claude') || s.includes('anthropic')) return 'claude';
  if (s.includes('grok') || s.includes('xai')) return 'grok';
  if (s.includes('kimi') || s.includes('moonshot')) return 'kimi';
  if (s.includes('minimax') || /\bmmx\b/.test(s)) return 'minimax';
  if (s.includes('deepseek') || /\bdsh\b/.test(s)) return 'deepseek';
  if (s.includes('gemini') || s.includes('google')) return 'gemini';
  return 'generic';
}

export function shortProviderTag(nameOrKey: string | null | undefined): string {
  if (!nameOrKey) return 'Local';
  const brand = detectProviderBrand(nameOrKey);
  switch (brand) {
    case 'antigravity': return 'Agy';
    case 'codex': return 'Codex';
    case 'claude': return 'Claude';
    case 'grok': return 'Grok';
    case 'kimi': return 'Kimi';
    case 'minimax': return 'MiniMax';
    case 'deepseek': return 'DeepSeek';
    case 'gemini': return 'Gemini';
    default:
      return nameOrKey.length > 10 ? `${nameOrKey.slice(0, 9)}…` : nameOrKey;
  }
}

const MONOGRAM_COLORS = [
  'var(--openbitfun-color-accent-default, currentColor)',
  'var(--openbitfun-color-identity-project-blue, currentColor)',
  'var(--openbitfun-color-identity-project-cyan, currentColor)',
  'var(--openbitfun-color-identity-project-purple, currentColor)',
  'var(--openbitfun-color-identity-project-orange, currentColor)',
] as const;

function colorForLabel(label: string): string {
  let hash = 0;
  for (let i = 0; i < label.length; i += 1) {
    hash = (hash * 31 + label.charCodeAt(i)) >>> 0;
  }
  return MONOGRAM_COLORS[hash % MONOGRAM_COLORS.length];
}

export const VibeProviderIcon: React.FC<{ brand: VibeProviderBrand; label?: string; size?: number }> = ({
  brand,
  label,
  size = 16,
}) => {
  const uid = useId().replace(/:/g, '');

  switch (brand) {
    case 'all':
      return (
        <svg viewBox="0 0 20 20" width={size} height={size} fill="none" aria-hidden="true">
          <rect x="2.5" y="2.5" width="6.2" height="6.2" rx="1.8" fill="var(--openbitfun-color-accent-default, currentColor)" />
          <rect x="11.3" y="2.5" width="6.2" height="6.2" rx="1.8" fill="currentColor" opacity="0.82" />
          <rect x="2.5" y="11.3" width="6.2" height="6.2" rx="1.8" fill="currentColor" opacity="0.82" />
          <rect x="11.3" y="11.3" width="6.2" height="6.2" rx="1.8" fill="currentColor" opacity="0.35" />
        </svg>
      );
    case 'antigravity': {
      const gradId = `vb-agy-grad-${uid}`;
      return (
        <svg viewBox="0 0 20 20" width={size} height={size} fill="none" aria-hidden="true">
          <defs>
            <linearGradient id={gradId} x1="3" y1="16" x2="17" y2="3" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#3B82F6" />
              <stop offset="52%" stopColor="#10B981" />
              <stop offset="100%" stopColor="#F59E0B" />
            </linearGradient>
          </defs>
          <path
            d="M4.2 15.8C5.9 10.1 8.1 4.2 10 4.2C11.9 4.2 14.1 10.1 15.8 15.8C13.9 13.7 12.1 12.6 10 12.6C7.9 12.6 6.1 13.7 4.2 15.8Z"
            fill={`url(#${gradId})`}
          />
          <circle cx="10" cy="7.8" r="1.45" fill="#FFFFFF" />
        </svg>
      );
    }
    case 'codex':
      return (
        <svg viewBox="0 0 20 20" width={size} height={size} fill="none" aria-hidden="true">
          <circle cx="10" cy="10" r="7.2" fill="#10A37F" opacity="0.16" />
          <path
            d="M10 3.6L15.2 6.6V13.4L10 16.4L4.8 13.4V6.6L10 3.6Z"
            stroke="#10A37F"
            strokeWidth="1.85"
            strokeLinejoin="round"
          />
          <circle cx="10" cy="10" r="2.2" fill="#10A37F" />
        </svg>
      );
    case 'claude':
      return (
        <svg viewBox="0 0 20 20" width={size} height={size} fill="none" aria-hidden="true">
          <circle cx="10" cy="10" r="7.6" fill="#D97757" opacity="0.14" />
          <path
            d="M10 3.2V16.8M3.2 10H16.8M5.2 5.2L14.8 14.8M14.8 5.2L5.2 14.8"
            stroke="#D97757"
            strokeWidth="1.95"
            strokeLinecap="round"
          />
          <circle cx="10" cy="10" r="2.2" fill="#D97757" />
        </svg>
      );
    case 'grok':
      return (
        <svg viewBox="0 0 20 20" width={size} height={size} fill="none" aria-hidden="true">
          <circle cx="10" cy="10" r="6.8" stroke="currentColor" strokeWidth="1.8" />
          <path d="M5.4 14.6L14.8 5.2" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
        </svg>
      );
    case 'kimi':
      return (
        <svg viewBox="0 0 20 20" width={size} height={size} fill="none" aria-hidden="true">
          <path d="M5.5 4.2V15.8M14.2 4.4L7.2 10L14.5 15.8" stroke="#2563EB" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="14.2" cy="4.4" r="1.4" fill="#38BDF8" />
        </svg>
      );
    case 'minimax':
      return (
        <svg viewBox="0 0 20 20" width={size} height={size} fill="none" aria-hidden="true">
          <path d="M3.6 14.8V6.2L7.6 11.4L10 8.2L12.4 11.4L16.4 6.2V14.8" stroke="#EC4899" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'deepseek':
      return (
        <svg viewBox="0 0 20 20" width={size} height={size} fill="none" aria-hidden="true">
          <circle cx="10" cy="10" r="7" fill="#4D6BFE" opacity="0.16" />
          <path d="M6.4 11.5C6.8 8.3 9.2 6.2 12.6 6.4C14.2 8.2 13.7 12.2 10.6 13.6C8.8 14.4 6.1 13.6 6.4 11.5Z" fill="#4D6BFE" />
          <circle cx="11.2" cy="9.1" r="1" fill="#FFFFFF" />
        </svg>
      );
    case 'gemini':
      return (
        <svg viewBox="0 0 20 20" width={size} height={size} fill="none" aria-hidden="true">
          <path d="M10 2.5C10.9 7.1 12.9 9.1 17.5 10C12.9 10.9 10.9 12.9 10 17.5C9.1 12.9 7.1 10.9 2.5 10C7.1 9.1 9.1 7.1 10 2.5Z" fill="#4F46E5" />
        </svg>
      );
    default: {
      const ch = (label?.trim() || 'A').slice(0, 1).toUpperCase();
      const bg = colorForLabel(label || 'custom');
      return (
        <span
          style={{
            width: `${size}px`,
            height: `${size}px`,
            borderRadius: '5px',
            background: bg,
            color: 'var(--openbitfun-color-content-on-dark)',
            fontSize: 'var(--openbitfun-type-micro-font-size)',
            fontWeight: 'var(--openbitfun-font-weight-bold)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            lineHeight: 1,
          }}
          aria-hidden="true"
        >
          {ch}
        </span>
      );
    }
  }
};
