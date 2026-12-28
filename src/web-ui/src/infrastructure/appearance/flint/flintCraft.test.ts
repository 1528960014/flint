import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const constitutionCss = readFileSync(
  fileURLToPath(new URL('../../../app/styles/constitution.scss', import.meta.url)),
  'utf8',
);
const craftCss = readFileSync(
  fileURLToPath(new URL('./flintCraft.css', import.meta.url)),
  'utf8',
);
const geometryCss = readFileSync(
  fileURLToPath(new URL('./flintGeometry.css', import.meta.url)),
  'utf8',
);
const prismOpticsCss = readFileSync(
  fileURLToPath(new URL('./prismOptics.css', import.meta.url)),
  'utf8',
);
const globalCss = readFileSync(
  fileURLToPath(new URL('../../../app/styles/global.scss', import.meta.url)),
  'utf8',
);

describe('Flint macOS craft & interaction physics contract', () => {
  it('defines centralized spring motion tokens and honors prefers-reduced-motion', () => {
    expect(constitutionCss).toContain('--flint-ease-spring:');
    expect(constitutionCss).toContain('--flint-ease-snappy:');
    expect(constitutionCss).toContain('--flint-ease-gentle:');
    expect(constitutionCss).toContain('--flint-ease-exit:');
    expect(constitutionCss).toContain('--flint-dur-fast: 140ms;');
    expect(constitutionCss).toContain('--flint-dur-mid: 220ms;');
    expect(constitutionCss).toContain('--flint-dur-slow: 280ms;');
    expect(constitutionCss).toContain('--flint-dur-panel: var(--flint-dur-slow);');
    expect(constitutionCss).toContain('@media (prefers-reduced-motion: reduce)');
    expect(constitutionCss).toContain('--flint-press-scale: 1;');
    expect(craftCss).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('calibrates dual-layer shadows and specular hairlines separately for dark and light modes', () => {
    expect(constitutionCss).toContain(':root[data-openbitfun-appearance-mode=\'light\']');
    expect(constitutionCss).toContain('--flint-specular-top:');
    expect(constitutionCss).toContain('--flint-shadow-card:');
    expect(constitutionCss).toContain('--flint-shadow-composer:');
    expect(constitutionCss).toContain('--flint-shadow-floating:');
    // Must never embed raw hex or rgba color literals; all colors derive from semantic tokens.
    expect(constitutionCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(constitutionCss).not.toMatch(/\brgba?\(/i);
    expect(craftCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(craftCss).not.toMatch(/\brgba?\(/i);
  });

  it('guards vibrancy backdrop-filters with @supports and reduced-transparency fallbacks', () => {
    expect(craftCss).toContain('@supports ((-webkit-backdrop-filter: blur(1px)) or (backdrop-filter: blur(1px)))');
    expect(craftCss).toContain('@media (prefers-reduced-transparency: reduce), (prefers-contrast: more)');
    expect(craftCss).toContain('backdrop-filter: none;');
    // Prism optics must also zero --flint-backdrop-floating under reduced-transparency,
    // high-contrast, and reduced-blur so its later stylesheet cascade cannot re-enable blur.
    expect(prismOpticsCss).toMatch(
      /@media \(prefers-reduced-transparency: reduce\), \(prefers-contrast: more\)\s*\{[\s\S]*?:root\[data-openbitfun-appearance\^='flint-prism-'\]\s*\{[\s\S]*?--flint-backdrop-floating:\s*none;/,
    );
    expect(prismOpticsCss).toMatch(
      /:root\[data-openbitfun-appearance\^='flint-prism-'\]\[data-contrast='high'\]\s*\{[\s\S]*?--flint-backdrop-floating:\s*none;/,
    );
    expect(prismOpticsCss).toMatch(
      /:root\[data-openbitfun-appearance\^='flint-prism-'\]\[data-flint-prism-reduced-blur='on'\]\s*\{[\s\S]*?--flint-backdrop-floating:\s*none;/,
    );
  });

  it('provides concentric radii and a GPU-composited Plan armed Ember breathing aura', () => {
    expect(geometryCss).toContain('--openbitfun-overlay-menu-surface-radius: 12px;');
    expect(geometryCss).toContain('--openbitfun-overlay-menu-item-radius: 8px;');
    expect(geometryCss).toContain('--openbitfun-control-composer-surface-radius: 14px;');
    expect(craftCss).toContain('[data-openbitfun-part=\'planToggle\'][data-openbitfun-state=\'armed\']');
    expect(craftCss).toContain('@keyframes flint-plan-ember-breathe');
  });

  it('aligns top navigation row press physics with assistant rows without hover clobbering active', () => {
    expect(craftCss).toContain(
      "[data-openbitfun-appearance^='flint-'] .openbitfun-nav-panel__top-action-btn:hover:not(.is-active):not(:active):not(:disabled)",
    );
    expect(craftCss).toContain(
      "[data-openbitfun-appearance^='flint-'] .openbitfun-nav-panel__top-action-btn:active:not(:disabled)",
    );
    expect(craftCss).toContain('transform: scale(var(--flint-press-scale-row));');
    expect(craftCss).toContain('background: var(--openbitfun-color-action-neutral-surface-hover);');
  });

  it('styles the composer send button as a concentric 9px keycap with decoupled danger cancel state', () => {
    expect(craftCss).toContain(
      "[data-openbitfun-appearance^='flint-'] .openbitfun-chat-input__send-button[data-openbitfun-component='icon-button']",
    );
    expect(craftCss).toContain('border-radius: 9px;');
    expect(craftCss).toContain(
      "[data-openbitfun-part='sendButton'][data-openbitfun-action='cancel'] .openbitfun-chat-input__send-button[data-openbitfun-component='icon-button']",
    );
    expect(craftCss).toContain('@keyframes flint-stop-square-pulse');
  });

  it('styles the composer plus trigger as an 8px tactile keycap that rotates 45deg when open', () => {
    expect(craftCss).toContain(
      "[data-openbitfun-appearance^='flint-'] .openbitfun-chat-input__agent-boost-add[data-openbitfun-component='icon-button']",
    );
    expect(craftCss).toContain('border-radius: 8px;');
    expect(craftCss).toContain(
      "[data-openbitfun-part='boostTrigger'][data-openbitfun-state='open'] .openbitfun-chat-input__agent-boost-add[data-openbitfun-component='icon-button'] [data-openbitfun-part='icon']",
    );
    expect(craftCss).toContain('transform: rotate(45deg);');
  });

  it('defines Arc spring shell curve, tonal classic topbar step, and elastic classic tab indicator', () => {
    expect(constitutionCss).toContain('--flint-ease-arc:');
    expect(constitutionCss).toContain('--flint-topbar-surface:');
    expect(craftCss).toContain(
      ":root[data-openbitfun-appearance^='flint-']:not([data-openbitfun-appearance^='flint-prism-']):not([data-openbitfun-skin-id]) .openbitfun-app-layout:not([data-openbitfun-background-media='video']) .openbitfun-scene-top-bar",
    );
    expect(craftCss).toContain('transform: scaleX(0.32);');
    expect(craftCss).toContain('transform: scaleX(1);');
    expect(craftCss).toContain("[data-openbitfun-component='tab-group'] [role='tab']::after,");
  });

  it('refines chat reading hierarchy, concentric code blocks, floating bands, and Prism bubble optics', () => {
    expect(craftCss).toContain('@keyframes flint-band-reveal');
    expect(craftCss).toContain('--_thinking-fold-ease: var(--flint-ease-spring);');
    expect(craftCss).toContain(
      "[data-openbitfun-appearance^='flint-'] .flow-thinking-item:not([data-thinking-viewport]) .thinking-expand-container--open .thinking-content",
    );
    expect(geometryCss).toContain(
      "[data-openbitfun-appearance^='flint-'] .markdown-renderer :is(pre:not(:has(.code-block-wrapper, .mermaid-block)), .code-block-wrapper)",
    );
    expect(geometryCss).toContain('border-radius: var(--openbitfun-radius-lg);');
    expect(prismOpticsCss).toContain(
      ":root[data-openbitfun-appearance^='flint-prism-'] .user-message-item__surface,",
    );
    expect(prismOpticsCss).toContain(
      ":root[data-openbitfun-appearance^='flint-prism-'] .markdown-renderer .code-block-wrapper,",
    );
  });

  it('extends Prism optical surfaces to Super Agent and Settings without legacy home surfaces', () => {
    expect(prismOpticsCss).toContain(":root[data-openbitfun-appearance^='flint-prism-'] .sa2-mc-node,");
    expect(prismOpticsCss).toContain(":root[data-openbitfun-appearance^='flint-prism-'] .openbitfun-settings-modal__surface");
    expect(prismOpticsCss).not.toContain('.flint-home__');
  });

  it('disables transitions as well as animations under prefers-reduced-motion', () => {
    const reducedMotionBlock = globalCss.slice(globalCss.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reducedMotionBlock).toContain('animation-duration: 0.01ms !important;');
    expect(reducedMotionBlock).toContain('transition-duration: 0.01ms !important;');
  });
});
