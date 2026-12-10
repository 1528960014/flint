// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HtmlPreviewPanel from './HtmlPreviewPanel';

const { create, release } = vi.hoisted(() => ({ create: vi.fn(), release: vi.fn() }));
vi.mock('@/infrastructure/api/htmlPreviewApi', () => ({ htmlPreviewApi: { create, release } }));
vi.mock('@/infrastructure/desktop-host/runtime', () => ({ isElectronDesktopHost: () => true, isDesktopHostRuntime: () => false }));
vi.mock('@openbitfun/ui', () => ({ LoadingState: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe('HTML preview session authority', () => {
  let el: HTMLDivElement;
  let root: Root;
  const render = (filePath: string) => act(async () => {
    root.render(<HtmlPreviewPanel isActive workspaceId="fixture" filePath={filePath} />);
  });
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    el = document.createElement('div');
    root = createRoot(el);
    create.mockReset();
    release.mockReset().mockResolvedValue(undefined);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it('needs explicit per-page opt-in and a new confined session; never grants same origin', async () => {
    create.mockImplementation(async ({ allowScripts }: { allowScripts?: boolean }) => {
      const id = String(create.mock.calls.length);
      return { url: 'flint-preview://fixture/page.html', sessionId: id, confinedPreview: true, scriptsAllowed: allowScripts === true };
    });
    await render('site/page.html');
    expect(el.querySelector('iframe')?.getAttribute('sandbox')).toBe('');
    expect(create.mock.calls[0][0]).not.toHaveProperty('allowScripts');
    await act(async () => el.querySelector('input')!.click());
    expect(release).toHaveBeenCalledWith('1');
    expect(el.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-scripts');
    await render('other/page.html');
    expect(el.querySelector('iframe')?.getAttribute('sandbox')).toBe('');
    expect(el.querySelector('input')?.checked).toBe(false);
  });

  it('does not open a legacy Electron session that cannot attest its resource root', async () => {
    create.mockResolvedValue({ url: 'flint-preview://legacy/page.html', sessionId: 'legacy' });
    await render('page.html');
    expect(el.querySelector('[role=alert]')).not.toBeNull();
    expect(el.querySelector('iframe')).toBeNull();
  });
});
