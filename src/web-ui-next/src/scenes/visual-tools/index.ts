// Entry contract for lane ⑤. Importing this barrel does not evaluate ANY renderer,
// SDK singleton, parser, chart registrations, guest script or product catalog.
import {lazy} from 'react';
export type {MermaidFenceBlockProps} from './MermaidFenceBlock';
export type {VisualAnswerViewProps} from './VisualAnswerView';
export type {GenerativeWidgetViewProps} from './GenerativeWidgetView';
export type {FigureSandboxFrameProps} from './FigureSandboxFrame';
export type {LiveResourceBindingProps} from './LiveResourceBinding';
export type {GenUIReplay,GenUIStateSnapshot} from '@/domains/visual-tools/genui/replay';
export type {FigureStateSnapshot} from '@/domains/visual-tools/figure/stateStorage';
export type {VisualOrigin,VisualScope} from '@/domains/visual-tools/scope';
export type {VisualReference,VisualHistory} from '@/domains/visual-tools/visual/writeSnapshot';

export const loadMermaidFenceBlock=()=>import('./MermaidFenceBlock').then(m=>({default:m.MermaidFenceBlock}));
export const loadVisualAnswerView=()=>import('./VisualAnswerView').then(m=>({default:m.VisualAnswerView}));
export const loadGenerativeWidgetView=()=>import('./GenerativeWidgetView').then(m=>({default:m.GenerativeWidgetView}));
export const loadFigureSandboxFrame=()=>import('./FigureSandboxFrame').then(m=>({default:m.FigureSandboxFrame}));
export const loadLiveResourceBinding=()=>import('./LiveResourceBinding').then(m=>({default:m.LiveResourceBinding}));
export const LiveResourceBinding=lazy(loadLiveResourceBinding);
export const MermaidFenceBlock=lazy(loadMermaidFenceBlock);
export const VisualAnswerView=lazy(loadVisualAnswerView);
export const GenerativeWidgetView=lazy(loadGenerativeWidgetView);
export const FigureSandboxFrame=lazy(loadFigureSandboxFrame);
