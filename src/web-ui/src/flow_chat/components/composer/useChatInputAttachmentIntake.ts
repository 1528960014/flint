import { useCallback, useEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import { createLogger } from '@/shared/utils/logger';
import { notificationService } from '@/shared/notification-system';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { isPeerDeviceModeActive } from '@/infrastructure/peer-device/peerModeFlag';
import {
  isDesktopRuntime,
  isElectronRuntime,
  isLinuxDesktopRuntime,
  isTauriRuntime,
  isWindowsDesktopRuntime,
} from '@/infrastructure/runtime';
import { workspaceAPI } from '@/infrastructure/api/service-api/WorkspaceAPI';
import { useLocalFileDrop } from '@/infrastructure/files/useLocalFileDrop';
import { useWindowsFileDropPreview } from '@/infrastructure/files/useWindowsFileDropPreview';
import { resolveBrowserDroppedFilePaths } from '@/infrastructure/files/resolveBrowserDroppedFilePaths';
import { isNonLocalDispatchTarget } from '@/features/dispatch/types';
import type { ContextItem } from '@/shared/types/context';
import type { FileDropPosition, FileDropPreview } from '@/shared/types/fileDropPreview';
import type { Session } from '../../types/flow-chat';
import type { ClipboardFilePaste, RichTextInputElement } from '../RichTextInput';
import type { ChatInputRegistration } from '../chatInputRegistration';
import { CHAT_INPUT_CONFIG } from '../../constants/chatInputConfig';
import { createImageContextFromClipboard, createImageContextFromFile } from '../../utils/imageUtils';
import { isLocalWorkspaceSession } from '../../utils/sessionWorkspace';
import {
  buildControllerFileContexts,
  buildExternalFileContexts,
  normalizeExternalFilePath,
  partitionExternalDropFiles,
  resolveExternalFileIntakeAvailability,
  shouldAttemptNativeClipboardImageRead,
  type ExternalFileIntakeFailure,
  type ExternalFileSource,
} from '../../utils/externalFileIntake';
import {
  MAX_CONTROLLER_ATTACHMENT_BYTES,
  canUploadControllerFiles,
  getControllerClipboardFiles,
  getControllerClipboardImage,
  getControllerFileMetadata,
  readControllerImageContext,
  uploadControllerFileToRuntime,
  uploadClipboardDocument,
} from '../../utils/controllerFileTransfer';

const log = createLogger('ChatInputAttachmentIntake');
const RECENT_DROP_INTAKE_DEDUPE_MS = 500;

export interface ComposerFileDropStrategy {
  useWindowsPreview: boolean;
  useLocalDrop: boolean;
}

export function resolveComposerFileDropStrategy(options: {
  isTauri: boolean;
  isElectron: boolean;
  isWindowsDesktop: boolean;
  hasPreviewCallbacks: boolean;
  isActive: boolean;
}): ComposerFileDropStrategy {
  if (!options.isActive) {
    return { useWindowsPreview: false, useLocalDrop: false };
  }
  const useWindowsPreview =
    options.isTauri && options.isWindowsDesktop && options.hasPreviewCallbacks;
  const useLocalDrop = !options.isWindowsDesktop || options.isElectron;
  return { useWindowsPreview, useLocalDrop };
}

export interface RecentDropPathDeduper {
  shouldSkip(paths: string[], targetKey: string, now?: number): boolean;
  reset(): void;
}

export function createRecentDropPathDeduper(
  windowMs: number = RECENT_DROP_INTAKE_DEDUPE_MS,
): RecentDropPathDeduper {
  let last: { signature: string; targetKey: string; at: number } | null = null;
  return {
    shouldSkip(paths: string[], targetKey: string, now: number = Date.now()): boolean {
      const signature = paths
        .map(normalizeExternalFilePath)
        .filter(Boolean)
        .join('\0');
      if (!signature) return false;
      if (
        last
        && last.signature === signature
        && last.targetKey === targetKey
        && Math.abs(now - last.at) < windowMs
      ) {
        return true;
      }
      last = { signature, targetKey, at: now };
      return false;
    },
    reset(): void {
      last = null;
    },
  };
}

export interface ExternalFileIntakeRequest {
  availability: ReturnType<typeof resolveExternalFileIntakeAvailability>;
  sessionId: string | null;
  surfaceEpoch: number;
  targetKey: string;
  executionWorkspaceId: string;
}

// Observe failures immediately: the intake queue may be busy or the target may
// change before it consumes this snapshot.
async function captureNativeClipboardImage() {
  try {
    const image = await getControllerClipboardImage();
    return { image };
  } catch (error) {
    return { error };
  }
}

interface NativeClipboardRequest extends ExternalFileIntakeRequest {
  fileHint: boolean;
  paths: Promise<string[]>;
  image: ReturnType<typeof captureNativeClipboardImage> | null;
}

export interface UseChatInputAttachmentIntakeOptions {
  surfaceEpoch: number;
  effectiveTargetSessionId: string | null;
  effectiveTargetSession: Session | undefined;
  contextWorkspace: Parameters<typeof isLocalWorkspaceSession>[1];
  registration: ChatInputRegistration | undefined;
  sessionBoundWorkspacePath: string;
  sessionBoundRemoteConnectionId: string | undefined;
  executionWorkspaceId: string | undefined;
  isSceneActive: boolean;
  transferInFlight: boolean;
  isInterruptedTurnRecoveryInFlight: boolean;
  maxImageCount: number;
  currentImageCount: number;
  contextStore: {
    getState: () => { contexts: ContextItem[] };
  };
  addContext: (context: ContextItem) => void;
  richTextInputRef: RefObject<RichTextInputElement | null>;
  fileDropTargetRef: RefObject<HTMLElement | null> | undefined;
  externalFileDropTargetRef: RefObject<HTMLDivElement | null>;
  chatInputMountedRef: MutableRefObject<boolean>;
  effectiveTargetSessionIdRef: MutableRefObject<string | null>;
  undoImageStackRef: MutableRefObject<string[]>;
  onFileDragOverChange: ((isDragOver: boolean) => void) | undefined;
  onFileDragPreviewChange: ((preview: FileDropPreview | null) => void) | undefined;
  onFileDragPositionChange: ((position: FileDropPosition | null) => void) | undefined;
  t: (key: string, options?: Record<string, unknown>) => string;
}

export interface UseChatInputAttachmentIntakeResult {
  setContextFileDragOver: (isDragOver: boolean) => void;
  handleClipboardFiles: (paste: ClipboardFilePaste) => Promise<void>;
  handleHtmlExternalFilesDrop: (files: File[]) => Promise<void>;
  handleImageInput: () => void;
}

export function useChatInputAttachmentIntake({
  surfaceEpoch,
  effectiveTargetSessionId,
  effectiveTargetSession,
  contextWorkspace,
  registration,
  sessionBoundWorkspacePath,
  sessionBoundRemoteConnectionId,
  executionWorkspaceId,
  isSceneActive,
  transferInFlight,
  isInterruptedTurnRecoveryInFlight,
  maxImageCount,
  currentImageCount,
  contextStore,
  addContext,
  richTextInputRef,
  fileDropTargetRef,
  externalFileDropTargetRef,
  chatInputMountedRef,
  effectiveTargetSessionIdRef,
  undoImageStackRef,
  onFileDragOverChange,
  onFileDragPreviewChange,
  onFileDragPositionChange,
  t,
}: UseChatInputAttachmentIntakeOptions): UseChatInputAttachmentIntakeResult {
  const [nativeFileDragOver, setNativeFileDragOver] = useState(false);
  const [contextFileDragOver, setContextFileDragOver] = useState(false);
  const externalFileIntakeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const externalFileIntakeTargetKeyRef = useRef('');
  const recentDropDeduperRef = useRef<RecentDropPathDeduper | null>(null);
  if (!recentDropDeduperRef.current) {
    recentDropDeduperRef.current = createRecentDropPathDeduper();
  }

  const externalFileAvailability = resolveExternalFileIntakeAvailability({
    desktopRuntime: isDesktopRuntime(),
    remoteWorkspace: !isLocalWorkspaceSession(effectiveTargetSession, contextWorkspace),
    peerDevice: isPeerDeviceModeActive(),
    detachedDispatch: Boolean(effectiveTargetSession?.config.dispatchJobId)
      || isNonLocalDispatchTarget(effectiveTargetSession?.config.dispatchTarget),
  });
  const externalFileIntakeTargetKey = JSON.stringify([
    surfaceEpoch,
    effectiveTargetSessionId ?? '',
    registration?.registrationId ?? '',
    sessionBoundWorkspacePath,
    sessionBoundRemoteConnectionId ?? '',
    externalFileAvailability.supported ? 'supported' : externalFileAvailability.reason,
    effectiveTargetSession?.config.dispatchJobId ?? '',
    effectiveTargetSession?.config.dispatchTarget ?? null,
    executionWorkspaceId ?? '',
  ]);
  externalFileIntakeTargetKeyRef.current = externalFileIntakeTargetKey;

  const captureExternalFileIntakeRequest = useCallback((): ExternalFileIntakeRequest => ({
    availability: externalFileAvailability,
    sessionId: effectiveTargetSessionId,
    surfaceEpoch,
    targetKey: externalFileIntakeTargetKey,
    executionWorkspaceId: executionWorkspaceId ?? '',
  }), [
    surfaceEpoch,
    effectiveTargetSessionId,
    executionWorkspaceId,
    externalFileAvailability,
    externalFileIntakeTargetKey,
  ]);

  const isExternalFileIntakeRequestCurrent = useCallback((request: ExternalFileIntakeRequest) => (
    chatInputMountedRef.current
    && effectiveTargetSessionIdRef.current === request.sessionId
    && getActiveSurfaceScope().epoch === request.surfaceEpoch
    && externalFileIntakeTargetKeyRef.current === request.targetKey
  ), [chatInputMountedRef, effectiveTargetSessionIdRef]);

  const enqueueExternalFileIntake = useCallback((
    request: ExternalFileIntakeRequest,
    operation: () => Promise<void>,
  ): Promise<void> => {
    const queued = externalFileIntakeQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        if (!isExternalFileIntakeRequestCurrent(request)) return;
        await operation();
      })
      .catch((error) => {
        log.error('External file intake failed', error);
      });
    externalFileIntakeQueueRef.current = queued;
    return queued;
  }, [isExternalFileIntakeRequestCurrent]);

  const addClipboardImageFiles = useCallback(async (
    request: ExternalFileIntakeRequest,
    files: File[],
  ) => {
    let limitReached = false;
    for (const file of files) {
      if (!isExternalFileIntakeRequestCurrent(request)) return;
      const imageCount = contextStore.getState().contexts
        .filter(context => context.type === 'image')
        .length;
      if (imageCount >= maxImageCount) {
        limitReached = true;
        continue;
      }

      try {
        const imageContext = await createImageContextFromClipboard(file);
        if (!isExternalFileIntakeRequestCurrent(request)) return;
        const latestImageCount = contextStore.getState().contexts
          .filter(context => context.type === 'image')
          .length;
        if (latestImageCount >= maxImageCount) {
          limitReached = true;
          continue;
        }
        addContext(imageContext);
        undoImageStackRef.current.push(imageContext.id);
      } catch (error) {
        if (!isExternalFileIntakeRequestCurrent(request)) return;
        log.error('Failed to process clipboard image', { fileName: file.name, error });
        notificationService.error(
          `${t('input.imagePasteFailed')}: ${error instanceof Error ? error.message : t('error.unknown')}`,
          { duration: 3000 },
        );
      }
    }

    if (limitReached && isExternalFileIntakeRequestCurrent(request)) {
      notificationService.warning(
        t('input.maxImagesWarning', { count: maxImageCount }),
        { duration: 3000 },
      );
    }
  }, [addContext, contextStore, isExternalFileIntakeRequestCurrent, maxImageCount, t, undoImageStackRef]);

  /**
   * Host-side clipboard image read for engines that deliver paste events with
   * empty DataTransfer (WebKitGTK on Linux). Reuses the clipboard-image
   * intake, so limits and error reporting stay identical to the in-page path.
   */
  const readPastedClipboardImage = useCallback(async (request: NativeClipboardRequest) => {
    try {
      const snapshot = await request.image;
      if (!snapshot || !isExternalFileIntakeRequestCurrent(request)) return;
      if ('error' in snapshot) throw snapshot.error;
      const { image } = snapshot;
      if (!image) return;
      const binary = atob(image.base64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index);
      }
      const extension = image.mimeType === 'image/png' ? 'png' : 'jpg';
      const file = new File([bytes], `clipboard-image.${extension}`, { type: image.mimeType });
      await addClipboardImageFiles(request, [file]);
    } catch (error) {
      log.warn('Native clipboard image read failed', { error });
      if (String(error).includes('clipboard_image_unsupported:')) {
        notificationService.warning(t('input.clipboardImageToolsUnavailable'), {
          duration: 4000,
        });
      }
    }
  }, [addClipboardImageFiles, isExternalFileIntakeRequestCurrent, t]);

  const notifyExternalFileFailures = useCallback((
    failures: ExternalFileIntakeFailure[],
    addedCount: number,
    fileUnsupportedMessage?: string,
  ) => {
    if (failures.length === 0) return;
    const only = (reason: ExternalFileIntakeFailure['reason']) =>
      failures.every(failure => failure.reason === reason);
    const first = failures[0];
    const firstName = first.path.split(/[\\/]/).pop() || first.path;
    let message: string;
    if (only('image-limit')) {
      message = t('input.maxImagesWarning', { count: maxImageCount });
    } else if (only('directory')) {
      message = t('input.externalFiles.controllerDirectoryUnsupported');
    } else if (only('file-unsupported') && fileUnsupportedMessage) {
      message = fileUnsupportedMessage;
    } else if (failures.length === 1 && first.reason === 'too-large') {
      message = t('input.externalFiles.controllerFileTooLarge', {
        name: firstName,
        limit: Math.round(MAX_CONTROLLER_ATTACHMENT_BYTES / (1024 * 1024)),
      });
    } else if (failures.length === 1 && (first.reason === 'upload' || first.reason === 'read')) {
      message = t('input.externalFiles.controllerUploadFailed', {
        name: firstName,
        error: first.detail || t('error.unknown'),
      });
    } else {
      message = t('input.externalFiles.partialFailure', {
        failed: failures.length,
        added: addedCount,
      });
    }
    notificationService.warning(message, { duration: 5000 });
  }, [maxImageCount, t]);

  /**
   * Attach controller files to a session that executes elsewhere. Images are
   * sent as pixels; other files are staged on the execution host when it can
   * receive them. A controller path is never sent as a reference.
   */
  const uploadUnavailableMessage = useCallback((request: ExternalFileIntakeRequest, scope: ReturnType<typeof getActiveSurfaceScope>) => {
    const reason = request.availability.supported ? undefined : request.availability.reason;
    if (reason === 'web' || reason === 'detached-dispatch') return t(`input.externalFiles.unsupported.${reason}`);
    if (!request.executionWorkspaceId) return t('input.externalFiles.controllerFilesNeedWorkspace');
    if (!canUploadControllerFiles(scope)) return t('input.externalFiles.unsupported.peer-device');
    return undefined;
  }, [t]);

  const addControllerFiles = useCallback(async (
    request: ExternalFileIntakeRequest,
    source: ExternalFileSource,
    paths: string[],
  ) => {
    const scope = getActiveSurfaceScope();
    if (scope.epoch !== request.surfaceEpoch) return;
    const workspaceId = request.executionWorkspaceId;
    const fileUnsupportedMessage = uploadUnavailableMessage(request, scope);
    const uploadable = fileUnsupportedMessage === undefined;
    const isCurrent = () => isExternalFileIntakeRequestCurrent(request);
    let announcedUpload = false;

    const result = await buildControllerFileContexts({
      source,
      paths,
      existingContexts: contextStore.getState().contexts,
      maxImageCount,
      maxFileBytes: MAX_CONTROLLER_ATTACHMENT_BYTES,
      loadMetadata: getControllerFileMetadata,
      readImage: (path, name) => readControllerImageContext(path, name),
      uploadFile: uploadable
        ? (path, name) => {
            if (!announcedUpload) {
              announcedUpload = true;
              notificationService.info(
                t('input.externalFiles.controllerUploading', { count: paths.length }),
                { duration: 2500 },
              );
            }
            return uploadControllerFileToRuntime({
              path,
              name,
              workspaceId,
              scope,
              isCurrent,
            });
          }
        : undefined,
      isCurrent,
    });
    if (!isCurrent()) return;

    for (const context of result.contexts) {
      addContext(context);
      if (context.type === 'image') {
        undoImageStackRef.current.push(context.id);
      } else {
        richTextInputRef.current?.insertTag?.(context);
      }
    }
    notifyExternalFileFailures(result.failures, result.contexts.length, fileUnsupportedMessage);
  }, [
    addContext,
    contextStore,
    isExternalFileIntakeRequestCurrent,
    maxImageCount,
    notifyExternalFileFailures,
    richTextInputRef,
    t,
    undoImageStackRef,
    uploadUnavailableMessage,
  ]);

  const addExternalPaths = useCallback(async (
    request: ExternalFileIntakeRequest,
    source: ExternalFileSource,
    paths: string[],
  ) => {
    if (!request.availability.supported && request.availability.reason === 'web') {
      notificationService.warning(
        t(`input.externalFiles.unsupported.${request.availability.reason}`),
        { duration: 4000 },
      );
      return;
    }
    if (paths.length === 0) {
      notificationService.error(
        t(source === 'clipboard'
          ? 'input.externalFiles.clipboardPathsUnavailable'
          : 'input.externalFiles.dropPathsUnavailable'),
        { duration: 4000 },
      );
      return;
    }
    if (!request.availability.supported) {
      await addControllerFiles(request, source, paths);
      return;
    }

    const result = await buildExternalFileContexts({
      source,
      paths,
      existingContexts: contextStore.getState().contexts,
      workspacePath: sessionBoundWorkspacePath || undefined,
      maxImageCount,
      loadMetadata: pathToInspect => workspaceAPI.getFileMetadata(pathToInspect),
    });
    if (!isExternalFileIntakeRequestCurrent(request)) return;

    for (const context of result.contexts) {
      addContext(context);
      if (context.type !== 'image') {
        richTextInputRef.current?.insertTag?.(context);
      }
    }

    notifyExternalFileFailures(result.failures, result.contexts.length);
  }, [
    addContext,
    addControllerFiles,
    contextStore,
    isExternalFileIntakeRequestCurrent,
    maxImageCount,
    notifyExternalFileFailures,
    richTextInputRef,
    sessionBoundWorkspacePath,
    t,
  ]);

  /**
   * Host-side clipboard file read for engines that deliver paste events with
   * empty DataTransfer (WebKitGTK on Linux). A copied file or folder reaches
   * the clipboard as a URI list and never as an image payload, so an
   * image-only fallback silently dropped every file paste.
   */
  const readPastedClipboardFiles = useCallback(async (request: NativeClipboardRequest) => {
    const paths = await request.paths;
    if (!isExternalFileIntakeRequestCurrent(request)) return true;
    // A Files-only gesture with no paths should report the missing attachment;
    // an empty clipboard or URI-list probe without a file remains a no-op.
    if (!paths.length && (!request.fileHint || request.image)) return false;
    await addExternalPaths(request, 'clipboard', paths);
    return true;
  }, [addExternalPaths, isExternalFileIntakeRequestCurrent]);

  const intakeExternalPaths = useCallback((
    source: ExternalFileSource,
    paths: string[],
  ) => {
    const request = captureExternalFileIntakeRequest();
    if (
      source === 'drop'
      && paths.length > 0
      && recentDropDeduperRef.current?.shouldSkip(paths, request.targetKey)
    ) {
      return Promise.resolve();
    }
    return enqueueExternalFileIntake(
      request,
      () => addExternalPaths(request, source, paths),
    );
  }, [addExternalPaths, captureExternalFileIntakeRequest, enqueueExternalFileIntake]);

  const addClipboardDocuments = useCallback(async (request: ExternalFileIntakeRequest, files: File[]) => {
    const isCurrent = () => isExternalFileIntakeRequestCurrent(request);
    if (!files.length || !isCurrent()) return;

    // WebView2 can resolve the original controller paths from these File handles.
    if (isWindowsDesktopRuntime() && isTauriRuntime()) {
      let paths: string[] = [];
      try {
        paths = await resolveBrowserDroppedFilePaths(files);
      } catch (error) {
        log.debug('No native path for clipboard documents', { error });
      }
      if (!isCurrent()) return;
      if (paths.length === files.length && paths.every(Boolean)) {
        await addExternalPaths(request, 'clipboard', paths);
        return;
      }
    }

    const scope = getActiveSurfaceScope();
    const unavailable = uploadUnavailableMessage(request, scope);
    if (unavailable !== undefined) {
      notificationService.warning(unavailable, { duration: 5000 });
      return;
    }

    const failures: ExternalFileIntakeFailure[] = [];
    let added = 0;
    for (const file of files) {
      if (!isCurrent()) return;
      if (file.size > MAX_CONTROLLER_ATTACHMENT_BYTES) {
        failures.push({ path: file.name, reason: 'too-large' });
        continue;
      }
      try {
        const filePath = await uploadClipboardDocument(file, {
          workspaceId: request.executionWorkspaceId, scope, isCurrent,
        });
        if (!isCurrent()) return;
        const context: ContextItem = {
          type: 'file', id: crypto.randomUUID(), timestamp: Date.now(),
          filePath, fileName: file.name, fileSize: file.size, mimeType: file.type || undefined,
          metadata: { controllerUpload: true, externalFileSource: 'clipboard' },
        };
        addContext(context);
        richTextInputRef.current?.insertTag?.(context);
        added++;
      } catch (error) {
        failures.push({ path: file.name, reason: 'upload', detail: error instanceof Error ? error.message : String(error) });
      }
    }
    if (isCurrent()) notifyExternalFileFailures(failures, added);
  }, [
    addContext, addExternalPaths, isExternalFileIntakeRequestCurrent,
    notifyExternalFileFailures, richTextInputRef, uploadUnavailableMessage,
  ]);

  const handleClipboardFiles = useCallback((paste: ClipboardFilePaste) => {
    const request = captureExternalFileIntakeRequest();
    return enqueueExternalFileIntake(request, async () => {
      if (paste.paths?.length) await addExternalPaths(request, 'clipboard', paste.paths);
      if (paste.documents?.length) await addClipboardDocuments(request, paste.documents);
      await addClipboardImageFiles(request, paste.fallbackImages);
      if (!isExternalFileIntakeRequestCurrent(request)) return;
      if (paste.hasNonImageFiles || (!paste.paths?.length && !paste.fallbackImages.length && !paste.documents?.length)) {
        if (request.availability.supported) {
          notificationService.error(t('input.externalFiles.clipboardPathsUnavailable'), { duration: 4000 });
        } else {
          notificationService.warning(t(`input.externalFiles.unsupported.${request.availability.reason}`), { duration: 4000 });
        }
      }
    });
  }, [
    addClipboardDocuments,
    addClipboardImageFiles,
    addExternalPaths,
    captureExternalFileIntakeRequest,
    enqueueExternalFileIntake,
    isExternalFileIntakeRequestCurrent,
    t,
  ]);

  const handleHtmlExternalFilesDrop = useCallback((files: File[]) => {
    const request = captureExternalFileIntakeRequest();
    const dropReceivedAt = Date.now();
    // Synchronously partition and deduplicate already-resolved paths so that on
    // Electron (where both preload `useLocalFileDrop` and DOM `drop` fire for
    // the same gesture) neither handler double-intakes the same paths.
    const initialDropPayload = partitionExternalDropFiles(
      files,
      request.availability.supported || request.availability.reason !== 'web',
    );
    const hasInitialPaths = initialDropPayload.paths.length > 0;
    const initialPathsDeduplicated = hasInitialPaths
      && Boolean(
        recentDropDeduperRef.current?.shouldSkip(
          initialDropPayload.paths,
          request.targetKey,
          dropReceivedAt,
        ),
      );
    if (
      initialPathsDeduplicated
      && initialDropPayload.fallbackImages.length === 0
      && !initialDropPayload.hasUnavailableFiles
    ) {
      return Promise.resolve();
    }

    return enqueueExternalFileIntake(request, async () => {
      if (!request.availability.supported && request.availability.reason !== 'web') {
        // Files with a controller path go through the controller intake, which
        // de-duplicates against the native drop of the same paths. Pathless
        // images already carry their pixels.
        let dropPayload = initialDropPayload;
        let skipResolvedPaths = initialPathsDeduplicated;
        if (dropPayload.paths.length !== files.length && files.length > 0) {
          try {
            // Controller-local command: resolves paths on this device.
            const resolvedPaths = await resolveBrowserDroppedFilePaths(files);
            if (resolvedPaths.length === files.length && resolvedPaths.every(Boolean)) {
              dropPayload = { paths: resolvedPaths, fallbackImages: [], hasUnavailableFiles: false };
              skipResolvedPaths = Boolean(
                recentDropDeduperRef.current?.shouldSkip(
                  resolvedPaths,
                  request.targetKey,
                  dropReceivedAt,
                ),
              );
            }
          } catch (error) {
            log.warn('Failed to resolve browser-dropped file paths', error);
          }
        }
        await addClipboardImageFiles(request, dropPayload.fallbackImages);
        if (dropPayload.paths.length > 0 && !skipResolvedPaths) {
          await addControllerFiles(request, 'drop', dropPayload.paths);
        }
        if (dropPayload.hasUnavailableFiles && isExternalFileIntakeRequestCurrent(request)) {
          notificationService.warning(
            t('input.externalFiles.dropPathsUnavailable'),
            { duration: 4000 },
          );
        }
        return;
      }
      const dropPayload = partitionExternalDropFiles(
        files,
        request.availability.supported,
      );
      let paths = dropPayload.paths;
      let fallbackImages = dropPayload.fallbackImages;
      let hasUnavailableFiles = dropPayload.hasUnavailableFiles;
      let skipResolvedPaths = initialPathsDeduplicated;

      if (request.availability.supported && paths.length !== files.length && files.length > 0) {
        try {
          const resolvedPaths = await resolveBrowserDroppedFilePaths(files);
          if (resolvedPaths.length === files.length && resolvedPaths.every(Boolean)) {
            paths = resolvedPaths;
            fallbackImages = [];
            hasUnavailableFiles = false;
            skipResolvedPaths = Boolean(
              recentDropDeduperRef.current?.shouldSkip(
                resolvedPaths,
                request.targetKey,
                dropReceivedAt,
              ),
            );
          } else {
            log.warn('Browser drop path resolution returned an incomplete result', {
              expectedCount: files.length,
              resolvedCount: resolvedPaths.length,
            });
          }
        } catch (error) {
          log.warn('Failed to resolve browser-dropped file paths', error);
        }
      }

      if (request.availability.supported && paths.length > 0 && !skipResolvedPaths) {
        await addExternalPaths(request, 'drop', paths);
      }

      await addClipboardImageFiles(request, fallbackImages);

      if (!isExternalFileIntakeRequestCurrent(request)) return;
      if (!request.availability.supported && (hasUnavailableFiles || paths.length > 0)) {
        notificationService.warning(
          t(`input.externalFiles.unsupported.${request.availability.reason}`),
          { duration: 4000 },
        );
      } else if (request.availability.supported && hasUnavailableFiles) {
        notificationService.warning(
          t('input.externalFiles.dropPathsUnavailable'),
          { duration: 4000 },
        );
      }
    });
  }, [
    addClipboardImageFiles,
    addControllerFiles,
    addExternalPaths,
    captureExternalFileIntakeRequest,
    enqueueExternalFileIntake,
    isExternalFileIntakeRequestCurrent,
    t,
  ]);

  useEffect(() => {
    const inputElement = richTextInputRef.current;
    if (!inputElement) return;
    const handleImagePaste = (event: Event) => {
      const file = (event as CustomEvent<{ file?: File }>).detail?.file;
      if (!file) return;
      const request = captureExternalFileIntakeRequest();
      void enqueueExternalFileIntake(
        request,
        () => addClipboardImageFiles(request, [file]),
      );
    };
    const handlePasteFallback = (event: Event) => {
      // WebKitGTK does not deliver pasted OS clipboard content in-band: an
      // image clipboard arrives with no DataTransfer types, and a copied file
      // arrives as a `text/uri-list` target. Both need the host read.
      if (event.defaultPrevented) return;
      if (!externalFileAvailability.supported && externalFileAvailability.reason === 'web') return;
      const clipboardData = (event as ClipboardEvent).clipboardData;
      if (clipboardData?.files?.length) return;
      const items = Array.from(clipboardData?.items ?? []).filter(item => item.kind === 'file');
      if (items.some(item => item.getAsFile())) return;

      const types = Array.from(clipboardData?.types ?? []);
      const fileHint = types.includes('Files') || items.length > 0;
      const emptyTyped = shouldAttemptNativeClipboardImageRead(types);
      if (!fileHint) {
        if (!emptyTyped && !isLinuxDesktopRuntime()) return;
        if (!emptyTyped && !types.includes('text/uri-list')) return;
        if (emptyTyped && (clipboardData?.getData('text/plain') || clipboardData?.getData('text/html'))) return;
      } else {
        // The editor must not submit a second, empty file intake.
        event.preventDefault();
      }

      const target = captureExternalFileIntakeRequest();
      if (!isExternalFileIntakeRequestCurrent(target)) return;

      // Start the required controller reads now; only admission waits its turn.
      const request: NativeClipboardRequest = {
        ...target,
        fileHint,
        paths: getControllerClipboardFiles().then(({ files }) => files, error => {
          log.warn('Native clipboard file read failed', { error });
          return [];
        }),
        image: emptyTyped ? captureNativeClipboardImage() : null,
      };
      void enqueueExternalFileIntake(
        request,
        async () => {
          // A copied file or folder only exists as a clipboard URI list; when
          // the host finds one it owns the paste.
          if (await readPastedClipboardFiles(request)) return;
          // An OS image clipboard is the only payload WebKitGTK starves of
          // types; a typed paste keeps its in-page text path.
          if (!emptyTyped) return;
          await readPastedClipboardImage(request);
        },
      );
    };
    inputElement.addEventListener('imagePaste', handleImagePaste);
    inputElement.addEventListener('paste', handlePasteFallback);
    return () => {
      inputElement.removeEventListener('imagePaste', handleImagePaste);
      inputElement.removeEventListener('paste', handlePasteFallback);
    };
  }, [
    addClipboardImageFiles,
    captureExternalFileIntakeRequest,
    enqueueExternalFileIntake,
    externalFileAvailability,
    isExternalFileIntakeRequestCurrent,
    readPastedClipboardFiles,
    readPastedClipboardImage,
    richTextInputRef,
  ]);

  const fileDropStrategy = resolveComposerFileDropStrategy({
    isTauri: isTauriRuntime(),
    isElectron: isElectronRuntime(),
    isWindowsDesktop: isWindowsDesktopRuntime(),
    hasPreviewCallbacks: Boolean(
      fileDropTargetRef && onFileDragPreviewChange && onFileDragPositionChange,
    ),
    isActive: isSceneActive && !transferInFlight && !isInterruptedTurnRecoveryInFlight,
  });

  useWindowsFileDropPreview({
    targetRef: fileDropTargetRef ?? externalFileDropTargetRef,
    enabled: fileDropStrategy.useWindowsPreview,
    onDragOver: setNativeFileDragOver,
    onPreview: preview => onFileDragPreviewChange?.(preview),
    onPosition: position => onFileDragPositionChange?.(position),
    onDropPaths: paths => intakeExternalPaths('drop', paths),
  });

  useLocalFileDrop({
    targetRef: fileDropTargetRef ?? externalFileDropTargetRef,
    enabled: fileDropStrategy.useLocalDrop,
    onDropPaths: paths => intakeExternalPaths('drop', paths),
    onDragOver: setNativeFileDragOver,
  });

  useEffect(() => {
    onFileDragOverChange?.(isSceneActive && !transferInFlight
      && !isInterruptedTurnRecoveryInFlight && (nativeFileDragOver || contextFileDragOver));
  }, [
    onFileDragOverChange,
    isSceneActive,
    transferInFlight,
    isInterruptedTurnRecoveryInFlight,
    nativeFileDragOver,
    contextFileDragOver,
  ]);

  useEffect(() => () => onFileDragOverChange?.(false), [onFileDragOverChange]);

  const handleImageInput = useCallback(() => {
    const remaining = maxImageCount - currentImageCount;
    if (remaining <= 0) {
      notificationService.warning(t('input.maxImagesWarning', { count: maxImageCount }), { duration: 3000 });
      return;
    }

    const input = document.createElement('input');
    input.type = 'file';
    input.accept = CHAT_INPUT_CONFIG.image.acceptedTypes.join(',');
    input.multiple = true;

    // WebKitGTK never fires `change` on a detached file input after the native
    // chooser closes, so a detached picker silently dropped every selection on
    // Linux. Mounting the element offscreen keeps WebKitGTK on the same path as
    // WebView2 and WKWebView. `display: none` is deliberately avoided because
    // some WebKit builds refuse to open a chooser for a display:none input.
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.top = '0';
    input.style.width = '1px';
    input.style.height = '1px';
    input.style.opacity = '0';

    const dismissPicker = () => {
      window.removeEventListener('focus', dismissPicker);
      input.onchange = null;
      input.remove();
    };
    // Cancelling the chooser never fires `change`; reclaim the node the next
    // time the window regains focus.
    window.addEventListener('focus', dismissPicker);

    input.onchange = async (e) => {
      dismissPicker();
      const files = (e.target as HTMLInputElement).files;
      if (!files || files.length === 0) return;

      const fileArray = Array.from(files).slice(0, remaining);
      if (files.length > remaining) {
        notificationService.warning(t('input.maxImagesWarning', { count: maxImageCount }), { duration: 3000 });
      }

      for (const file of fileArray) {
        try {
          const imageContext = await createImageContextFromFile(file);
          addContext(imageContext);
        } catch (error) {
          log.error('Failed to process image', { fileName: file.name, error });
          notificationService.error(
            `${file.name}: ${error instanceof Error ? error.message : t('error.processingFailed')}`,
            { duration: 3000 },
          );
        }
      }
    };

    document.body.appendChild(input);
    input.click();
  }, [addContext, currentImageCount, maxImageCount, t]);

  return {
    setContextFileDragOver,
    handleClipboardFiles,
    handleHtmlExternalFilesDrop,
    handleImageInput,
  };
}
