const palette = ([canvas, surface, ink, muted, primary, accent, border]) => Object.freeze({ canvas, surface, ink, muted, primary, accent, border });
const cjk = 'Microsoft YaHei, PingFang SC, Noto Sans CJK SC, sans-serif';
const preset = (name, zh, light, dark, density, surfaceStyle, radius, heading = cjk, colorMode = 'light') => Object.freeze({
  names: Object.freeze({ 'en-US': name, 'zh-CN': zh }), colorMode,
  light: palette(light.split(' ')), dark: palette(dark.split(' ')), density, surfaceStyle, radius,
  typography: Object.freeze({ headingFont: heading, bodyFont: cjk, monoFont: 'Consolas, Microsoft YaHei, monospace', scale: density }),
});

export const THEME_PRESETS = Object.freeze({
  'clean-business': preset('Clean Business', '简洁商务', '#FAFAF7 #F3F2EF #111111 #65645F #1E293B #0F766E #D6D5CD', '#111716 #1C2522 #F5F5F4 #B5C2BD #99F6E4 #5EEAD4 #394A44', 'spacious', 'flat', 'sm'),
  'insight-report': preset('Insight Report', '洞察汇报', '#FFFFFF #F1F5F9 #1F2937 #526176 #1E3A8A #B91C1C #CFD8E3', '#101928 #1A2639 #F1F5F9 #B6C4D9 #93C5FD #FCA5A5 #354962', 'compact', 'bordered', 'sm'),
  'minimal-gallery': preset('Minimal Gallery', '画廊极简', '#FAFAFA #EFEFEF #171717 #595959 #242424 #6D28D9 #D2D2D2', '#141414 #222222 #FAFAFA #BDBDBD #EEEEEE #C4B5FD #414141', 'spacious', 'flat', 'none'),
  'bold-editorial': preset('Bold Editorial', '大胆叙事', '#FFF6EE #F9E8DD #251512 #71564F #941C21 #9D3820 #DEBDB0', '#221211 #38201E #FFF1E6 #DEB6A8 #FFA8A5 #FDBA74 #663C35', 'standard', 'bordered', 'none', `Georgia, ${cjk}`),
  'yellow-magazine': preset('Yellow Magazine', '亮黄杂志', '#FFF9D9 #FCE77A #25210F #5F5127 #503400 #8D3800 #C8AD43', '#26200E #373017 #FFF6CA #CFBF8A #FDE047 #FDBA74 #615326', 'standard', 'bordered', 'sm', `Georgia, ${cjk}`),
  'pink-pop': preset('Pink Pop', '粉色波普', '#FFF3F8 #FCE1EF #40142E #795367 #972250 #6238AD #EAB3D0', '#291425 #401C36 #FDF1F8 #E2B5D0 #F9A8D4 #C4B5FD #713356', 'spacious', 'elevated', 'lg'),
  'creative-studio': preset('Creative Studio', '创意工作室', '#F7F4FE #EDE6FB #252040 #5D5473 #5535A0 #166A61 #D5C6EB', '#1B162B #2A2140 #F7F1FF #C5B7DE #C4B5FD #5EEAD4 #4D4165', 'spacious', 'elevated', 'md'),
  'retro-pop': preset('Retro Pop', '复古波普', '#FFF1DF #F4DFBD #312318 #68503A #A2351A #145950 #D6B789', '#2B1E16 #422D20 #FFF0DA #D7B794 #FDBA74 #86EFAC #755335', 'standard', 'bordered', 'md', `Georgia, ${cjk}`),
  'dark-neon': preset('Dark Neon', '暗夜霓虹', '#F3FAFB #DFF2F4 #13232E #405967 #155E75 #7E3BA3 #B9DDE2', '#0A111F #142137 #F2FAFF #A7C4D9 #67E8F9 #F0ABFC #2D4561', 'standard', 'glass', 'md', cjk, 'dark'),
  'obsidian-tech': preset('Obsidian Tech', '黑曜科技', '#F1F5FB #E2EAF6 #182539 #4E617B #1D4E94 #0E6656 #BECCDE', '#10141E #1A2230 #E9F1FF #AFBFD5 #93C5FD #6EE7B7 #384760', 'compact', 'bordered', 'sm', cjk, 'dark'),
});

export const DEFAULT_THEME_PRESET = 'clean-business';
export const THEME_PRESET_IDS = Object.freeze(Object.keys(THEME_PRESETS));
export const PALETTE_KEYS = Object.freeze(Object.keys(THEME_PRESETS[DEFAULT_THEME_PRESET].light));

export function resolveThemeTokens(theme = {}, styleOverride = {}) {
  const presetId = styleOverride.presetId ?? theme.presetId ?? DEFAULT_THEME_PRESET;
  const id = Object.hasOwn(THEME_PRESETS, presetId) ? presetId : DEFAULT_THEME_PRESET;
  const base = THEME_PRESETS[id];
  const colorMode = styleOverride.colorMode ?? theme.colorMode ?? base.colorMode;
  const density = styleOverride.density ?? theme.density ?? base.density;
  return {
    presetId: id, colorMode, density,
    palette: { ...base[colorMode === 'dark' ? 'dark' : 'light'], ...theme.palette, ...styleOverride.palette },
    typography: { ...base.typography, scale: density, ...theme.typography, ...styleOverride.typography },
    surfaceStyle: styleOverride.surfaceStyle ?? theme.surfaceStyle ?? base.surfaceStyle,
    radius: styleOverride.radius ?? theme.radius ?? base.radius,
  };
}
