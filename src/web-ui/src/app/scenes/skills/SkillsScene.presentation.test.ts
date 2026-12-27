import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function readSibling(filename: string): string {
  return readFileSync(
    fileURLToPath(new URL(filename, import.meta.url)),
    'utf8',
  ).replace(/\r\n/g, '\n');
}

describe('Skills scene presentation', () => {
  it('keeps the installed grouped shelves in the shared page scroll region without forced installed pagination', () => {
    const source = readSibling('./SkillsScene.tsx');

    expect(source).toContain('<ScrollArea className="skills-scene__scroll" ref={scrollRef}>');
    expect(source).not.toMatch(/<ScrollArea\s+className="skills-main__/);
    expect(source).toContain('className="skills-shelves"');
    expect(source).toContain('className="skills-recent-strip"');
    expect(source).toContain('groupedShelves.map');
    // Marketplace renders modular Skill Store v2; installed uses smooth grouped scroll.
    expect(source).toContain('<SkillStore');
    expect(source).not.toContain('<SkillsPagination');
  });

  it('uses an airy responsive 4->3->2->1 gallery grid and compact list mode aligned with Spark', () => {
    const stylesheet = readSibling('./SkillsScene.scss');
    const gridStart = stylesheet.indexOf('.skills-main__grid,');
    const gridEnd = stylesheet.indexOf('.skills-card-skeleton {', gridStart);

    expect(stylesheet).toContain('1380px');
    expect(stylesheet.slice(gridStart, gridEnd)).toContain('grid-template-columns: repeat(4, minmax(0, 1fr));');
    expect(stylesheet.slice(gridStart, gridEnd)).toContain('.skills-main__grid--list');
    expect(stylesheet.slice(gridStart, gridEnd)).not.toContain('overflow:');
    expect(stylesheet).toContain('scrollbar-gutter: stable both-edges;');
    expect(stylesheet).toContain('@container skills-content (max-width: 1080px)');
    expect(stylesheet).toContain('@container skills-content (max-width: 760px)');
    expect(stylesheet).toContain('@container skills-content (max-width: 520px)');
    expect(stylesheet).toContain('grid-template-columns: minmax(0, 1fr);');
  });

  it('uses a Spark-aligned centered hero header, compact search bar, and quiet inline meta triggers', () => {
    const stylesheet = readSibling('./SkillsScene.scss');
    const source = readSibling('./SkillsScene.tsx');
    const titleStart = stylesheet.indexOf('.skills-scene__title {');
    const titleEnd = stylesheet.indexOf('\n}', titleStart);

    expect(stylesheet.slice(titleStart, titleEnd)).toContain('text-align: center;');
    expect(source).toContain('className="skills-hero"');
    expect(source).toContain('className="skills-hero__wordmark"');
    expect(source).toContain('className="skills-hero__search-box"');
    expect(source).toContain('className="skills-scene__market-button"');
    expect(source).toContain('skills-hero__diag-trigger');
    expect(source).not.toContain('NavigationPanel');
    expect(source).not.toContain('skills-navigation');
  });

  it('uses a borderless category bar with Spark-style high-contrast active pill and grid/list view switcher', () => {
    const stylesheet = readSibling('./SkillsScene.scss');
    const source = readSibling('./SkillsScene.tsx');

    expect(source).toContain('className="skills-toolbar"');
    expect(source).toContain('className="skills-toolbar__pill');
    expect(source).toContain('className="skills-toolbar__view-switch"');
    expect(stylesheet).toContain('background: var(--openbitfun-color-content-primary);');
    expect(stylesheet).toContain('color: var(--openbitfun-color-surface-scene);');
    // Lightweight section headers without colored icon boxes or verbose subtitles.
    expect(source).not.toContain('skills-shelf__icon');
    expect(source).not.toContain('skills-shelf__desc');
  });

  it('presents add skill as the same compact primary action used across gallery scenes', () => {
    const source = readSibling('./SkillsScene.tsx');
    const actionStart = source.indexOf('className="skills-controls__add"');
    const actionEnd = source.indexOf('</Button>', actionStart);
    const action = source.slice(actionStart, actionEnd);

    expect(actionStart).toBeGreaterThan(-1);
    expect(action).toContain('variant="primary"');
    expect(action).toContain('size="sm"');
    expect(action).toContain('leadingIcon={<Icon name="plus" size="sm" />}');
    expect(action).toContain("{t('toolbar.addTooltip')}");
  });

  it('keeps cards clean at rest with crisp Windows typography and hover-revealed floating actions', () => {
    const stylesheet = readSibling('./SkillsScene.scss');
    const cardStyles = readSibling('./components/SkillCard.scss');
    const card = readSibling('./components/SkillCard.tsx');

    expect(stylesheet).toContain('.skills-page .skill-groups {');
    expect(stylesheet).toContain('--skill-groups-inline-inset: 0px;');
    expect(stylesheet).toContain('-webkit-font-smoothing: auto;');
    expect(stylesheet).toContain('font-synthesis-weight: none;');
    expect(cardStyles).toContain('-webkit-font-smoothing: auto;');
    expect(cardStyles).toContain('font-synthesis-weight: none;');
    expect(card).toContain("lines={layout === 'list' ? 1 : 2}");
    // Hover-revealed floating action pill avoids visual clutter at rest.
    expect(cardStyles).toContain('.skills-card__float-actions {');
    expect(cardStyles).toContain('opacity: 0;');
  });

  it('keeps destructive delete actions in the detail dialog while exposing hover quick-try and toggle affordances', () => {
    const source = readSibling('./SkillsScene.tsx');
    const card = readSibling('./components/SkillCard.tsx');

    expect(source.match(/<SkillCard\b/g)).toHaveLength(1);
    expect(source).toContain('<SkillStore');
    expect(card).toContain('skills-card__float-actions');
    expect(card).toContain('skills-card__try-btn');
    expect(source).not.toContain('data-openbitfun-part="installedCardDelete"');
    expect(source).toContain('data-openbitfun-part="detailStatus"');
    expect(source).toContain('installed.handleGlobalSkillToggle(selectedInstalledSkill, event.target.checked)');
    expect(source).toContain('setDeleteTarget(selectedInstalledSkill)');
  });
});
