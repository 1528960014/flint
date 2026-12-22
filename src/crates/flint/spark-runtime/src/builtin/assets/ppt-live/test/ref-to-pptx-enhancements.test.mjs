import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';

import {
  PPTX_CJK_FONT_FACE,
  ensureEastAsianFontsInZip,
  normalizeOoxmlFonts,
  resolveThemeEastAsianFont,
} from '../src/pptx-html-build.js';
import {
  auditSlideGeometry,
  buildLayoutRepairPrompt,
  computeBoxOverlap,
} from '../src/layout-audit.js';
import {
  contrastRatio,
  extractThemeFromPixels,
} from '../src/ref-to-theme.js';
import { validateThemeConfig } from '../src/ir/deck-ir-schema.js';

test('OOXML <a:ea> post-processing fills missing ea slots on latin-only rPr/defRPr and CJK runs', async () => {
  const slideXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">',
    '<p:cSld><p:spTree><p:sp><p:txBody><a:p>',
    '<a:pPr><a:defRPr sz="1800"><a:latin typeface="Arial"/></a:defRPr></a:pPr>',
    '<a:r><a:rPr lang="zh-CN" sz="2400"><a:latin typeface="Georgia"/></a:rPr><a:t>中文标题</a:t></a:r>',
    '<a:r><a:rPr lang="zh-CN"/><a:t>裸中文内容</a:t></a:r>',
    '<a:r><a:t>无属性中文</a:t></a:r>',
    '</a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
  ].join('');

  const normalized = normalizeOoxmlFonts(slideXml);
  assert.equal((normalized.match(/<a:ea typeface="Microsoft YaHei"\/>/g) || []).length, 4);
  assert.match(normalized, /<a:defRPr sz="1800"><a:latin typeface="Arial"\/><a:ea typeface="Microsoft YaHei"\/><\/a:defRPr>/);
  assert.match(normalized, /<a:rPr lang="zh-CN" sz="2400"><a:latin typeface="Georgia"\/><a:ea typeface="Microsoft YaHei"\/><\/a:rPr>/);
  assert.match(normalized, /<a:rPr lang="zh-CN"><a:ea typeface="Microsoft YaHei"\/><\/a:rPr>/);

  const zip = new JSZip();
  zip.file('ppt/slides/slide1.xml', slideXml);
  const { updatedFiles } = await ensureEastAsianFontsInZip(zip, resolveThemeEastAsianFont({
    theme: { typography: { bodyFont: 'PingFang SC, Microsoft YaHei, sans-serif' } },
  }));
  assert.equal(updatedFiles, 1);
  const resultXml = await zip.file('ppt/slides/slide1.xml').async('string');
  assert.ok(resultXml.includes(`<a:ea typeface="${PPTX_CJK_FONT_FACE}"/>`));
});

test('layout-audit detects canvas_overflow and block_overlap accurately without false positives', () => {
  assert.equal(computeBoxOverlap({ x: 0, y: 0, w: 100, h: 100 }, { x: 200, y: 200, w: 50, h: 50 }), null);

  const clean = auditSlideGeometry([
    { id: 'b1', label: '标题', x: 64, y: 48, w: 1152, h: 80 },
    { id: 'b2', label: '左卡', x: 64, y: 160, w: 560, h: 480 },
    { id: 'b3', label: '右卡', x: 656, y: 160, w: 560, h: 480 },
    { id: 'bg', kind: 'background', x: 0, y: 0, w: 1280, h: 720 },
  ]);
  assert.equal(clean.ok, true);
  assert.equal(clean.totalIssues, 0);

  const broken = auditSlideGeometry([
    { id: 'b1', label: '溢出卡', x: 1000, y: 100, w: 340, h: 200 },
    { id: 'b2', label: '重叠A', x: 100, y: 200, w: 300, h: 200 },
    { id: 'b3', label: '重叠B', x: 200, y: 250, w: 300, h: 200 },
    { id: 'child', label: '子块', parentId: 'b2', x: 110, y: 210, w: 70, h: 35 },
  ]);
  assert.equal(broken.ok, false);
  assert.equal(broken.overflowCount, 1);
  assert.equal(broken.overlapCount, 1);
  assert.deepEqual(new Set(broken.affectedBlockIds), new Set(['b1', 'b2', 'b3']));

  const prompt = buildLayoutRepairPrompt('核心指标页', broken);
  assert.match(prompt, /溢出卡/);
  assert.match(prompt, /重叠A × 重叠B/);
});

test('ref-to-theme extracts valid WCAG-readable light and dark ThemeConfig from pixel buffers', () => {
  const makeBuffer = (width, height, paint) => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const [r, g, b, a = 255] = paint(x, y, width, height);
        const i = (y * width + x) * 4;
        data[i] = r;
        data[i + 1] = g;
        data[i + 2] = b;
        data[i + 3] = a;
      }
    }
    return data;
  };

  // Light editorial canvas with teal primary & coral accent
  const lightPixels = makeBuffer(32, 32, (x, y) => {
    if (x < 6 && y < 12) return [15, 118, 110];
    if (x > 26 && y < 10) return [217, 119, 6];
    return [248, 247, 242];
  });
  const lightTheme = extractThemeFromPixels(lightPixels, 32, 32);
  assert.doesNotThrow(() => validateThemeConfig(lightTheme));
  assert.equal(lightTheme.colorMode, 'light');
  assert.ok(contrastRatio(lightTheme.palette.ink, lightTheme.palette.canvas) >= 4.5);
  assert.ok(contrastRatio(lightTheme.palette.muted, lightTheme.palette.surface) >= 4.5);

  // Dark obsidian canvas with cyan primary & violet accent
  const darkPixels = makeBuffer(32, 32, (x, y) => {
    if (x < 7 && y < 14) return [56, 189, 248];
    if (x > 25 && y > 20) return [192, 132, 252];
    return [14, 20, 32];
  });
  const darkTheme = extractThemeFromPixels(darkPixels, 32, 32);
  assert.doesNotThrow(() => validateThemeConfig(darkTheme));
  assert.equal(darkTheme.colorMode, 'dark');
  assert.ok(contrastRatio(darkTheme.palette.ink, darkTheme.palette.canvas) >= 4.5);
  assert.ok(contrastRatio(darkTheme.palette.muted, darkTheme.palette.surface) >= 4.5);
});
