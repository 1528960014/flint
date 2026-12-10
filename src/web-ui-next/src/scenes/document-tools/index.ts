/** Cold contract for lane ⑤. Importing this file opens no document, installs no
 * listener and loads no renderer or conversion engine. Use under a Suspense boundary. */
import { lazy } from 'react';
export const loadPdfReader = () => import('./pdf/PdfReader').then(m=>({default:m.PdfReader}));
export const loadPdfReview = () => import('./pdf/PdfReader').then(m=>({default:m.PdfReview}));
export const loadMEditor = () => import('./markdown/MEditor').then(m=>({default:m.MEditor}));
export const loadPlanViewer = () => import('./PlanViewer').then(m=>({default:m.PlanViewer}));
export const loadLatexWorkspaceView = () => import('./LatexWorkspaceView').then(m=>({default:m.LatexWorkspaceView}));
export const loadImageViewer = () => import('./ImageViewer').then(m=>({default:m.ImageViewer}));
export const loadAnnotatedExport = () => import('./pdf/AnnotatedExport').then(m=>({default:m.AnnotatedExport}));
export const loadAnnotatedExportEngine = () => import('@/domains/document-tools/pdf/annotatedExport');
export const documentToolLoaders = {pdfReader:loadPdfReader,pdfReview:loadPdfReview,annotatedExport:loadAnnotatedExport,mEditor:loadMEditor,
  plan:loadPlanViewer,latex:loadLatexWorkspaceView,image:loadImageViewer} as const;

export const PdfReader=lazy(loadPdfReader), PdfReview=lazy(loadPdfReview), MEditor=lazy(loadMEditor),
  AnnotatedExport=lazy(loadAnnotatedExport), RichMarkdownEditor=MEditor, PlanViewer=lazy(loadPlanViewer), LatexWorkspaceView=lazy(loadLatexWorkspaceView), ImageViewer=lazy(loadImageViewer);
export type {AnnotatedExportProps} from './pdf/AnnotatedExport';
export type {PdfReaderProps, PdfReaderProps as PdfReviewProps} from './pdf/PdfReader';
export type {MEditorProps, MEditorHandle, MEditorMode} from './markdown/MEditor';
export type {PlanViewerProps} from './PlanViewer';
export type {LatexWorkspaceViewProps} from './LatexWorkspaceView';
export type {ImageViewerProps} from './ImageViewer';
