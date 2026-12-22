import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { buildAgentPrompt } from '../src/agent-prompt.js';
import { createDeckImageReader, finalizeDeckProjectIfReady, readDeckProjectContract, readDeckProjectOutline } from '../src/deck-project-contract.js';
import { compileSlideToScene, WIDTH_SAFETY_IN } from '../src/export-ir-to-scene.js';
import { BLOCK_TYPES, DECK_RUN_MODES, SMART_LAYOUTS, isDeckImagePath, validateDeckDocumentV2, validateSlideNode } from '../src/ir/deck-ir-schema.js';
import { PALETTE_KEYS, THEME_PRESET_IDS, resolveThemeTokens } from '../src/ir/deck-ir-themes.js';
import { getAllStylePresets, getStylePreset, resolveStylePalette } from '../src/style-presets.js';

const slide = (blocks = [], layout = 'bento-grid') => ({ id: 'slide-01', title: '证据与下一步', layout, blocks });
const manifest = { schemaVersion: 2, status: 'complete', title: '范例', theme: {}, imageMode: 'typography',
  outline: [{ id: 'evidence', title: '证据', bullets: [], slide_id: 'slide-01', layoutHint: 'bento-grid', visualIntent: 'diagram' }], slide_order: ['slide-01'] };
const legacyHtml = '<!doctype html><html><body><p>历史页面</p></body></html>';
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const imagePath = '.openbitfun/generated-images/example.png';
const block = (type, rest) => ({ id: type, type, ...rest });
const blocks = [block('heading', { text: '核心结论' }), block('text', { text: '持续增长' }), block('bullets', { items: ['甲', '乙'] }), block('metric', { label: '完成率', value: '92%' }),
  ...['card-grid', 'comparison', 'timeline', 'process'].map((type) => block(type, { items: [{ title: '基线', body: '已通过' }, { title: '验收', label: '二' }] })),
  block('chart', { chartType: 'bar', categories: ['一季度', '二季度'], series: [{ name: '销量', values: [12, 15] }] }), block('table', { columns: ['产品', '数量'], rows: [['甲', 12]] }),
  block('quote', { text: '证据胜于描述', attribution: '引用' }), block('code', { text: 'const n = 2;', language: 'js' }), block('image', { src: imagePath, sourceNote: '主题配图', alt: '一张配图' })];

function reader(files) {
  return async (path) => {
    if (!files.has(path)) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
    return files.get(path);
  };
}

function contrast(a, b) {
  function luminance(hex) {
    return [...hex.slice(1).matchAll(/../g)].map(([s]) => parseInt(s, 16) / 255).map((n) => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
      .reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
  }
  const [lo, hi] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (hi + .05) / (lo + .05);
}

test('10 themes ship full readable palettes in both modes and align the legacy API', () => {
  assert.equal(THEME_PRESET_IDS.length, 10);
  assert.deepEqual(getAllStylePresets('zh-CN').map(({ key }) => key), THEME_PRESET_IDS);
  for (const presetId of THEME_PRESET_IDS) for (const colorMode of ['light', 'dark']) {
    const { palette, typography } = resolveThemeTokens({ presetId, colorMode });
    assert.deepEqual(Object.keys(palette), PALETTE_KEYS);
    assert.match(typography.bodyFont, /Microsoft YaHei.*PingFang SC.*Noto Sans CJK SC/);
    for (const surface of ['canvas', 'surface']) for (const text of ['ink', 'muted']) {
      assert.ok(contrast(palette[text], palette[surface]) >= 4.5, `${presetId} ${colorMode} ${text}/${surface}`);
    }
    assert.equal(resolveStylePalette(getStylePreset(presetId), colorMode).background, palette.canvas);
  }
  const base = { presetId: 'bold-editorial', palette: { accent: '#AA3344' }, typography: { bodyFont: 'Noto Sans' } };
  const tokens = resolveThemeTokens(base, { palette: { canvas: '#000000' }, typography: { monoFont: 'Consolas' } });
  assert.equal(tokens.palette.accent, '#AA3344');
  assert.equal(tokens.palette.canvas, '#000000');
  assert.equal(tokens.typography.bodyFont, 'Noto Sans');
  assert.deepEqual(base.palette, { accent: '#AA3344' });
});

test('semantic validators cover each block, enforce cross references and reject unsafe sources', () => {
  assert.deepEqual(blocks.map(({ type }) => type), BLOCK_TYPES);
  assert.equal(validateDeckDocumentV2({ ...manifest, slides: [slide(blocks)] }).slides.length, 1);
  assert.throws(() => validateDeckDocumentV2({ ...manifest, slides: [] }), /missing slide/);
  assert.throws(() => validateDeckDocumentV2({ ...manifest, slide_order: ['slide-03'], slides: [] }), /slide_order/);
  assert.throws(() => validateSlideNode(slide([blocks[0], blocks[0]])), /duplicate/);
  assert.throws(() => validateSlideNode(slide([block('chart', { chartType: 'pie', categories: ['a'], series: [{ name: 'n', values: [-1] }] })])), /finite chart value/);
  for (const src of ['../outside.png', 'assets/../outside.png', 'assets/%2e%2e/evil.png', 'assets/evil.png:secret', 'file:///C:/outside.png', 'assets/animation.gif']) {
    assert.equal(isDeckImagePath(src), false);
    assert.throws(() => validateSlideNode(slide([block('image', { src })])), /expected deck raster path/);
  }
  assert.throws(() => validateSlideNode(slide([block('image', { src: 'https://example.org/a.png' })])), /sourceNote/);
});

test('v2 project preserves order, prefers JSON and loads historical HTML without rewriting', async () => {
  const outline = [...manifest.outline, { id: 'legacy', title: '旧页', bullets: [], slide_id: 'slide-02' }];
  const files = new Map([['project.json', JSON.stringify({ ...manifest, outline, slide_order: ['slide-02', 'slide-01'] })],
    ['slides/slide-01.json', JSON.stringify(slide(blocks))], ['slides/slide-01.html', legacyHtml], ['slides/slide-02.html', legacyHtml]]);
  const result = await readDeckProjectContract(reader(files), { maxAttempts: 1 });
  assert.equal(result.slides[0].html, legacyHtml);
  assert.equal(result.slides[0].format, 'html');
  assert.equal(result.slides[1].node.id, 'slide-01');
  assert.equal(result.slides[1].format, 'ir');
  files.set('slides/slide-01.json', '{"id":');
  await assert.rejects(readDeckProjectContract(reader(files), { maxAttempts: 1 }), (error) => {
    assert.deepEqual(error.diagnostic.missingPaths, ['slides/slide-01.json']);
    return true;
  });
});

test('outline review stays ready and scoped asset reader rejects unsafe input before invoking the bridge', async () => {
  const files = new Map([['project.json', JSON.stringify({ ...manifest, status: 'outline_ready' })], ['slides/slide-01.json', JSON.stringify(slide())]]);
  const read = reader(files);
  assert.equal((await readDeckProjectOutline(read)).status, 'outline_ready');
  assert.equal(await finalizeDeckProjectIfReady(read, () => assert.fail('must not finalize a review')), false);
  const calls = [];
  const readImage = createDeckImageReader({ readFileBase64: async (path) => { calls.push(path); return png; } }, 'decks/my-deck');
  assert.equal(await readImage(imagePath), png);
  await assert.rejects(readImage('assets/../../private.png'));
  assert.deepEqual(calls, [`decks/my-deck/${imagePath}`]);
});

test('all 12 layouts compile within the slide without a DOM; image failure keeps editable content', async () => {
  assert.equal(SMART_LAYOUTS.length, 12);
  const notes = '演讲人提示';
  for (const layout of SMART_LAYOUTS) {
    const scene = await compileSlideToScene({ ...slide(blocks, layout), speakerNotes: notes }, { presetId: 'obsidian-tech' }, { readImage: async (path) => { assert.equal(path, imagePath); return png; } });
    assert.equal(scene.background, '10141E');
    assert.match(scene.speakerNotes, /演讲人提示.*主题配图/s);
    assert.ok(scene.nodes.some((node) => node.type === 'image' && node.src === png));
    assert.ok(scene.nodes.some((node) => node.type === 'chart'));
    assert.ok(scene.nodes.some((node) => node.type === 'table'));
    assert.ok(scene.nodes.every((n) => n.type === 'line' || n.x >= 0 && n.y >= 0 && n.x + n.w <= scene.width + 1e-6 && n.y + n.h <= scene.height + 1e-6));
    assert.equal(scene.nodes.find((node) => node.type === 'text').style.widthSafetyIn, WIDTH_SAFETY_IN);
  }
  const seen = [];
  const unresolved = await compileSlideToScene(slide([block('image', { src: 'https://example.org/p.png', sourceNote: 'example' })]), {}, { readImage: () => assert.fail('no network via the fs bridge'), onDiagnostic: (d) => seen.push(d.code) });
  assert.deepEqual(seen, ['ir_image_unavailable']);
  assert.ok(unresolved.nodes.some((node) => node.type === 'text'));
});

test('v2 prompts specify each mode, model selection, no-image fallback and sourced research; old caller stays HTML', async () => {
  for (const mode of DECK_RUN_MODES) {
    const prompt = buildAgentPrompt({ mode, slideId: 'slide-01', blockId: 'chart', imageMode: 'ai-visual' });
    assert.match(prompt, new RegExp(mode));
    assert.match(prompt, /generate_image/);
    assert.match(prompt, /没有可用模型或授权时保持纯排版/);
    if (mode === 'outline_only') assert.match(prompt, /不生成页、不调用 generate_image/);
    if (mode === 'revise_block') assert.match(prompt, /只改目标页中 blockId 指向的一个块/);
  }
  const prompt = buildAgentPrompt({ schemaVersion: 2 });
  assert.match(prompt, /当前 typography/);
  assert.match(prompt, /WebSearch\/WebFetch.*sourceNote/);
  assert.match(buildAgentPrompt({ instruction: '旧版' }), /slide-NN\.html/);
  const skill = await readFile(new URL('../../../../../../../assembly/core/builtin_skills/ppt-design/SKILL.md', import.meta.url), 'utf8');
  for (const layout of SMART_LAYOUTS) assert.ok(skill.includes(layout));
});
