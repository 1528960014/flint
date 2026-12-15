export interface ThemeColors {
  bg: string;
  bgElevated: string;
  card: string;
  cardAlt: string;
  inputBg: string;
  border: string;
  borderStrong: string;
  text: string;
  textMuted: string;
  textSubtle: string;
  accent: string;
  accentSoft: string;
  accentText: string;
  success: string;
  successSoft: string;
  relay: string;
  relaySoft: string;
  warning: string;
  warningSoft: string;
  danger: string;
  dangerSoft: string;
  info: string;
  infoSoft: string;
  userBubble: string;
  userBubbleText: string;
  codeBg: string;
  codeText: string;
  tabBarBg: string;
  overlay: string;
}

export const DARK_COLORS: ThemeColors = {
  bg: '#0B0D12',
  bgElevated: '#121620',
  card: '#171C28',
  cardAlt: '#1E2536',
  inputBg: '#141925',
  border: 'rgba(255, 255, 255, 0.08)',
  borderStrong: 'rgba(255, 255, 255, 0.16)',
  text: '#F3F5F9',
  textMuted: '#A1ACBF',
  textSubtle: '#6E7A91',
  accent: '#F59E0B',
  accentSoft: 'rgba(245, 158, 11, 0.16)',
  accentText: '#FBBF24',
  success: '#10B981',
  successSoft: 'rgba(16, 185, 129, 0.15)',
  relay: '#A78BFA',
  relaySoft: 'rgba(167, 139, 250, 0.16)',
  warning: '#F59E0B',
  warningSoft: 'rgba(245, 158, 11, 0.16)',
  danger: '#F43F5E',
  dangerSoft: 'rgba(244, 63, 94, 0.16)',
  info: '#38BDF8',
  infoSoft: 'rgba(56, 189, 248, 0.15)',
  userBubble: '#243047',
  userBubbleText: '#F8FAFC',
  codeBg: '#0E1118',
  codeText: '#E2E8F0',
  tabBarBg: '#0F131C',
  overlay: 'rgba(0, 0, 0, 0.65)',
};

export const LIGHT_COLORS: ThemeColors = {
  bg: '#F6F7FA',
  bgElevated: '#FFFFFF',
  card: '#FFFFFF',
  cardAlt: '#EEF1F7',
  inputBg: '#F1F3F8',
  border: 'rgba(15, 23, 42, 0.08)',
  borderStrong: 'rgba(15, 23, 42, 0.16)',
  text: '#111827',
  textMuted: '#4B5563',
  textSubtle: '#6B7280',
  accent: '#D97706',
  accentSoft: 'rgba(217, 119, 6, 0.12)',
  accentText: '#B45309',
  success: '#059669',
  successSoft: 'rgba(5, 150, 105, 0.12)',
  relay: '#7C3AED',
  relaySoft: 'rgba(124, 58, 237, 0.12)',
  warning: '#D97706',
  warningSoft: 'rgba(217, 119, 6, 0.12)',
  danger: '#E11D48',
  dangerSoft: 'rgba(225, 29, 72, 0.12)',
  info: '#0284C7',
  infoSoft: 'rgba(2, 132, 199, 0.12)',
  userBubble: '#1E293B',
  userBubbleText: '#FFFFFF',
  codeBg: '#F1F5F9',
  codeText: '#0F172A',
  tabBarBg: '#FFFFFF',
  overlay: 'rgba(15, 23, 42, 0.45)',
};
