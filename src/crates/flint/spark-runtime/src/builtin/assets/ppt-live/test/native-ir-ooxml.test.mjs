import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { exportDeckProjectPptx } from '../src/export-deck-browser.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const chartTypes = ['bar', 'line', 'pie', 'doughnut'];

test('mixed deck writes native charts with editable workbooks, notes, themed layout and exact raster', async () => {
  const slides = chartTypes.map((chartType, idx) => {
    const id = `slide-0${idx + 1}`;
    const blocks = [{ id: 'evidence', type: 'chart', chartType, categories: ['一季度', '二季度'], series: [{ name: '样本', values: [12, 19] }] }];
    if (!idx) blocks.push({ id: 'img', type: 'image', src: 'assets/art.png', fit: 'cover', alt: '配图' });
    return { format: 'ir', slideNumber: idx + 1, node: { id, title: '指标', layout: 'chart-insight', blocks, speakerNotes: '备注一\n第二行' } };
  });
  slides.push({ format: 'html', slideNumber: 5, html: '<html><body>旧页</body></html>' });
  const seen = [];
  const file = await exportDeckProjectPptx({ plan: { title: 'IR smoke', theme: { presetId: 'obsidian-tech' } }, slides }, {
    readImage: async (path) => { assert.equal(path, 'assets/art.png'); return `data:image/png;base64,${png}`; },
    compileHtml: async (html, desc) => {
      seen.push(html);
      return { width: 13.333, height: 7.5, slideNumber: desc.slideNumber, nodes: [{ type: 'text', sourceId: 'legacy', text: '旧页', x: .5, y: .5, w: 8, h: .5, style: { fontSize: 22, fontFace: 'Microsoft YaHei', color: '000000' } }] };
    },
  });
  assert.match(file.filename, /\.pptx$/);
  assert.deepEqual(seen, ['<html><body>旧页</body></html>']);
  const zip = await JSZip.loadAsync(file.base64, { base64: true });
  const xml = (name) => zip.file(name).async('string');
  for (const [idx, type] of chartTypes.entries()) {
    const n = idx + 1;
    const chart = await xml(`ppt/charts/chart${n}.xml`);
    assert.match(chart, new RegExp(`<c:${type}Chart(?:>|\\s)`));
    assert.match(chart, /<c:externalData .*r:id=/);
    assert.match(chart, /一季度/);
    assert.match(chart, /<c:v>19<\/c:v>/);
    const rels = await xml(`ppt/charts/_rels/chart${n}.xml.rels`);
    const workbook = rels.match(/Target="\.\.\/embeddings\/([^"/]+\.xlsx)"/);
    assert.ok(workbook);
    const xlsx = await JSZip.loadAsync(await zip.file(`ppt/embeddings/${workbook[1]}`).async('uint8array'));
    const sheet = await xlsx.file('xl/worksheets/sheet1.xml').async('string');
    assert.match(sheet, /<v>19<\/v>/);
  }
  const first = await xml('ppt/slides/slide1.xml');
  assert.match(first, /<p:pic>/);
  assert.match(first, /<a:srcRect/);
  assert.match(first, /descr="配图"/);
  assert.match(first, /val="10141E"/);
  assert.match(await xml('ppt/notesSlides/notesSlide1.xml'), /备注一[\s\S]*第二行/);
  const media = Object.keys(zip.files).filter((name) => /^ppt\/media\/[^/]+\.png$/.test(name));
  assert.equal(media.length, 1);
  assert.equal(await zip.file(media[0]).async('base64'), png);
  const themedLayouts = [];
  for (const name of Object.keys(zip.files).filter((entry) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(entry))) {
    if ((await xml(name)).includes('10141E')) themedLayouts.push(name);
  }
  assert.equal(themedLayouts.length, 1);
  assert.match(await xml('ppt/slides/_rels/slide1.xml.rels'), new RegExp(themedLayouts[0].split('/').pop()));
  assert.match(await xml('ppt/slides/slide5.xml'), /旧页/);
});
