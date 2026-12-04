// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(async () => true),
  render: vi.fn(async () => ({
    svg: [
      '<svg xmlns="http://www.w3.org/2000/svg">',
      '<style>.nodeLabel{fill:#fff}</style>',
      '<g class="node">',
      '<foreignObject x="10" y="20" width="120" height="40">',
      '<div xmlns="http://www.w3.org/1999/xhtml"><span>燧石 · Flint</span></div>',
      '</foreignObject>',
      '</g>',
      '<g class="node">',
      '<text><tspan>星火 Sparks 2.0</tspan></text>',
      '</g>',
      '<g transform="translate(40,80)">',
      '<foreignObject width="120" height="40">',
      '<div xmlns="http://www.w3.org/1999/xhtml"><span>Centered label</span></div>',
      '</foreignObject>',
      '</g>',
      '<image href="x" onerror="alert(1)"/>',
      '<script>alert(1)</script>',
      '<a href="javascript:alert(1)"><text>link</text></a>',
      '</svg>',
    ].join(''),
  })),
}));

vi.mock('mermaid', () => ({ default: mermaid }));
vi.mock('../appearance/mermaidAppearance', () => ({
  getMermaidConfig: () => ({
    flowchart: { htmlLabels: true },
    class: { htmlLabels: true },
    state: { htmlLabels: true },
    sequence: { htmlLabels: true },
    er: { htmlLabels: true },
    themeVariables: { textColor: '#fff' },
  }),
}));

import { MermaidService } from './MermaidService';

it('forces native SVG labels and preserves visible text while stripping executable SVG', async () => {
  const svg = await MermaidService.getInstance().renderDiagram(
    'flowchart LR\n  A["燧石 · Flint"] --> B["<img src=x onerror=alert(1)> 安全检查"]\n  B --> C["星火 Sparks 2.0"]',
  );

  expect(mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({
    securityLevel: 'strict',
    htmlLabels: false,
    flowchart: expect.objectContaining({ htmlLabels: false }),
    class: expect.objectContaining({ htmlLabels: false }),
    state: expect.objectContaining({ htmlLabels: false }),
    sequence: expect.objectContaining({ htmlLabels: false }),
    er: expect.objectContaining({ htmlLabels: false }),
  }));
  expect(svg).toContain('燧石 · Flint');
  expect(svg).toContain('星火 Sparks 2.0');
  expect(svg).toMatch(/<text[^>]*x="60"[^>]*y="20"[^>]*>Centered label<\/text>/);
  expect(svg).not.toMatch(/foreignObject/i);
  expect(svg).not.toMatch(/onerror/i);
  expect(svg).not.toMatch(/<script/i);
  expect(svg).not.toMatch(/javascript:/i);
  expect(svg).not.toMatch(/alert\(/i);
});
