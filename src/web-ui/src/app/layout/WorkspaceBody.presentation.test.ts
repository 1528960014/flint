import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const stylesheet = readFileSync(
  fileURLToPath(new URL('./WorkspaceBody.scss', import.meta.url)),
  'utf8',
).replace(/\r\n/g, '\n');

const navBarStylesheet = readFileSync(
  fileURLToPath(new URL('../components/NavBar/NavBar.scss', import.meta.url)),
  'utf8',
).replace(/\r\n/g, '\n');

const sceneTopBarStylesheet = readFileSync(
  fileURLToPath(new URL('../components/SceneTopBar/SceneTopBar.scss', import.meta.url)),
  'utf8',
).replace(/\r\n/g, '\n');

const layoutStylesheet = readFileSync(
  fileURLToPath(new URL('./AppLayout.scss', import.meta.url)),
  'utf8',
).replace(/\r\n/g, '\n');

describe('WorkspaceBody presentation contract', () => {
  it('keeps the collapsed navigation control on the scene surface without a sidebar tile', () => {
    expect(navBarStylesheet).toContain('@include shell-surfaces.sidebar-background;');
    expect(navBarStylesheet).toMatch(
      /&--collapsed\s*\{[^}]*background:\s*transparent;/,
    );
  });

  it('keeps navigation and scene tabs on the same toolbar row with the viewport attached below', () => {
    const sharedHeight = 'var(--openbitfun-layout-toolbar-md-height)';
    expect(layoutStylesheet).not.toMatch(/--openbitfun-layout-toolbar-md-height\s*:/);
    expect(stylesheet).toContain(`$_nav-bar-height: ${sharedHeight};`);
    expect(stylesheet).toMatch(/\.openbitfun-workspace-body__scene-surface\s*\{[^}]*padding:\s*0;/s);
    expect(stylesheet).toMatch(
      /\.openbitfun-workspace-body__scene-surface\s*\{[^}]*gap:\s*0;/s,
    );
    expect(navBarStylesheet).toContain(`height: ${sharedHeight};`);
    expect(sceneTopBarStylesheet).toContain(`height: ${sharedHeight};`);
    expect(sceneTopBarStylesheet).toContain(`flex: 0 0 ${sharedHeight};`);
  });
});
