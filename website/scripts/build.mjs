#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const buildScriptPath = fileURLToPath(import.meta.url);
const websiteRoot = path.resolve(path.dirname(buildScriptPath), '..');
const repositoryRoot = path.resolve(websiteRoot, '..');
const sourceRoot = path.join(websiteRoot, 'src');
const outputRoot = path.join(websiteRoot, 'dist');
const catalogPath = path.join(repositoryRoot, 'docs/interactive-capabilities/capabilities.json');
const execFileAsync = promisify(execFile);
const designTokensRoot = path.join(repositoryRoot, 'design-system/packages/design-tokens');
const themeRoot = path.join(repositoryRoot, 'design-system/packages/theme-openbitfun');

async function buildThemeContracts() {
  await execFileAsync(process.execPath, [path.join(designTokensRoot, 'scripts/build.mjs')], {
    cwd: repositoryRoot,
  });
  await execFileAsync(process.execPath, [path.join(themeRoot, 'scripts/build.mjs')], {
    cwd: repositoryRoot,
  });
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function embeddedJson(value) {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

function renderPage(template, { title, heading, description, pageData, assetVersion }) {
  return template
    .replaceAll('__PAGE_TITLE__', escapeHtml(title))
    .replaceAll('__PAGE_HEADING__', escapeHtml(heading ?? title))
    .replaceAll('__PAGE_DESCRIPTION__', escapeHtml(description))
    .replaceAll('__ASSET_VERSION__', escapeHtml(assetVersion))
    .replace('__PAGE_DATA__', embeddedJson(pageData));
}

function resolveWorkspaceAsset(specifier, fallbackPath) {
  try {
    return fileURLToPath(import.meta.resolve(specifier));
  } catch {
    return fallbackPath;
  }
}

async function main() {
  await buildThemeContracts();
  const designTokensCssPath = resolveWorkspaceAsset(
    '@openbitfun/design-tokens/tokens.css',
    path.join(designTokensRoot, 'dist/tokens.css'),
  );
  const themeCssPath = resolveWorkspaceAsset(
    '@openbitfun/theme-openbitfun/themes.css',
    path.join(themeRoot, 'dist/themes.css'),
  );
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  const template = await readFile(path.join(sourceRoot, 'index.html'), 'utf8');
  const appSource = await readFile(path.join(sourceRoot, 'app.js'), 'utf8');
  const playbookDataSource = await readFile(path.join(sourceRoot, 'playbook-data.js'), 'utf8');
  const searchSource = await readFile(path.join(sourceRoot, 'search.js'), 'utf8');
  const stylesSource = await readFile(path.join(sourceRoot, 'styles.css'), 'utf8');
  const designTokensSource = await readFile(designTokensCssPath, 'utf8');
  const themeSource = await readFile(themeCssPath, 'utf8');
  const buildSource = await readFile(buildScriptPath);
  const logoPath = path.join(repositoryRoot, 'assets/brand/exports/flint-app-icon.svg');
  const logoSource = await readFile(logoPath);
  const socialImage = path.join(sourceRoot, 'og.png');
  let socialSource = Buffer.alloc(0);
  try {
    socialSource = await readFile(socialImage);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const assetVersion = createHash('sha256')
    .update(catalog.digest)
    .update(template)
    .update(appSource)
    .update(playbookDataSource)
    .update(searchSource)
    .update(stylesSource)
    .update(designTokensSource)
    .update(themeSource)
    .update(buildSource)
    .update(logoSource)
    .update(socialSource)
    .digest('hex')
    .slice(0, 12);

  await rm(outputRoot, { recursive: true, force: true });
  await mkdir(path.join(outputRoot, 'assets'), { recursive: true });
  await writeFile(
    path.join(outputRoot, 'assets/app.js'),
    appSource
      .replace("'./search.js'", `'./search.js?v=${assetVersion}'`)
      .replace("'./playbook-data.js'", `'./playbook-data.js?v=${assetVersion}'`),
  );
  await writeFile(path.join(outputRoot, 'assets/playbook-data.js'), playbookDataSource);
  await writeFile(path.join(outputRoot, 'assets/search.js'), searchSource);
  await writeFile(path.join(outputRoot, 'assets/design-tokens.css'), designTokensSource);
  await writeFile(path.join(outputRoot, 'assets/theme.css'), themeSource);
  await cp(path.join(sourceRoot, 'styles.css'), path.join(outputRoot, 'assets/styles.css'));
  await cp(logoPath, path.join(outputRoot, 'assets/flint-app-icon.svg'));

  try {
    await cp(socialImage, path.join(outputRoot, 'og.png'));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  await mkdir(path.join(outputRoot, 'data'), { recursive: true });
  await writeFile(
    path.join(outputRoot, 'data/capabilities.json'),
    `${JSON.stringify(catalog)}\n`,
  );
  await writeFile(
    path.join(outputRoot, 'release.json'),
    `${JSON.stringify({
      releaseId: assetVersion,
      assetVersion,
      catalogDigest: catalog.digest,
    }, null, 2)}\n`,
  );

  const homeDescription = catalog.playbook?.hero?.subtitleZh
    || `燧石 Flint Desktop 开源官网与实用手册：基于 Electron + Rust flint-daemon，涵盖 Super-Agent 多助理编排、Collab Room 原生双 Dot 端到端加密协作、四大 Prism 光学旗舰主题、Memory 2.0 持久记忆，以及 ${catalog.counts.features} 项核心功能与 ${catalog.counts.settings} 个设置参考。`;
  await writeFile(path.join(outputRoot, 'index.html'), renderPage(template, {
    title: '燧石 · Flint Desktop — 本地优先 AI 编程与多智能体协作工作台 · Playbook',
    heading: '燧石 · Flint Desktop',
    description: homeDescription,
    assetVersion,
    pageData: { kind: 'index', digest: catalog.digest },
  }));

  for (const capability of catalog.capabilities) {
    const directory = path.join(outputRoot, 'capabilities', capability.id);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'index.html'), renderPage(template, {
      title: `${capability.titleZh} / ${capability.titleEn} — Flint Playbook`,
      heading: `${capability.titleZh} · ${capability.titleEn}`,
      description: `${capability.summaryZh} ${capability.summaryEn}`,
      assetVersion,
      pageData: { kind: 'capability', capabilityId: capability.id, digest: catalog.digest },
    }));
  }

  process.stdout.write(
    `Built Flint Playbook ${assetVersion} with ${catalog.counts.features} feature guides + ${catalog.counts.settings} settings guides (${catalog.digest.slice(0, 12)} catalog).\n`,
  );
}

await main();
