import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HarnessBrandIcon } from './HarnessBrandIcon';

describe('HarnessBrandIcon', () => {
  it('renders the box-free Flint brand glyph for built-in, freehand, and kernel presets', () => {
    for (const harnessKey of ['builtin', 'standard', 'freehand', 'kernel:code', 'flint:custom', undefined]) {
      const html = renderToStaticMarkup(<HarnessBrandIcon harnessKey={harnessKey} size={15} />);
      expect(html).toContain('data-harness-icon="flint"');
      expect(html).toContain('<svg');
      expect(html).toContain('data-flint-brand-variant="glyph"');
      expect(html).not.toContain('<rect');
    }
  });

  it('renders official product brand icons for known external harnesses', () => {
    const antigravityHtml = renderToStaticMarkup(<HarnessBrandIcon harnessKey="acp:antigravity" size={15} />);
    expect(antigravityHtml).toContain('data-harness-icon="antigravity"');
    expect(antigravityHtml).toContain('/assets/ecosystem-compatibility/antigravity.png');

    const ompHtml = renderToStaticMarkup(<HarnessBrandIcon harnessKey="acp:omp" size={15} />);
    expect(ompHtml).toContain('data-harness-icon="omp"');
    expect(ompHtml).toContain('/assets/ecosystem-compatibility/omp.svg');

    const claudeHtml = renderToStaticMarkup(<HarnessBrandIcon harnessKey="claude-code" size={15} />);
    expect(claudeHtml).toContain('data-harness-icon="claude-code"');
    expect(claudeHtml).toContain('/assets/ecosystem-compatibility/claude-code.svg');

    const codexHtml = renderToStaticMarkup(<HarnessBrandIcon harnessKey="codex" size={15} />);
    expect(codexHtml).toContain('data-harness-icon="codex"');
    expect(codexHtml).toContain('/assets/ecosystem-compatibility/codex-icon.svg');

    const dshHtml = renderToStaticMarkup(<HarnessBrandIcon harnessKey="deepseek-harness" size={15} />);
    expect(dshHtml).toContain('data-harness-icon="dsh"');
    expect(dshHtml).toContain('/assets/ecosystem-compatibility/deepseek-harness.svg');
  });

  it('renders a clean initial letter glyph for unknown custom harnesses', () => {
    const html = renderToStaticMarkup(
      <HarnessBrandIcon harnessKey="acp:my-custom-agent" label="My Custom Agent" size={15} />,
    );
    expect(html).toContain('data-harness-icon="fallback"');
    expect(html).toContain('>M<');
  });
});
