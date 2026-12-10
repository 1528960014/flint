import { lazy, Suspense } from 'react';
import type { SceneSlots } from '@/domains/contracts/sceneSlots';
import { MermaidFenceBlock } from '@/scenes/visual-tools';
const SurfaceSettings = lazy(() => import('./SurfaceSettings'));
export const slots: SceneSlots = {
  promptEditor: lazy(()=>import('@/scenes/document-tools/markdown/MEditor').then(m=>({default:m.MEditor}))),
  document: lazy(() => import('./DocumentView').then(m=>({default:m.DocumentView}))),
  settings: SurfaceSettings, voice:lazy(()=>import('./VoiceSlot')),
  renderFence: f => f.language?.toLowerCase() === 'mermaid' ? <Suspense fallback={<pre>{f.code}</pre>}>
    <MermaidFenceBlock code={f.code} isStreaming={f.streaming} fenceClosed={f.fenceClosed} /></Suspense> : null,
  reply: lazy(() => import('./VisualComposition').then(m=>({default:m.Reply}))),
  widget: lazy(() => import('./VisualComposition').then(m=>({default:m.Widget}))),
};
