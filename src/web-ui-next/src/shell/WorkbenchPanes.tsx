import { memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { PaneSlot } from '@/domains/contracts/layout';
import { SplitPane, SpringPresence } from '@/ui';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { RightPreviewSlot } from './RightPreviewSlot';
import { SceneBoundary } from './SceneBoundary';

type PreviewProps = { slot?: PaneSlot; renderPreview?: (slot: PaneSlot) => ReactNode };
export function PreviewFace({ slot, renderPreview, onPaint }: PreviewProps & { onPaint?: (painted: boolean) => void }) {
  // Only a mounted face may retain its last resource for exit. Release on
  // unmount instead of caching a previous workspace's document in the shell.
  const last = useRef(slot);
  useLayoutEffect(() => { if (slot?.contentRef) last.current = slot; }, [slot]);
  useLayoutEffect(() => { onPaint?.(true); return () => onPaint?.(false); }, [onPaint]);
  return <SceneBoundary label="预览加载失败" onDismiss={useWorkbenchLayoutStore.getState().closeSecondaryPane}>
    <RightPreviewSlot snapshot={slot?.contentRef ? slot : last.current} renderContent={renderPreview} />
  </SceneBoundary>;
}

export const WorkbenchPanes = memo(function WorkbenchPanes({ scene, primary, slot, visible, width, compact, renderPreview }: PreviewProps & {
  scene: string; primary: ReactNode; visible: boolean; width: number; compact: boolean;
}) {
  const [painted, setPainted] = useState(false);
  const shown = visible && !compact;
  return <SplitPane secondaryWidth={width} secondaryVisible={!compact && (shown || painted)}
    className={'relative [&>[data-slot=split-secondary]]:border-0 [&>[data-slot=split-secondary]]:bg-transparent' +
      (shown ? '' : ' [&>[data-slot=split-secondary]]:pointer-events-none [&>[data-slot=split-secondary]]:absolute [&>[data-slot=split-secondary]]:inset-y-0 [&>[data-slot=split-secondary]]:end-0')}
    primary={<div data-slot="scene-stage" className="relative isolate min-h-0 min-w-0 flex-1">
      <SpringPresence present presenceKey={scene} preset="scene"
        className="absolute inset-0 z-1 flex min-h-0 aria-hidden:z-0 min-w-0 flex-col overflow-hidden bg-canvas">
        <SceneBoundary label="场景加载失败">{primary}</SceneBoundary>
      </SpringPresence>
    </div>}
    secondary={<SpringPresence present={shown} initial preset="sheet" data-side="end"
      className="h-full min-h-0 border-s-[length:var(--flint-hairline)] border-border bg-surface">
      <PreviewFace slot={slot} renderPreview={renderPreview} onPaint={setPainted} />
    </SpringPresence>} />;
});
