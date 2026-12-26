import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import sharp from 'sharp';
import { canonicalizeIcns } from './icns-container.mjs';

const GENERATED_ICNS_FILES = [
  'src/apps/desktop/icons/openbitfun-app-icon.icns',
  'OpenBitFun-Installer/src-tauri/icons/openbitfun-app-icon.icns',
];


test('design-system brand masters and packaged icons agree with native projections', () => {
  const componentAssets = 'design-system/packages/ui/src/brand/assets';
  for (const master of ['openbitfun-mark.svg', 'flint-app-mark.png']) {
    assert.deepEqual(readFileSync(`${componentAssets}/${master}`), readFileSync(`assets/brand/source/${master}`));
  }
  for (const size of [16, 32, 128, 256, 512]) {
    const name = `openbitfun-app-icon-${size}.png`;
    assert.deepEqual(readFileSync(`${componentAssets}/${name}`), readFileSync(`assets/brand/exports/${name}`));
  }
});

function createChunk(type, payload) {
  const chunk = Buffer.alloc(8 + payload.length);
  chunk.write(type, 0, 4, 'ascii');
  chunk.writeUInt32BE(chunk.length, 4);
  payload.copy(chunk, 8);
  return chunk;
}

function createIcns(chunks) {
  const length = 8 + chunks.reduce((total, chunk) => total + chunk.length, 0);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 4, 'ascii');
  header.writeUInt32BE(length, 4);
  return Buffer.concat([header, ...chunks], length);
}

test('ICNS canonicalization is independent of Tauri chunk order', () => {
  const chunks = [
    createChunk('ic10', Buffer.from('large')),
    createChunk('ic07', Buffer.from('small')),
    createChunk('s8mk', Buffer.from('mask')),
  ];
  const forward = canonicalizeIcns(createIcns(chunks));
  const reverse = canonicalizeIcns(createIcns([...chunks].reverse()));

  assert.deepEqual(forward, reverse);
  assert.deepEqual(canonicalizeIcns(forward), forward);
});

test('generated macOS icons use the canonical ICNS layout', () => {
  const [desktop, installer] = GENERATED_ICNS_FILES.map(filePath => readFileSync(filePath));

  assert.ok(desktop.equals(canonicalizeIcns(desktop)), 'desktop ICNS is not canonical');
  assert.ok(installer.equals(canonicalizeIcns(installer)), 'installer ICNS is not canonical');
  assert.ok(desktop.equals(installer), 'desktop and installer ICNS files differ');
  assert.deepEqual(desktop, readFileSync('assets/brand/exports/openbitfun-app-icon.icns'));
});

test('macOS ICNS PNG representations preserve a visible body and transparent Dock margins', async () => {
  const icns = readFileSync(GENERATED_ICNS_FILES[0]);
  let checked = 0;
  for (let offset = 8; offset < icns.length;) {
    const length = icns.readUInt32BE(offset + 4);
    const payload = icns.subarray(offset + 8, offset + length);
    offset += length;
    if (!payload.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) continue;
    const { data, info } = await sharp(payload).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const size = info.width;
    assert.equal(info.height, size);
    // Catch both full-bleed and double-padded exports without baking a drawing
    // constant into the test. The native decoder test also covers 16 px ARGB.
    const middle = Math.floor(size / 2);
    let first = -1;
    let last = -1;
    for (let x = 0; x < size; x++) {
      if (data[(middle * size + x) * 4 + 3] >= 128) {
        if (first < 0) first = x;
        last = x;
      }
      assert.equal(data[x * 4 + 3], 0, 'top edge');
      assert.equal(data[((size - 1) * size + x) * 4 + 3], 0, 'bottom edge');
    }
    assert.ok(first >= size * 0.07 && first <= size * 0.14, `visible body: ${size}, ${first}`);
    assert.ok(Math.abs(first - (size - 1 - last)) <= 1, 'centered body');
    checked++;
  }
  assert.equal(checked, 8);
});

test('desktop and installer retain independent Windows/Linux icons alongside the macOS fallback', () => {
  for (const configPath of ['src/apps/desktop/tauri.conf.json', 'OpenBitFun-Installer/src-tauri/tauri.conf.json']) {
    const { bundle } = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(bundle.icon.find(icon => icon.endsWith('.icns')), 'icons/openbitfun-app-icon.icns');
    assert.equal(bundle.icon.find(icon => icon.endsWith('.png')), 'icons/openbitfun-app-icon.png');
    assert.equal(bundle.icon.find(icon => icon.endsWith('.ico')), 'icons/openbitfun-app-icon.ico');
  }
  for (const iconDir of ['src/apps/desktop/icons', 'OpenBitFun-Installer/src-tauri/icons']) {
    assert.deepEqual(readFileSync(`${iconDir}/openbitfun-app-icon.png`),
      readFileSync('assets/brand/exports/openbitfun-app-icon-1024.png'));
  }
  for (const size of [16, 32, 48, 64, 96, 128, 256, 512]) {
    assert.deepEqual(readFileSync(`src/apps/desktop/icons/hicolor/${size}x${size}/apps/openbitfun-desktop.png`),
      readFileSync(`assets/brand/exports/openbitfun-app-icon-${size}.png`));
  }
});

test('application icons preserve the submitted artwork independently from the startup Logo', async () => {
  const applicationMark = readFileSync('assets/brand/source/flint-app-mark.png');
  const startupMark = readFileSync('assets/brand/source/openbitfun-mark-light.png');
  const generatedIcon = readFileSync('assets/brand/exports/openbitfun-app-icon-512.png');

  assert.equal(
    createHash('sha256').update(applicationMark).digest('hex'),
    '8b091d6a3a4c230e518f3d9839b1e8e76ead47f9096ee07dbb7dd62714487c25',
  );
  assert.equal(
    createHash('sha256').update(generatedIcon).digest('hex'),
    '8b091d6a3a4c230e518f3d9839b1e8e76ead47f9096ee07dbb7dd62714487c25',
  );
  assert.notDeepEqual(applicationMark, startupMark);

  const metadata = await sharp(applicationMark).metadata();
  assert.equal(metadata.width, 512);
  assert.equal(metadata.height, 512);
  assert.equal(metadata.hasAlpha, true);
});

test('brand exports provide decodable transparent PNGs at every advertised size', async () => {
  const sizes = [16, 24, 32, 48, 64, 96, 128, 192, 256, 512, 1024, 2048];
  for (const size of sizes) {
    for (const treatment of ['mark-dark', 'mark-light', 'app-icon']) {
      const image = sharp(`assets/brand/exports/openbitfun-${treatment}-${size}.png`);
      const metadata = await image.metadata();
      assert.equal(metadata.width, size);
      assert.equal(metadata.height, size);
      assert.equal(metadata.hasAlpha, true);
      const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
      // Tiny rounded-square icons can have partial edge coverage in the corner.
      assert.ok(data[info.channels - 1] <= 16, 'corner must remain transparent apart from antialiasing');
    }
  }
  assert.deepEqual(
    readFileSync('assets/brand/exports/openbitfun-mark.svg'),
    readFileSync('assets/brand/source/openbitfun-mark.svg'),
  );
  assert.deepEqual(
    readFileSync('assets/brand/exports/flint-app-icon.svg'),
    readFileSync('products/flint/brand/flint-app-icon.svg'),
  );
});

test('Web UI exposes the canonical mark as a reusable currentColor vector asset', () => {
  const source = readFileSync('assets/brand/source/openbitfun-mark.svg', 'utf8');
  const webAsset = readFileSync('src/web-ui/public/brand/openbitfun-mark.svg', 'utf8');

  assert.equal(webAsset, source.replaceAll('stroke="black"', 'stroke="currentColor"'));
  assert.equal(webAsset.match(/<path\b/g)?.length, 15);
  assert.match(webAsset, /stroke="currentColor"/);
  assert.doesNotMatch(webAsset, /#[0-9a-f]{3,8}\b/i);
});

test('Windows ICO frames contain the size-specific app PNGs', async () => {
  const ico = readFileSync('src/apps/desktop/icons/openbitfun-app-icon.ico');
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  const sizes = [];
  for (let index = 0; index < ico.readUInt16LE(4); index++) {
    const entry = 6 + index * 16;
    const size = ico[entry] || 256;
    const length = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    assert.ok(offset + length <= ico.length);
    const frame = ico.subarray(offset, offset + length);
    assert.deepEqual(frame, readFileSync(`assets/brand/exports/openbitfun-app-icon-${size}.png`));
    const metadata = await sharp(frame).metadata();
    assert.equal(metadata.width, size);
    assert.equal(metadata.height, size);
    sizes.push(size);
  }
  assert.equal(sizes[0], 256, 'ICO entry #0 must be 256px for tauri-codegen default_window_icon');
  assert.deepEqual([...sizes].sort((a, b) => a - b), [16, 24, 32, 48, 64, 128, 256]);
  assert.deepEqual(ico, readFileSync('OpenBitFun-Installer/src-tauri/icons/openbitfun-app-icon.ico'));
});

test('small icons keep the white F and orange spark legible inside a transparent squircle', async () => {
  for (const size of [16, 24, 32, 48, 64]) {
    const { data, info } = await sharp(`assets/brand/exports/openbitfun-app-icon-${size}.png`)
      .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let white = 0;
    let orange = 0;
    let opaque = 0;
    for (let index = 0; index < data.length; index += 4) {
      const red = data[index];
      const green = data[index + 1];
      const blue = data[index + 2];
      if (data[index + 3] > 200) opaque++;
      if (red > 230 && green > 230 && blue > 230) white++;
      if (red > 180 && green > 60 && green < 190 && blue < 110) orange++;
    }
    assert.ok(opaque > size * size * 0.5, `${size}px body too small: ${opaque}`);
    assert.ok(white > 0, `${size}px lost the white F`);
    assert.ok(orange > 0, `${size}px lost the orange spark`);
    for (const [x, y] of [[0, 0], [size - 1, 0], [0, size - 1], [size - 1, size - 1]]) {
      assert.ok(data[(y * size + x) * 4 + 3] <= 64, `${size}px corner is not transparent`);
    }
  }
});

test('desktop tray uses a macOS template and the application icon on other platforms', () => {
  const source = readFileSync('src/apps/desktop/src/tray.rs', 'utf8');
  assert.match(source, /#\[cfg\(target_os = "macos"\)\]\s*let icon = macos_tray_icon\(\)\?/);
  assert.match(source, /#\[cfg\(not\(target_os = "macos"\)\)\]\s*let icon = app\s*\.default_window_icon\(\)/);
  assert.doesNotMatch(source, /openbitfun-tray-template/);
  assert.match(source, /\.icon_as_template\(cfg!\(target_os = "macos"\)\)/);
  // The unread badge is gone, so the mark is built once and never swapped:
  // nothing may re-apply the icon or write a numeric tray title afterwards.
  assert.doesNotMatch(source, /set_icon_with_as_template|set_title/);
});

test('browser entry points reference generated application favicons', () => {
  for (const [htmlPath, publicRoot, iconPath] of [
    ['src/web-ui/index.html', 'src/web-ui/public', '/brand'],
    ['OpenBitFun-Installer/index.html', 'OpenBitFun-Installer', '/src/assets'],
  ]) {
    const html = readFileSync(htmlPath, 'utf8');
    const links = html.match(/<link\b[^>]*>/gi) ?? [];
    for (const size of [16, 32]) {
      const name = `openbitfun-app-icon-${size}.png`;
      const href = `${iconPath}/${name}`;
      assert.ok(
        links.some(link => link.includes('rel="icon"') &&
          link.includes(`sizes="${size}x${size}"`) && link.includes(`href="${href}"`)),
        `${htmlPath}: missing ${size}x${size} favicon ${href}`,
      );
      assert.deepEqual(readFileSync(`${publicRoot}${href}`), readFileSync(`assets/brand/exports/${name}`));
    }
  }
});

test('ICNS canonicalization rejects malformed containers', () => {
  assert.throws(
    () => canonicalizeIcns(Buffer.from('not-an-icns')),
    /Invalid ICNS header/,
  );

  const truncated = createIcns([createChunk('ic07', Buffer.from('small'))]).subarray(0, -1);
  assert.throws(() => canonicalizeIcns(truncated), /Invalid ICNS length/);
});

