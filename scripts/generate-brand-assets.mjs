import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { readMacosFallback } from './macos-icon-assets.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, '..');
const SOURCE_DIR = path.join(ROOT_DIR, 'assets', 'brand', 'source');
const SOURCE_SVG = path.join(ROOT_DIR, 'design-system/packages/ui/src/brand/assets/openbitfun-mark.svg');
const SOURCE_APP_SVG = path.join(ROOT_DIR, 'products/flint/brand/flint-app-icon.svg');
const SOURCE_MARKS = {
  dark: path.join(SOURCE_DIR, 'openbitfun-mark-dark.png'),
  light: path.join(SOURCE_DIR, 'openbitfun-mark-light.png'),
};

const BRAND_SIZE = 512;
const APP_ICON_SIZE = 1024;
// Put 256x256 first: tauri-codegen's `CachedIcon::new_ico` decodes entry #0
// as `default_window_icon()` on Windows, while Shell/LoadImageW match by size.
const WINDOWS_ICON_SIZES = [256, 128, 64, 48, 32, 24, 16];

const DESKTOP_HICOLOR_SIZES = [16, 32, 48, 64, 96, 128, 256, 512];
const EXPORT_SIZES = [16, 24, 32, 48, 64, 96, 128, 192, 256, 512, 1024, 2048];

const LEGACY_APPLICATION_ASSETS = [
  'src/apps/desktop/icons/Logo-ICON.png',
  'src/apps/desktop/icons/icon.png',
  'src/apps/desktop/icons/icon.ico',
  'src/apps/desktop/icons/icon.icns',
  'src/apps/desktop/icons/openbitfun-tray-template.png',
  'src/apps/desktop/icons/Square30x30Logo.png',
  'src/apps/desktop/icons/Square44x44Logo.png',
  'src/apps/desktop/icons/Square71x71Logo.png',
  'src/apps/desktop/icons/Square89x89Logo.png',
  'src/apps/desktop/icons/Square107x107Logo.png',
  'src/apps/desktop/icons/Square142x142Logo.png',
  'src/apps/desktop/icons/Square150x150Logo.png',
  'src/apps/desktop/icons/Square284x284Logo.png',
  'src/apps/desktop/icons/Square310x310Logo.png',
  'src/apps/desktop/icons/StoreLogo.png',
  'src/web-ui/public/Logo-ICON.png',
  'src/web-ui/public/Logo-ICON-128.png',
  'src/web-ui/public/OpenBitFun-Logo.png',
  'src/mobile-web/src/assets/Logo-ICON.png',
  'OpenBitFun-Installer/src/Logo-ICON.png',
  'OpenBitFun-Installer/src-tauri/icons/icon.png',
  'OpenBitFun-Installer/src-tauri/icons/icon.ico',
  'OpenBitFun-Installer/src-tauri/icons/icon.icns',
  'src/apps/relay-server/static/assets/Logo-ICON-BOaKcXgO.png',
];

const outputPath = (...segments) => path.join(ROOT_DIR, ...segments);

async function writePng(filePath, buffer) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, buffer);
}

function createReusableWebMark(svg) {
  const reusableMark = svg.replaceAll('stroke="black"', 'stroke="currentColor"');
  if (!reusableMark.includes('stroke="currentColor"')) {
    throw new Error('OpenBitFun mark source is missing its canonical inherited-color strokes');
  }
  return reusableMark;
}

async function renderAppIcon(svg, size) {
  const density = Math.max(384, Math.ceil(size * 72 / 128));
  return sharp(Buffer.from(svg), { density })
    .resize(size, size, { fit: 'contain', kernel: 'lanczos3' })
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer();
}

async function renderMark(svg, size, tone, opticalSize = size) {
  // At favicon sizes, fifteen subpixel strokes disappear. Keep the same
  // silhouette with fewer filaments. The opaque outer rim must survive
  // antialiasing independently of the decorative interior strokes.
  const indices = opticalSize <= 24 ? [0, 7, 14]
    : opticalSize <= 48 ? [0, 3, 7, 11, 14]
      : opticalSize <= 96 ? [0, 2, 4, 7, 10, 12, 14] : null;
  let index = 0;
  const reusableMark = createReusableWebMark(svg);
  const artwork = indices ? reusableMark.replace(/<path\b[^>]*\/>/g, element => {
    const contour = index++;
    if (!indices.includes(contour)) return '';
    const outer = contour === 14;
    const inner = contour === 0;
    const width = Math.max(outer ? 3.2 : inner ? 1.2 : 0.7,
      (outer ? 1.35 : inner ? 0.85 : 0.65) * 256 / opticalSize);
    return element.replace(/ (?:stroke-width|opacity)="[^"]*"/g, '')
      .replace('/>', ` stroke-width="${width}" opacity="${outer ? 1 : inner ? 0.9 : 0.75}"/>`);
  }) : reusableMark;
  return sharp(Buffer.from(artwork.replaceAll('currentColor', tone)), { density: 144 })
    .resize(size, size)
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer();
}

async function generateWindowsIcon(renderIcon) {
  const directory = Buffer.alloc(6 + WINDOWS_ICON_SIZES.length * 16);
  directory.writeUInt16LE(0, 0);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(WINDOWS_ICON_SIZES.length, 4);

  const frames = [];
  let offset = directory.length;
  for (const [index, size] of WINDOWS_ICON_SIZES.entries()) {
    const png = await renderIcon(size);
    const entry = 6 + index * 16;
    directory.writeUInt8(size === 256 ? 0 : size, entry);
    directory.writeUInt8(size === 256 ? 0 : size, entry + 1);
    directory.writeUInt8(0, entry + 2);
    directory.writeUInt8(0, entry + 3);
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(png.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    frames.push(png);
    offset += png.length;
  }

  return Buffer.concat([directory, ...frames]);
}

async function removeLegacyApplicationAssets() {
  await Promise.all(
    LEGACY_APPLICATION_ASSETS.map(relativePath =>
      rm(outputPath(...relativePath.split('/')), { recursive: true, force: true })),
  );
}

async function generateBrandAssets() {
  const macosFallback = readMacosFallback();
  const svg = await readFile(SOURCE_SVG, 'utf8');
  const appSvg = await readFile(SOURCE_APP_SVG, 'utf8');
  const [darkMark, lightMark] = await Promise.all([
    renderMark(svg, BRAND_SIZE, '#202020'),
    renderMark(svg, BRAND_SIZE, '#e8e8e8'),
  ]);
  await writePng(SOURCE_MARKS.dark, darkMark);
  await writePng(SOURCE_MARKS.light, lightMark);
  const applicationIcon = await renderAppIcon(appSvg, APP_ICON_SIZE);
  const darkMarkSmall = await renderMark(svg, 128, '#202020');
  const lightMarkSmall = await renderMark(svg, 128, '#e8e8e8');
  const iconCache = new Map([
    [APP_ICON_SIZE, Promise.resolve(applicationIcon)],
  ]);
  const renderIcon = size => {
    if (!iconCache.has(size)) {
      iconCache.set(size, renderAppIcon(appSvg, size));
    }
    return iconCache.get(size);
  };
  const windowsIcon = await generateWindowsIcon(renderIcon);

  const exportDir = outputPath('assets', 'brand', 'exports');
  await mkdir(exportDir, { recursive: true });
  await copyFile(SOURCE_SVG, path.join(exportDir, 'openbitfun-mark.svg'));
  await copyFile(SOURCE_APP_SVG, path.join(exportDir, 'flint-app-icon.svg'));
  const legacySourceDir = outputPath('assets', 'brand', 'source');
  await mkdir(legacySourceDir, { recursive: true });
  await copyFile(SOURCE_SVG, path.join(legacySourceDir, 'openbitfun-mark.svg'));
  await copyFile(SOURCE_APP_SVG, path.join(legacySourceDir, 'flint-app-icon.svg'));
  await writePng(path.join(legacySourceDir, 'flint-app-mark.png'), await renderIcon(BRAND_SIZE));
  const componentBrandDir = outputPath('design-system', 'packages', 'ui', 'src', 'brand');
  await mkdir(componentBrandDir, { recursive: true });
  await copyFile(SOURCE_APP_SVG, path.join(componentBrandDir, 'assets', 'flint-app-icon.svg'));
  await writePng(path.join(componentBrandDir, 'assets', 'flint-app-mark.png'), await renderIcon(BRAND_SIZE));
  await writePng(path.join(ROOT_DIR, 'products', 'flint', 'brand', 'flint-app-icon.png'), applicationIcon);
  const componentAssetDir = outputPath('design-system', 'packages', 'ui', 'src', 'brand', 'assets');
  await mkdir(componentAssetDir, { recursive: true });
  for (const size of [16, 32, 128, 256, 512]) {
    await writePng(path.join(componentAssetDir, `openbitfun-app-icon-${size}.png`), await renderIcon(size));
  }
  for (const size of EXPORT_SIZES) {
    const dark = await renderMark(svg, size, '#202020');
    const light = await renderMark(svg, size, '#e8e8e8');
    await writePng(path.join(exportDir, `openbitfun-mark-dark-${size}.png`), dark);
    await writePng(path.join(exportDir, `openbitfun-mark-light-${size}.png`), light);
    await writePng(
      path.join(exportDir, `openbitfun-app-icon-${size}.png`),
      await renderIcon(size),
    );
  }
  await writeFile(path.join(exportDir, 'openbitfun-app-icon.ico'), windowsIcon);
  await writeFile(path.join(exportDir, 'openbitfun-app-icon.icns'), macosFallback);

  const webBrandDir = outputPath('src', 'web-ui', 'public', 'brand');
  await writePng(path.join(webBrandDir, 'openbitfun-mark-dark.png'), darkMark);
  await writePng(path.join(webBrandDir, 'openbitfun-mark-light.png'), lightMark);
  await writePng(path.join(webBrandDir, 'openbitfun-mark-dark-128.png'), darkMarkSmall);
  await writePng(path.join(webBrandDir, 'openbitfun-mark-light-128.png'), lightMarkSmall);
  await writePng(path.join(webBrandDir, 'openbitfun-app-icon.png'), applicationIcon);
  await writeFile(path.join(webBrandDir, 'openbitfun-app-icon.svg'), appSvg, 'utf8');
  await writeFile(path.join(webBrandDir, 'openbitfun-mark.svg'), createReusableWebMark(svg), 'utf8');

  const desktopIconDir = outputPath('src', 'apps', 'desktop', 'icons');
  await writePng(path.join(desktopIconDir, 'openbitfun-app-icon.png'), applicationIcon);
  await writeFile(path.join(desktopIconDir, 'openbitfun-app-icon.ico'), windowsIcon);
  await writeFile(path.join(desktopIconDir, 'openbitfun-app-icon.icns'), macosFallback);
  for (const size of DESKTOP_HICOLOR_SIZES) {
    const icon = await renderIcon(size);
    await writePng(
      outputPath('src', 'apps', 'desktop', 'icons', 'hicolor', `${size}x${size}`, 'apps', 'openbitfun-desktop.png'),
      icon,
    );
  }

  const mobileWebAssetDir = outputPath('src', 'mobile-web', 'src', 'assets');
  await writePng(path.join(mobileWebAssetDir, 'openbitfun-mark-dark.png'), darkMark);
  await writePng(path.join(mobileWebAssetDir, 'openbitfun-mark-light.png'), lightMark);
  await writePng(
    outputPath('src', 'mobile-web', 'public', 'brand', 'openbitfun-app-icon.png'),
    applicationIcon,
  );
  await writeFile(
    outputPath('src', 'mobile-web', 'public', 'brand', 'openbitfun-app-icon.svg'),
    appSvg,
    'utf8',
  );
  await writePng(
    outputPath('src', 'apps', 'relay-server', 'static', 'brand', 'openbitfun-app-icon.png'),
    applicationIcon,
  );
  await writeFile(
    outputPath('src', 'apps', 'relay-server', 'static', 'brand', 'openbitfun-app-icon.svg'),
    appSvg,
    'utf8',
  );

  const installerBrandDir = outputPath('OpenBitFun-Installer', 'src', 'assets');
  await writePng(path.join(installerBrandDir, 'openbitfun-mark-dark.png'), darkMark);
  await writePng(path.join(installerBrandDir, 'openbitfun-mark-light.png'), lightMark);
  await writePng(path.join(installerBrandDir, 'openbitfun-app-icon.png'), applicationIcon);
  await writeFile(path.join(installerBrandDir, 'openbitfun-app-icon.svg'), appSvg, 'utf8');
  const installerIconDir = outputPath('OpenBitFun-Installer', 'src-tauri', 'icons');
  await writePng(path.join(installerIconDir, 'openbitfun-app-icon.png'), applicationIcon);
  await writeFile(path.join(installerIconDir, 'openbitfun-app-icon.ico'), windowsIcon);
  await writeFile(path.join(installerIconDir, 'openbitfun-app-icon.icns'), macosFallback);

  for (const directory of [webBrandDir, installerBrandDir,
    outputPath('src', 'mobile-web', 'public', 'brand'),
    outputPath('src', 'apps', 'relay-server', 'static', 'brand')]) {
    for (const size of [16, 32]) {
      await writePng(path.join(directory, `openbitfun-app-icon-${size}.png`), await renderIcon(size));
    }
  }

  await removeLegacyApplicationAssets();

  console.log('Generated OpenBitFun application brand assets.');
}

await generateBrandAssets();
