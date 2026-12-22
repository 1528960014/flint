import { THEME_PRESETS, THEME_PRESET_IDS, resolveThemeTokens } from './ir/deck-ir-themes.js';

export const STYLE_PRESET_UI_KEYS = THEME_PRESET_IDS;

const LEGACY_STYLE_METADATA = {
  // === 商务/极简 ===
  'clean-business': {
    styleKey: 'clean-business',
    names: { 'en-US': 'Clean Business', 'zh-CN': '简洁商务' },
    descriptions: {
      'en-US': 'Calm editorial product-doc: warm canvas, charcoal type, one restrained accent, typography-led',
      'zh-CN': '平静编辑感产品文档：暖白画布、炭黑字阶、单一克制强调色，排版即视觉',
    },
    fontFamily: 'sans',
    keywords: /business|clean|professional|商务|简洁|专业|企业/,
  },

  'insight-report': {
    styleKey: 'insight-report',
    names: { 'en-US': 'Insight Report', 'zh-CN': '洞察汇报' },
    descriptions: {
      'en-US': 'Analytical memo on a slide: full sentences, explicit frameworks, evidence-dense tables',
      'zh-CN': '分析备忘录上墙：完整论证、显性框架、满版证据，像尽调附录而非 bullet 演讲',
    },
    fontFamily: 'sans',
    keywords: /insight|consult|academic|research|whitepaper|due.*diligence|洞察|咨询|学术|调研|详尽|深度分析|尽调/,
  },

  'minimal-gallery': {
    styleKey: 'minimal-gallery',
    names: { 'en-US': 'Monochrome Minimal', 'zh-CN': '黑白极简' },
    descriptions: {
      'en-US': 'Strict grid, monochrome palette, gallery-grade whitespace',
      'zh-CN': '严格网格，黑白灰层级，画册级留白',
    },
    fontFamily: 'sans',
    keywords: /minimal|gallery|portfolio|grid|swiss|photo.*book|origami|极简|画廊|作品集|网格|画册|摄影|折纸/,
  },

  // === 编辑/杂志 ===
  'bold-editorial': {
    styleKey: 'bold-editorial',
    names: { 'en-US': 'Black-White-Red', 'zh-CN': '黑白红大字' },
    descriptions: {
      'en-US': 'Oversized black type on white, red accents, asymmetric editorial grid',
      'zh-CN': '白底黑色大字，红色点缀，非对称编辑排版',
    },
    fontFamily: 'sans',
    keywords: /editorial|newspaper|bold.*type|fashion|headline|black.*white.*red|报纸|编辑|大字|头条|时尚|黑白红/,
  },

  'yellow-magazine': {
    styleKey: 'yellow-magazine',
    names: { 'en-US': 'Yellow Magazine', 'zh-CN': '黄底黑字杂志' },
    descriptions: {
      'en-US': 'High-impact yellow background, black type, handwritten accents',
      'zh-CN': '高识别度黄底黑字，手写点缀，强烈杂志感',
    },
    fontFamily: 'sans',
    keywords: /yellow|handwritten|magazine|黄黑|黄底|手写|杂志/,
  },

  'pink-pop': {
    styleKey: 'pink-pop',
    names: { 'en-US': 'Pink Pop', 'zh-CN': '粉色波普' },
    descriptions: {
      'en-US': 'Matte pink canvas, refined magazine or street pop energy',
      'zh-CN': '哑光粉底，精致杂志或街头波普两种力度',
    },
    fontFamily: 'sans',
    keywords: /pink|feminine|cute|street.*pop|粉色|粉底|女性|街头|潮流/,
  },

  // === 创意/艺术 ===
  'creative-studio': {
    styleKey: 'creative-studio',
    names: { 'en-US': 'Black-Orange Studio', 'zh-CN': '黑橙创意' },
    descriptions: {
      'en-US': 'White canvas, black type, blood-orange accents, agency sharpness',
      'zh-CN': '白底黑字血橙强调，干练时尚的创意机构风',
    },
    fontFamily: 'sans',
    keywords: /studio|creative|agency|orange|黑橙|创意|机构/,
  },

  'retro-pop': {
    styleKey: 'retro-pop',
    names: { 'en-US': 'Retro Poster Pop', 'zh-CN': '复古海报波普' },
    descriptions: {
      'en-US': 'Vintage tones, poster-grade type, playful pop-art collage',
      'zh-CN': '复古色调，海报级排版，大胆波普拼贴',
    },
    fontFamily: 'sans',
    keywords: /retro|poster|pop.*art|vintage|sculpture|classical|复古|海报|波普|怀旧|雕塑|古典/,
  },

  'dark-neon': {
    styleKey: 'dark-neon',
    names: { 'en-US': 'Dark Neon', 'zh-CN': '暗黑霓虹' },
    descriptions: {
      'en-US': 'Deep dark canvas with neon accents: glitch art or neon blueprint',
      'zh-CN': '深色背景霓虹强调，故障艺术或霓虹制图',
    },
    fontFamily: 'sans',
    keywords: /dark|glitch|cyber|neon|tech.*art|blueprint|暗黑|故障|赛博|霓虹|科技|制图/,
  },

  // === 信息图 ===
  'pop-infographic': {
    styleKey: 'pop-infographic',
    names: { 'en-US': 'Pop Infographic', 'zh-CN': '波普信息图' },
    descriptions: {
      'en-US': 'Vivid pink and cyan, organic shapes or retro pixels, data-forward',
      'zh-CN': '鲜艳粉青配色，有机形态或复古像素，信息图语汇',
    },
    colorMode: 'light',
    palette: {
      background: '#ffffff',
      ink: '#171717',
      muted: '#525252',
      primary: '#ec4899',
      accent: '#06b6d4',
      panel: '#f0fdfa',
    },
    fontFamily: 'sans',
    density: 'standard',
    keywords: /infographic|data|pixel|dev|vitamin|pop|信息图|数据|像素|开发者|波普/,
  },
};

const legacyPalette = (palette) => ({
  background: palette.canvas, panel: palette.surface,
  ink: palette.ink, muted: palette.muted, primary: palette.primary, accent: palette.accent,
});

export const STYLE_PRESETS = Object.fromEntries(THEME_PRESET_IDS.map((id) => {
  const metadata = LEGACY_STYLE_METADATA[id] || {
    styleKey: id, names: THEME_PRESETS[id].names,
    descriptions: { 'en-US': 'Slate panels, ice-blue highlights and disciplined data typography', 'zh-CN': '深岩面板、冰蓝强调与克制的数据字阶' },
    fontFamily: 'sans', keywords: /obsidian|黑曜/,
  };
  const tokens = resolveThemeTokens({ presetId: id });
  return [id, { ...metadata, colorMode: tokens.colorMode, density: tokens.density,
    palette: legacyPalette(THEME_PRESETS[id].light), paletteDark: legacyPalette(THEME_PRESETS[id].dark) }];
}));
// Old saved decks may explicitly use this id; keep it readable, not in the v2 gallery.
STYLE_PRESETS['pop-infographic'] = LEGACY_STYLE_METADATA['pop-infographic'];

export const DEFAULT_STYLE_PRESET = 'clean-business';

export function normalizeStylePresetKey(key) {
  return typeof key === 'string' && Object.hasOwn(STYLE_PRESETS, key) ? key : DEFAULT_STYLE_PRESET;
}

export function getStylePreset(key) {
  return STYLE_PRESETS[normalizeStylePresetKey(key)];
}

const DEFAULT_DARK_PALETTE = {
  background: '#111111',
  ink: '#F5F5F4',
  muted: '#A8A29E',
  primary: '#93C5FD',
  accent: '#2DD4BF',
  panel: '#1C1C1C',
};

/**
 * Resolve slide CSS palette for the user's colorMode. Light mode uses the preset
 * palette; dark mode inverts semantic roles so prompt hex values match colorMode.
 */
export function resolveStylePalette(preset, colorMode = 'light') {
  const base = preset?.palette || {};
  if (colorMode !== 'dark') {
    return { ...base };
  }
  if (preset?.paletteDark && typeof preset.paletteDark === 'object') {
    return { ...preset.paletteDark };
  }
  return {
    background: DEFAULT_DARK_PALETTE.background,
    ink: DEFAULT_DARK_PALETTE.ink,
    muted: DEFAULT_DARK_PALETTE.muted,
    primary: base.primary || DEFAULT_DARK_PALETTE.primary,
    accent: base.accent || DEFAULT_DARK_PALETTE.accent,
    panel: DEFAULT_DARK_PALETTE.panel,
  };
}

function resolveLocale(locale) {
  return locale === 'zh-CN' ? 'zh-CN' : 'en-US';
}

export function getStylePresetDisplayName(key, locale) {
  const preset = getStylePreset(key);
  const lang = resolveLocale(locale);
  return preset.names[lang] || preset.names['en-US'];
}

export function resolveStylePresetFromKeywords(text) {
  const raw = String(text || '').toLowerCase();
  for (const [key, preset] of Object.entries(STYLE_PRESETS)) {
    if (preset.keywords && preset.keywords.test(raw)) {
      return key;
    }
  }
  return DEFAULT_STYLE_PRESET;
}

export function getAllStylePresets(locale) {
  const lang = resolveLocale(locale);
  return STYLE_PRESET_UI_KEYS
    .filter((key) => STYLE_PRESETS[key])
    .map((key) => {
      const preset = STYLE_PRESETS[key];
      return {
        key,
        displayName: preset.names[lang] || preset.names['en-US'],
        description: preset.descriptions[lang] || preset.descriptions['en-US'],
        colorMode: preset.colorMode,
      };
    });
}
