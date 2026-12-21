// @vitest-environment jsdom
import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { workspaceAPI } from '@/infrastructure/api/service-api/WorkspaceAPI';
import * as runtime from '@/infrastructure/runtime';
import { notificationService } from '@/shared/notification-system';
import type { WorkspaceInfo } from '@/shared/types';
import type { ContextItem } from '@/shared/types/context';
import * as controller from '../../utils/controllerFileTransfer';
import * as imageUtils from '../../utils/imageUtils';
import RichTextInput, { type RichTextInputElement } from '../RichTextInput';
import { useChatInputAttachmentIntake } from './useChatInputAttachmentIntake';

vi.mock('@/infrastructure/files/useLocalFileDrop', () => ({ useLocalFileDrop: vi.fn() }));
vi.mock('@/infrastructure/files/useWindowsFileDropPreview', () => ({ useWindowsFileDropPreview: vi.fn() }));

const metadata = { path: '', size: 8, isFile: true, isDir: false, modified: 0 };

describe('composer paste snapshots', () => {
  let container: HTMLDivElement;
  let root: Root;
  let contexts: ContextItem[];
  const eventPaths = new Map<File, string>();

  function Composer({ sessionId, remote }: { sessionId: string; remote: boolean }) {
    const input = useRef<RichTextInputElement>(null);
    const session = useRef<string | null>(sessionId);
    session.current = sessionId;
    const intake = useChatInputAttachmentIntake({
      surfaceEpoch: getActiveSurfaceScope().epoch,
      effectiveTargetSessionId: sessionId, effectiveTargetSessionIdRef: session,
      effectiveTargetSession: undefined,
      contextWorkspace: { workspaceKind: remote ? 'remote' : 'normal' } as WorkspaceInfo,
      registration: undefined, sessionBoundWorkspacePath: '/workspace',
      sessionBoundRemoteConnectionId: remote ? 'ssh' : undefined, executionWorkspaceId: 'workspace',
      isSceneActive: true, transferInFlight: false, isInterruptedTurnRecoveryInFlight: false,
      maxImageCount: 2, currentImageCount: 0, contextStore: { getState: () => ({ contexts }) },
      addContext: context => contexts.push(context), richTextInputRef: input,
      fileDropTargetRef: undefined, externalFileDropTargetRef: useRef(null),
      chatInputMountedRef: useRef(true), undoImageStackRef: useRef([]),
      onFileDragOverChange: undefined, onFileDragPreviewChange: undefined, onFileDragPositionChange: undefined,
      t: key => key,
    });
    return <><button onClick={intake.handleImageInput} />
      <RichTextInput ref={input} value="" contexts={contexts} onChange={() => {}}
      onRemoveContext={() => {}} onPasteFiles={intake.handleClipboardFiles} /></>;
  }

  function render(sessionId = 'first', remote = false) {
    act(() => root.render(<Composer sessionId={sessionId} remote={remote} />));
  }

  it('keeps the picker through native refocus, consumes change once and cleans up cancel', async () => {
    render();
    const file = new File(['png'], 'picked.png', { type: 'image/png' });
    const decode = vi.spyOn(imageUtils, 'createImageContextFromFile').mockImplementation(
      async () => imageUtils.createImageContextFromClipboard(file),
    );
    const open = () => {
      act(() => container.querySelector('button')!.click());
      return document.querySelector<HTMLInputElement>('input[type=file]')!;
    };
    const picker = open();
    window.dispatchEvent(new Event('focus'));
    expect(picker.isConnected).toBe(true);
    Object.defineProperty(picker, 'files', { value: [file] });
    await act(async () => { picker.dispatchEvent(new Event('change')); });
    expect(picker.isConnected).toBe(false);
    expect(decode).toHaveBeenCalledWith(file);
    expect(contexts.map(c => c.id)).toEqual(['picked.png']);
    const cancelled = open();
    cancelled.dispatchEvent(new Event('cancel'));
    expect(cancelled.isConnected).toBe(false);
    expect(decode).toHaveBeenCalledOnce();
  });

  function paste(data: { files?: File[]; items?: unknown[]; types: string[]; text?: string }) {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: {
      files: [], items: [], getData: (type: string) => type === 'text/plain' ? data.text ?? '' : '', ...data,
    } });
    act(() => { container.querySelector('.rich-text-input')!.dispatchEvent(event); });
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(runtime, 'isDesktopRuntime').mockReturnValue(true);
    vi.spyOn(runtime, 'isLinuxDesktopRuntime').mockReturnValue(true);
    window.__FLINT_DESKTOP_HOST__ = {
      host: 'electron', protocolVersion: 1,
      transport: { invoke: vi.fn(), listen: vi.fn(), emit: vi.fn(), emitTo: vi.fn() },
      window: { getPathForFile: file => eventPaths.get(file) ?? '' },
    };
    vi.spyOn(workspaceAPI, 'getFileMetadata').mockResolvedValue(metadata);
    vi.spyOn(controller, 'getControllerClipboardFiles').mockResolvedValue({ files: [], isCut: false });
    vi.spyOn(controller, 'getControllerClipboardImage').mockResolvedValue(null);
    vi.spyOn(imageUtils, 'createImageContextFromClipboard').mockImplementation(async file => ({
      id: file.name, type: 'image', imageName: file.name, imagePath: '', fileSize: file.size,
      mimeType: file.type, source: 'clipboard', isLocal: false, timestamp: 0,
    }));
    vi.spyOn(notificationService, 'error').mockImplementation(vi.fn());
    vi.spyOn(notificationService, 'warning').mockImplementation(vi.fn());
    contexts = [];
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    delete window.__FLINT_DESKTOP_HOST__;
    eventPaths.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('queues event paths and pathless image Files, not a live DataTransfer or a later clipboard', async () => {
    render();
    let release!: () => void;
    const busy = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(workspaceAPI.getFileMetadata).mockImplementationOnce(async () => { await busy; return metadata; });
    const first = new File(['1'], 'first.txt');
    const second = new File(['2'], 'second.txt');
    const screenshot = new File(['pixels'], 'shot.png', { type: 'image/png' });
    eventPaths.set(first, '/workspace/first.txt');
    eventPaths.set(second, '/workspace/second.txt');
    paste({ files: [first], types: ['Files'] });
    await vi.waitFor(() => expect(workspaceAPI.getFileMetadata).toHaveBeenCalledWith('/workspace/first.txt'));

    // Some engines only expose items. They, and their host path handles, are
    // readable during dispatch; a different copy can happen before intake.
    const items = [second, screenshot].map(file => ({ kind: 'file', type: file.type, getAsFile: () => file }));
    paste({ items, types: [] });
    items.length = 0;
    eventPaths.clear();
    vi.mocked(controller.getControllerClipboardFiles).mockResolvedValue({ files: ['/later.txt'], isCut: false });
    expect(contexts).toEqual([]);
    release();

    await vi.waitFor(() => expect(contexts).toEqual([
      expect.objectContaining({ filePath: '/workspace/first.txt' }),
      expect.objectContaining({ filePath: '/workspace/second.txt' }),
      expect.objectContaining({ imageName: 'shot.png' }),
    ]));
    expect(imageUtils.createImageContextFromClipboard).toHaveBeenCalledWith(screenshot);
    expect(controller.getControllerClipboardFiles).not.toHaveBeenCalled();
    expect(controller.getControllerClipboardImage).not.toHaveBeenCalled();
  });

  it('stages the captured document File when no host path exists, not the next clipboard entry', async () => {
    render();
    const doc = new File(['document A'], 'report.pdf', { type: 'application/pdf' });
    const upload = vi.spyOn(controller, 'uploadClipboardDocument').mockResolvedValue('openbitfun://runtime/workspace/attachments/id/report.pdf');
    paste({ files: [doc], types: ['Files'] });
    vi.mocked(controller.getControllerClipboardFiles).mockResolvedValue({ files: ['/other/report.pdf'], isCut: false });
    await vi.waitFor(() => expect(contexts[0]).toMatchObject({
      type: 'file', fileName: doc.name, filePath: 'openbitfun://runtime/workspace/attachments/id/report.pdf',
    }));
    expect(upload.mock.calls[0][0]).toBe(doc);
    expect(controller.getControllerClipboardFiles).not.toHaveBeenCalled();
  });

  it('does not upload or substitute a pathless document when the target cannot receive it', async () => {
    render('remote-session', true);
    vi.spyOn(controller, 'canUploadControllerFiles').mockReturnValue(false);
    const upload = vi.spyOn(controller, 'uploadClipboardDocument');
    const file = new File(['document A'], 'report.pdf', { type: 'application/pdf' });
    paste({ files: [file], types: ['Files'] });
    await vi.waitFor(() => expect(notificationService.warning).toHaveBeenCalledWith(
      'input.externalFiles.unsupported.peer-device', expect.anything(),
    ));
    expect(contexts).toEqual([]);
    expect(upload).not.toHaveBeenCalled();
    expect(controller.getControllerClipboardFiles).not.toHaveBeenCalled();
  });

  it('starts payload-starved native reads at paste, but admits their results in gesture order', async () => {
    render();
    let finish!: (snapshot: { files: string[]; isCut: boolean }) => void;
    vi.mocked(controller.getControllerClipboardFiles)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ files: ['/copied.txt'], isCut: false });
    vi.mocked(controller.getControllerClipboardImage).mockResolvedValueOnce({ mimeType: 'image/png', base64: 'AQI=' });

    paste({ types: [] }); // WebKitGTK image or files: neither flavor is in-band.
    expect(controller.getControllerClipboardFiles).toHaveBeenCalledTimes(1);
    expect(controller.getControllerClipboardImage).toHaveBeenCalledTimes(1);
    paste({ types: ['text/uri-list'] });
    expect(controller.getControllerClipboardFiles).toHaveBeenCalledTimes(2);
    expect(controller.getControllerClipboardImage).toHaveBeenCalledTimes(1);
    expect(contexts).toEqual([]);
    finish({ files: [], isCut: false });
    await vi.waitFor(() => expect(contexts).toEqual([
      expect.objectContaining({ type: 'image', fileSize: 2 }),
      expect.objectContaining({ filePath: '/copied.txt' }),
    ]));
  });

  it('does not probe the system clipboard for ordinary Linux text paste', async () => {
    render();
    paste({ types: ['text/plain'], text: 'hello' });
    await act(async () => {});
    expect(container.querySelector('.rich-text-input')!.textContent).toBe('hello');
    expect(controller.getControllerClipboardFiles).not.toHaveBeenCalled();
    expect(controller.getControllerClipboardImage).not.toHaveBeenCalled();
  });

  it('uses controller staging for a captured path in an SSH workspace', async () => {
    render('remote-session', true);
    vi.spyOn(controller, 'getControllerFileMetadata').mockResolvedValue(metadata);
    vi.spyOn(controller, 'canUploadControllerFiles').mockReturnValue(true);
    vi.spyOn(controller, 'uploadControllerFileToRuntime').mockResolvedValue('openbitfun://runtime/workspace/attachments/id/doc.txt');
    const file = new File(['doc'], 'doc.txt');
    eventPaths.set(file, '/controller/doc.txt');
    paste({ files: [file], types: ['Files'] });
    eventPaths.clear();
    await vi.waitFor(() => expect(contexts[0]).toMatchObject({
      filePath: 'openbitfun://runtime/workspace/attachments/id/doc.txt',
      metadata: { controllerSourcePath: '/controller/doc.txt', externalFileSource: 'clipboard' },
    }));
    expect(workspaceAPI.getFileMetadata).not.toHaveBeenCalled();
    expect(controller.getControllerClipboardFiles).not.toHaveBeenCalled();
  });

  it('drops a native snapshot if the composer target changes before it arrives', async () => {
    render();
    let finish!: (snapshot: { files: string[]; isCut: boolean }) => void;
    vi.mocked(controller.getControllerClipboardFiles).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    paste({ types: ['Files'] });
    expect(controller.getControllerClipboardFiles).toHaveBeenCalledTimes(1);
    render('next');
    await act(async () => { finish({ files: ['/old.txt'], isCut: false }); });
    expect(workspaceAPI.getFileMetadata).not.toHaveBeenCalled();
    expect(contexts).toEqual([]);
    expect(notificationService.error).not.toHaveBeenCalled();
  });
});
