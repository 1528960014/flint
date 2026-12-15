import { Platform, useColorScheme } from 'react-native';
import { DARK_COLORS, LIGHT_COLORS, type ThemeColors } from './tokens';

export interface AppTheme {
  mode: 'dark' | 'light';
  isDark: boolean;
  colors: ThemeColors;
  monoFont: string;
}

const MONO_FONT = Platform.select({
  android: 'monospace',
  ios: 'Menlo',
  default: 'monospace',
}) ?? 'monospace';

export function useTheme(): AppTheme {
  const scheme = useColorScheme();
  const isDark = scheme !== 'light';
  return {
    mode: isDark ? 'dark' : 'light',
    isDark,
    colors: isDark ? DARK_COLORS : LIGHT_COLORS,
    monoFont: MONO_FONT,
  };
}
