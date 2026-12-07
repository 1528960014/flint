import React, { useCallback, type ReactNode, type RefObject } from 'react';
import { ContextDropZone } from '@/shared/context-system';
import { notificationService } from '@/shared/notification-system';
import { isWindowsDesktopRuntime } from '@/infrastructure/runtime';
import type { ContextItem } from '@/shared/types/context';
import { ChatInputAttachments } from '../ChatInputAttachments';
import type { RichTextInputElement } from '../RichTextInput';

export interface ChatInputAttachmentDropZoneProps {
  fileDropTargetRef: RefObject<HTMLElement | null> | undefined;
  presentation: 'standard' | 'conversation';
  disabled: boolean;
  transferInFlight: boolean;
  currentImageCount: number;
  maxImageCount: number;
  richTextInputRef: RefObject<RichTextInputElement | null>;
  onDragStateChange: (isDragOver: boolean) => void;
  onHtmlExternalFilesDrop: (files: File[]) => Promise<void>;
  t: (key: string, options?: Record<string, unknown>) => string;
  children: ReactNode;
}

export const ChatInputAttachmentDropZone: React.FC<ChatInputAttachmentDropZoneProps> = ({
  fileDropTargetRef,
  presentation,
  disabled,
  transferInFlight,
  currentImageCount,
  maxImageCount,
  richTextInputRef,
  onDragStateChange,
  onHtmlExternalFilesDrop,
  t,
  children,
}) => {
  const handleContextAdded = useCallback((context: ContextItem) => {
    if (context.type === 'image' && currentImageCount >= maxImageCount) {
      notificationService.warning(t('input.maxImagesWarning', { count: maxImageCount }), { duration: 3000 });
      return;
    }
    // Images are shown as separate thumbnails outside the editor; they
    // don't get an inline #img: pill. All other context types do.
    if (
      context.type !== 'image' &&
      richTextInputRef.current &&
      (richTextInputRef.current as any).insertTag
    ) {
      (richTextInputRef.current as any).insertTag(context);
    }
  }, [currentImageCount, maxImageCount, richTextInputRef, t]);

  return (
    <ContextDropZone
      extendedTargetRef={fileDropTargetRef}
      onDragStateChange={onDragStateChange}
      acceptedTypes={['file', 'directory', 'image', 'code-snippet', 'mermaid-diagram']}
      className={`openbitfun-chat-input-drop-zone${presentation === 'conversation' ? ' openbitfun-chat-input-drop-zone--conversation' : ''}`}
      disabled={disabled}
      onExternalFilesDrop={
        isWindowsDesktopRuntime() && !transferInFlight
          ? files => { void onHtmlExternalFilesDrop(files); }
          : undefined
      }
      onContextAdded={handleContextAdded}
    >
      {children}
    </ContextDropZone>
  );
};

export interface ChatInputAttachmentSlotProps {
  sessionKey: string;
  contexts: ContextItem[];
  surfaceEpoch: number;
  onRemove: (id: string) => void;
  onUpdateComment: (id: string, comment: string) => void;
}

export const ChatInputAttachmentSlot: React.FC<ChatInputAttachmentSlotProps> = ({
  sessionKey,
  contexts,
  surfaceEpoch,
  onRemove,
  onUpdateComment,
}) => (
  <ChatInputAttachments
    key={sessionKey}
    contexts={contexts}
    surfaceEpoch={surfaceEpoch}
    onRemove={onRemove}
    onUpdate={onUpdateComment}
  />
);
