import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compile } from 'sass';
import { describe, expect, it } from 'vitest';

function readRelative(filename: string): string {
  return readFileSync(
    fileURLToPath(new URL(filename, import.meta.url)),
    'utf8',
  ).replace(/\r\n/g, '\n');
}

const cardCss = compile(fileURLToPath(new URL('./MiniAppCard.scss', import.meta.url))).css;

describe('Mini App card presentation', () => {
  it('keeps destructive actions in details and a unified app list', () => {
    const library = readRelative('../views/MiniAppLibraryView.tsx');

    expect(readRelative('./MiniAppCard.tsx')).not.toContain('name="delete"');
    expect(library).not.toContain('miniapp-running-zone');
    expect(library).not.toContain('gallery-zone-badge');
  });

  it('renders the installed gallery without marketplace or submission tabs', () => {
    const library = readRelative('../views/MiniAppLibraryView.tsx');
    const scene = readRelative('../MiniAppGalleryScene.tsx');

    expect(library).toContain('className="spark-home__toolbar"');
    expect(library).toContain('className="spark-home__category-pills"');
    expect(library).not.toContain('<SegmentedControl');
    expect(library).not.toContain('MiniAppLibraryRow');
    expect(library).not.toContain('marketOrigins');
    expect(library).toContain('<MiniAppInstalledCard');
    expect(library).not.toContain('<MiniAppCard');
    expect(scene).toContain('<MiniAppLibraryView');
    expect(scene).not.toContain('catalog=');
    expect(scene).not.toContain('<TabGroup');
    expect(scene).not.toContain('MiniAppMarketView');
    expect(scene).not.toContain('MiniAppSubmissionsView');
  });

  it('keeps the gallery pane on the home page content frame', () => {
    const sceneStyles = readRelative('../MiniAppGalleryScene.scss');
    const gallery = readRelative('../views/MiniAppLibraryView.tsx');

    expect(gallery).toContain('className="miniapp-gallery-pane miniapp-gallery spark-home"');
    expect(sceneStyles).toContain("@use '@/infrastructure/config/components/common/config-page-layout.tokens' as configLayout;");
    expect(sceneStyles).not.toContain('880px');
    expect(sceneStyles).not.toContain('width: calc(');
    expect(sceneStyles).toMatch(
      /\.miniapp-gallery-pane \{[\s\S]*?\.gallery-page-header \{[\s\S]*?@include configLayout\.content-frame;/,
    );
    expect(sceneStyles).toMatch(
      /\.miniapp-gallery-pane \{[\s\S]*?\.gallery-zones \{[\s\S]*?@include configLayout\.content-frame;/,
    );
    expect(sceneStyles).toMatch(/\.miniapp-gallery-tabs \{\s*@include configLayout\.content-frame;/);
    expect(sceneStyles).toContain('scrollbar-gutter: stable;');
  });

  it('uses the compact vertical catalog-card geometry', () => {
    const stylesheet = readRelative('./MiniAppCard.scss');
    const rootStart = stylesheet.indexOf('.miniapp-card {');
    const rootEnd = stylesheet.indexOf('&:hover {', rootStart);
    const rootGeometry = stylesheet.slice(rootStart, rootEnd);

    expect(rootGeometry).not.toContain('max-width:');
    expect(rootGeometry).toContain('min-height: 193px;');
    expect(rootGeometry).not.toContain('aspect-ratio:');
    expect(stylesheet).toMatch(/&__main \{[\s\S]*?flex-direction: column;/);
    expect(stylesheet).toContain('-webkit-line-clamp: 3;');
    expect(stylesheet).toMatch(/&__footer \{[\s\S]*?margin-top: auto;/);
  });

  it('uses an adaptive Spark home grid and keeps installed skeletons aligned', () => {
    const source = readRelative('../views/MiniAppLibraryView.tsx');
    const stylesheet = readRelative('../views/MiniAppLibraryView.scss');
    const sceneStyles = readRelative('../MiniAppGalleryScene.scss');

    expect(source).toContain('className="miniapp-gallery__list miniapp-gallery__list--installed"');
    expect(source).not.toContain('<MarketList');
    expect(stylesheet).toMatch(/&__list \{[\s\S]*?grid-template-columns: repeat\(auto-fill, minmax\(144px, 1fr\)\);/);
    expect(stylesheet).toMatch(
      /&__list--installed \{[\s\S]*?&\.gallery-grid--skeleton \.gallery-skeleton-card \{[\s\S]*?height: 118px;/,
    );
    expect(sceneStyles).toContain('container-name: miniapp-gallery-scene;');
    expect(stylesheet).toMatch(
      /@container miniapp-gallery-scene \(max-width: 680px\) \{\s*\.miniapp-gallery__list:not\(\.miniapp-gallery__list--list\),\s*\.miniapp-gallery__list--installed:not\(\.miniapp-gallery__list--list\) \{\s*grid-template-columns: repeat\(auto-fill, minmax\(124px, 1fr\)\);/,
    );
    expect(stylesheet).toContain('&__list--list');
    expect(stylesheet).not.toContain('grid-template-columns: minmax(0, 224px) minmax(0, 1fr);');
  });

  it('places search and actions in the hero header and category/sort/view controls in the toolbar', () => {
    const source = readRelative('../views/MiniAppLibraryView.tsx');
    const heroStart = source.indexOf('<header className="spark-home__hero">');
    const heroEnd = source.indexOf('</header>', heroStart);
    const toolbarStart = source.indexOf('<section\n            className="spark-home__toolbar"', heroEnd);
    const toolbarEnd = source.indexOf('</section>', toolbarStart);
    const heroHeader = source.slice(heroStart, heroEnd);
    const toolbarZone = source.slice(toolbarStart, toolbarEnd);

    expect(heroHeader).toContain('spark-home__search-input');
    expect(heroHeader).toContain('miniapp-import-action');
    expect(heroHeader).toContain('miniapp-create-action');
    expect(toolbarZone).toContain("aria-label={t('allApps')}");
    expect(toolbarZone).toMatch(
      /spark-home__category-pills[\s\S]*?spark-home__sort-select[\s\S]*?spark-home__view-switch/,
    );
  });
  it('reports remote, running, and customizing status tags', () => {
    const source = readRelative('../views/MiniAppLibraryView.tsx');
    const statusesStart = source.indexOf('function libraryStatuses(');
    const statusesEnd = source.indexOf('\nfunction requiresWorkspace', statusesStart);
    const statusPolicy = source.slice(statusesStart, statusesEnd);

    expect(statusPolicy).toContain("t('library.remoteUnsupported')");
    expect(statusPolicy).toMatch(
      /if \(activeIdSet\.has\(app\.id\)\) \{[\s\S]*?t\('running'\)[\s\S]*?\} else if \(customizingIdSet\.has\(app\.id\)\) \{[\s\S]*?t\('library\.customizing'\)/,
    );
  });

  it('keeps tags and the circular run action on one footer row', () => {
    const stylesheet = readRelative('./MiniAppCard.scss');
    const footer = cardCss.match(/\.miniapp-card__footer \{([^}]+)\}/)?.[1];
    const actionsStart = stylesheet.lastIndexOf('&__actions {');
    const actions = stylesheet.slice(actionsStart, stylesheet.indexOf('}', actionsStart));
    const source = readRelative('./MiniAppCard.tsx');

    expect(footer).toContain('margin-top: auto;');
    expect(footer).not.toContain('flex-wrap: wrap;');
    expect(footer).not.toContain('grid-template-columns:');
    expect(actions).toContain('margin-inline-start: auto;');
    expect(actions).toContain('flex: 0 0 auto;');
    expect(actions).not.toContain('grid-column:');
    expect(source).toContain('shape="circle"');
    expect(source).toContain('variant="primary"');
  });

  it('keeps version and tags in a clipped single-line metadata rail', () => {
    const tags = cardCss.match(/\.miniapp-card__tags \{([^}]+)\}/)?.[1];
    const tag = cardCss.match(/\.miniapp-card__tag \{([^}]+)\}/)?.[1];
    const source = readRelative('./MiniAppCard.tsx');

    expect(tags).toContain('flex: 1 1 auto;');
    expect(tags).toContain('overflow: hidden;');
    expect(tags).toContain('white-space: nowrap;');
    expect(tag).toContain('display: block;');
    expect(tag).toContain('flex: 0 1 auto;');
    expect(tag).toContain('box-sizing: border-box;');
    expect(tag).not.toContain('text-overflow: ellipsis;');
    expect(source).toContain('V{app.version}');
    expect(source).not.toContain('marketReleaseNumber');
    expect(source).toContain('localizedTags.slice(0, 4)');
  });

  it('imports and creates locally without marketplace install or update actions', () => {
    const source = readRelative('../views/MiniAppLibraryView.tsx');

    expect(source).toContain('miniAppAPI.importFromPath(path, workspacePath || undefined)');
    expect(source).toContain('createMiniApp()');
    expect(source).not.toContain('setMarketOrigin');
    expect(source).not.toContain('market');
    expect(source).not.toContain('installMiniApp');
  });
});
