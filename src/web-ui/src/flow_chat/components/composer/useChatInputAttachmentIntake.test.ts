import { describe, expect, it } from 'vitest';
import {
  createRecentDropPathDeduper,
  resolveComposerFileDropStrategy,
} from './useChatInputAttachmentIntake';

describe('resolveComposerFileDropStrategy', () => {
  it('enables Windows OLE preview only on Tauri Windows and disables useLocalFileDrop there', () => {
    expect(resolveComposerFileDropStrategy({
      isTauri: true,
      isElectron: false,
      isWindowsDesktop: true,
      hasPreviewCallbacks: true,
      isActive: true,
    })).toEqual({ useWindowsPreview: true, useLocalDrop: false });
  });

  it('disables Windows OLE preview and enables useLocalFileDrop on Windows Electron', () => {
    expect(resolveComposerFileDropStrategy({
      isTauri: false,
      isElectron: true,
      isWindowsDesktop: true,
      hasPreviewCallbacks: true,
      isActive: true,
    })).toEqual({ useWindowsPreview: false, useLocalDrop: true });
  });

  it('enables useLocalFileDrop on non-Windows desktop runtimes', () => {
    expect(resolveComposerFileDropStrategy({
      isTauri: true,
      isElectron: false,
      isWindowsDesktop: false,
      hasPreviewCallbacks: true,
      isActive: true,
    })).toEqual({ useWindowsPreview: false, useLocalDrop: true });

    expect(resolveComposerFileDropStrategy({
      isTauri: false,
      isElectron: true,
      isWindowsDesktop: false,
      hasPreviewCallbacks: false,
      isActive: true,
    })).toEqual({ useWindowsPreview: false, useLocalDrop: true });
  });

  it('disables both drop hooks when the scene is inactive or busy', () => {
    expect(resolveComposerFileDropStrategy({
      isTauri: true,
      isElectron: false,
      isWindowsDesktop: true,
      hasPreviewCallbacks: true,
      isActive: false,
    })).toEqual({ useWindowsPreview: false, useLocalDrop: false });
  });
});

describe('createRecentDropPathDeduper', () => {
  it('skips duplicate drop path batches within the dedupe window across path spelling variants', () => {
    const deduper = createRecentDropPathDeduper(500);
    expect(deduper.shouldSkip(['C:\\Work\\README.md'], 'session-1', 1000)).toBe(false);
    expect(deduper.shouldSkip(['c:/work/readme.md'], 'session-1', 1050)).toBe(true);
    // Re-drop after dedupe window expires is accepted
    expect(deduper.shouldSkip(['C:\\Work\\README.md'], 'session-1', 1600)).toBe(false);
  });

  it('scopes deduplication per composer target key', () => {
    const deduper = createRecentDropPathDeduper(500);
    expect(deduper.shouldSkip(['/tmp/a.txt'], 'session-1', 1000)).toBe(false);
    expect(deduper.shouldSkip(['/tmp/a.txt'], 'session-2', 1010)).toBe(false);
  });
});
