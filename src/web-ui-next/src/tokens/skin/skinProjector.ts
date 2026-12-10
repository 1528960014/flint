import { sanitizeSkinCss } from './skinCssSanitizer';
import { resolveSkinColors } from './skinParser';
import {
  LEGACY_BOOTSTRAP_CSS_MIRROR,
  SKIN_ROLES,
  SKIN_ROLE_CSS_VARS,
  type AppearanceMode,
  type FlintSkin,
  type SkinColors,
} from './skinRoles';

const SKIN_STYLE_ATTR = 'data-flint-skin-css';

export interface BootstrapAppearanceSnapshot {
  id: string;
  mode: AppearanceMode;
  locale: string;
  nativeSidebarMaterial: boolean;
}

export interface ProjectSkinResult {
  mode: AppearanceMode;
  colors: SkinColors;
  sanitizedCss: string;
}

export function readBootstrapAppearanceSnapshot(): BootstrapAppearanceSnapshot {
  const globalObj = globalThis as Record<string, unknown>;
  const appearance = globalObj.__OPENBITFUN_BOOTSTRAP_APPEARANCE__ as
    | { id?: string; isLight?: boolean; nativeSidebarMaterial?: boolean }
    | undefined;
  const rawId = globalObj.__OPENBITFUN_BOOTSTRAP_APPEARANCE_ID__;
  const rawLocale = globalObj.__OPENBITFUN_BOOTSTRAP_LOCALE__;

  const id =
    typeof rawId === 'string' && rawId.trim()
      ? rawId.trim()
      : typeof appearance?.id === 'string' && appearance.id.trim()
        ? appearance.id.trim()
        : 'flint-obsidian';

  const mode: AppearanceMode = appearance?.isLight ? 'light' : 'dark';
  const locale = typeof rawLocale === 'string' && rawLocale.trim() ? rawLocale.trim() : 'zh-CN';
  const nativeSidebarMaterial = Boolean(appearance?.nativeSidebarMaterial);

  return { id, mode, locale, nativeSidebarMaterial };
}

export function projectSkinToDocument(
  skin: FlintSkin,
  mode: AppearanceMode,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): ProjectSkinResult {
  const colors = resolveSkinColors(skin, mode);
  const sanitizedCss = skin.css ? sanitizeSkinCss(skin.css, ':root') : '';

  if (!doc?.documentElement) {
    return { mode, colors, sanitizedCss };
  }

  const root = doc.documentElement;
  root.setAttribute('data-flint-skin', skin.name);
  root.setAttribute('data-color-scheme', mode);
  root.style.colorScheme = mode;
  root.setAttribute('data-openbitfun-appearance-mode', mode);

  for (const role of SKIN_ROLES) {
    const value = colors[role];
    root.style.setProperty(SKIN_ROLE_CSS_VARS[role], value);
    const legacyVar = LEGACY_BOOTSTRAP_CSS_MIRROR[role];
    if (legacyVar) {
      root.style.setProperty(legacyVar, value);
    }
  }

  let styleEl = doc.head?.querySelector<HTMLStyleElement>(`style[${SKIN_STYLE_ATTR}]`) ?? null;
  if (sanitizedCss) {
    if (!styleEl && doc.head) {
      styleEl = doc.createElement('style');
      styleEl.setAttribute(SKIN_STYLE_ATTR, 'true');
      doc.head.appendChild(styleEl);
    }
    if (styleEl) {
      styleEl.textContent = sanitizedCss;
    }
  } else if (styleEl) {
    styleEl.remove();
  }

  return { mode, colors, sanitizedCss };
}
