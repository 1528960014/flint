// @vitest-environment jsdom

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import SkillCard from './SkillCard';

vi.mock('@/infrastructure/i18n/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe('SkillCard Appearance contract', () => {
  it('uses the clean compact card for market skills while preserving pinned disabled installation actions', () => {
    const html = renderToStaticMarkup(
      <SkillCard
        name="Canvas"
        description="Create a canvas"
        iconKind="market"
        onOpenDetails={() => undefined}
        action={{
          icon: <span>Download</span>,
          label: 'Download',
          disabled: true,
          onClick: () => undefined,
        }}
      />,
    );

    expect(html).toContain('data-openbitfun-variant="market"');
    expect(html).toContain('class="skills-card"');
    expect(html).toContain('role="listitem"');
    expect(html).toContain('Create a canvas');
    expect(html).toContain('skills-card__float-actions is-pinned');
    expect(html).toContain('data-openbitfun-part="action"');
    expect(html).toContain('disabled=""');
    expect(html).not.toContain('data-openbitfun-part="footer"');
    expect(html).not.toContain('skills-card__icon');
  });

  it('keeps the resting installed card free of repetitive icons and bottom metadata noise', () => {
    const html = renderToStaticMarkup(
      <SkillCard
        name="浏览器操控"
        subtitleSlug="browser-use"
        description="通过浏览器协议直接访问网页、点击交互和提取页面内容"
        category="browser"
        sourceLabel="Cursor"
        onTrySkill={() => undefined}
        onOpenDetails={() => undefined}
      />,
    );

    expect(html).toContain('data-openbitfun-variant="skill"');
    expect(html).toContain('data-skill-category="browser"');
    expect(html).toContain('浏览器操控');
    expect(html).toContain('通过浏览器协议直接访问网页、点击交互和提取页面内容');
    expect(html).toContain('skills-card__try-btn');
    expect(html).toContain('data-openbitfun-name="arrow-right"');
    // Source badge, raw slug, and repetitive category icons are omitted from the resting card face.
    expect(html).not.toContain('skills-card__icon');
    expect(html).not.toContain('skills-card__source-tag');
    expect(html).not.toContain('skills-card__slug');
    expect(html).not.toContain('>Cursor<');
    expect(html).not.toContain('>browser-use<');
  });

  it('keeps the details action and fallback description for installed skills without a description', () => {
    const html = renderToStaticMarkup(<SkillCard name="Review" onOpenDetails={() => undefined} />);
    expect(html).toContain('data-openbitfun-variant="skill"');
    expect(html).toContain('market.item.noDescription');
    expect(html).toContain('data-openbitfun-name="arrow-right"');
    expect(html).toContain('aria-label="Review"');
  });

  it('shows subtle abnormal status tag and pins toggle when globally disabled, hiding quick-try', () => {
    const html = renderToStaticMarkup(
      <SkillCard
        name="浏览器操控"
        subtitleSlug="browser-use"
        description="通过浏览器协议直接访问网页、点击交互和提取页面内容"
        category="browser"
        sourceLabel="用户级"
        globallyDisabled
        toggle={{
          enabled: false,
          label: 'Toggle browser-use',
          onToggle: () => undefined,
        }}
        onTrySkill={() => undefined}
        onOpenDetails={() => undefined}
      />,
    );

    expect(html).toContain('data-skill-category="browser"');
    expect(html).toContain('shelf.disabledBadge');
    expect(html).toContain('skills-card__float-actions is-pinned');
    expect(html).toContain('skills-card__toggle is-pinned');
    // Disabled skills should not show the active quick-try button.
    expect(html).not.toContain('skills-card__try-btn');
  });

  it('supports compact single-line list layout', () => {
    const html = renderToStaticMarkup(
      <SkillCard
        name="系统化排错"
        description="先复现定位根因再修复，拒绝盲猜和打补丁式改代码"
        layout="list"
        onOpenDetails={() => undefined}
      />,
    );

    expect(html).toContain('skills-card skills-card--list');
  });
});
