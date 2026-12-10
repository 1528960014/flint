import { lazy } from 'react';
export const VisualPane = lazy(() => import('./VisualComposition').then(m => ({ default: m.VisualPane })));
