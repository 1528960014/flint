import Color from 'colorjs.io';
import { describe, expect, it } from 'vitest';
import { BUILTIN_SKINS, SKIN_ROLES, SKIN_ROLE_CSS_VARS, projectSkinToDocument, resolveSkinMode } from '../index';

const modes = ['light', 'dark'] as const;
const ids = ['flint-paper', 'flint-obsidian', 'flint-prism-crystal', 'flint-prism-obsidian', 'flint-prism-warm', 'flint-prism-alabaster'];
const ratio = (ink: string | Color, ground: string | Color) => new Color(ink).contrastWCAG21(ground);
describe('desktop materials follow the existing 21-role projection', () => {
  for (const id of ids) {
    it.each(modes)(id + ' / %s: maps every role, including necessary text/edge pairs', mode => {
      const skin = BUILTIN_SKINS[id]!;
      const doc = document.implementation.createHTMLDocument();
      const { colors: c } = projectSkinToDocument(skin, resolveSkinMode(skin, mode), doc);
      expect(doc.documentElement.dataset.colorScheme).toBe(mode);
      for (const role of SKIN_ROLES) expect(doc.documentElement.style.getPropertyValue(SKIN_ROLE_CSS_VARS[role])).toBe(c[role]);

      const controlEdge = new Color(c.surface).mix(c.textMuted, .82, { space: 'srgb' });
      for (const ground of [c.canvas, c.sidebar, c.surface, c.surfaceElevated]) {
        expect(ratio(c.text, ground)).toBeGreaterThanOrEqual(4.5);
        expect(ratio(c.textMuted, ground)).toBeGreaterThanOrEqual(4.5);
        expect(ratio(c.accent, ground)).toBeGreaterThanOrEqual(3);
        expect(ratio(controlEdge, ground)).toBeGreaterThanOrEqual(3);
      }
      expect(ratio(c.accentForeground, c.accent)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(c.text, c.selection)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(c.text, c.messageSurface)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(c.text, c.codeBackground)).toBeGreaterThanOrEqual(4.5);
      for (const ground of [c.canvas, c.sidebar, c.surface, c.surfaceElevated,
        c.selection, c.messageSurface, c.userMessageSurface, c.codeBackground]) {
        for (const ink of [c.text, c.textMuted, c.accent, c.info, c.success, c.warning, c.danger]) {
          expect(ratio(ink, ground), `${ink} on ${ground}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      for (const ground of [c.canvas, c.sidebar, c.surface, c.surfaceElevated]) {
        for (const tone of [c.danger, c.warning, c.info, c.success, c.accent]) {
          const tint = new Color(ground).mix(tone, .05, { space: 'srgb' });
          for (const ink of [tone, c.textMuted, c.text]) expect(ratio(ink, tint)).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  }
  it('switches the actual cool Prism roles in place, without leaving stale portal colors', () => {
    const skin = BUILTIN_SKINS['flint-prism-obsidian']!;
    const doc = document.implementation.createHTMLDocument();
    const dark = projectSkinToDocument(skin, 'dark', doc);
    const light = projectSkinToDocument(skin, 'light', doc);
    expect(dark.colors.canvas).not.toBe(light.colors.canvas);
    expect(light.colors.sidebar).toBe(BUILTIN_SKINS['flint-prism-crystal']!.colors.sidebar);
    expect(doc.documentElement.style.getPropertyValue('--flint-surface-elevated')).toBe(light.colors.surfaceElevated);
    expect(doc.documentElement.style.getPropertyValue('--openbitfun-color-surface-chrome')).toBe(light.colors.sidebar);
  });
});
