import React, { Suspense, lazy } from 'react';
import { usePrismSuite } from './usePrismSuite';
import type { PrismMascotRigProps } from './PrismMascotRig';
import type { PrismWorkbenchEnhancerProps } from './PrismWorkbenchEnhancer';
import type { PrismHomeStudioProps } from './PrismHomeStudio';
import type { PrismPeriodicModelPickerProps } from './PrismPeriodicModelPicker';
import type { PrismEffortSliderProps } from './PrismEffortSlider';
import type {
  PrismContextVialGlyphProps,
  PrismDualWindowQuotaProps,
} from './PrismContextVial';
import type { AntigravityQuotaGridProps } from './AntigravityQuotaGrid';
import type { PrismWidgetsSettingsCardProps } from './PrismWidgetsSettingsCard';

const PrismWallpaperLayerLazy = lazy(() =>
  import('./PrismWallpaperLayer').then(m => ({ default: m.PrismWallpaperLayer })),
);

const PrismWorkbenchEnhancerLazy = lazy(() =>
  import('./PrismWorkbenchEnhancer').then(m => ({ default: m.PrismWorkbenchEnhancer })),
);

const PrismMascotRigLazy = lazy(() =>
  import('./PrismMascotRig').then(m => ({ default: m.PrismMascotRig })),
);

const PrismHomeStudioLazy = lazy(() =>
  import('./PrismHomeStudio').then(m => ({ default: m.PrismHomeStudio })),
);

const PrismPeriodicModelPickerLazy = lazy(() =>
  import('./PrismPeriodicModelPicker').then(m => ({ default: m.PrismPeriodicModelPicker })),
);

const PrismEffortSliderLazy = lazy(() =>
  import('./PrismEffortSlider').then(m => ({ default: m.PrismEffortSlider })),
);

const PrismContextVialGlyphLazy = lazy(() =>
  import('./PrismContextVial').then(m => ({ default: m.PrismContextVialGlyph })),
);

const PrismDualWindowQuotaLazy = lazy(() =>
  import('./PrismContextVial').then(m => ({ default: m.PrismDualWindowQuota })),
);

const AntigravityQuotaGridLazy = lazy(() =>
  import('./AntigravityQuotaGrid').then(m => ({ default: m.AntigravityQuotaGrid })),
);

const PrismWidgetsSettingsCardLazy = lazy(() =>
  import('./PrismWidgetsSettingsCard').then(m => ({ default: m.PrismWidgetsSettingsCard })),
);

export const LazyPrismWallpaperLayer: React.FC = () => {
  const { wallpaperActive } = usePrismSuite();
  if (!wallpaperActive) return null;
  return (
    <Suspense fallback={null}>
      <PrismWallpaperLayerLazy />
    </Suspense>
  );
};

export const LazyPrismWorkbenchEnhancer: React.FC<PrismWorkbenchEnhancerProps> = (props) => {
  const { workbenchEnhancerActive } = usePrismSuite();
  if (!workbenchEnhancerActive || props.active === false) return null;
  return (
    <Suspense fallback={null}>
      <PrismWorkbenchEnhancerLazy {...props} />
    </Suspense>
  );
};

export const LazyPrismMascotRig: React.FC<PrismMascotRigProps> = (props) => {
  const { mascotActive } = usePrismSuite();
  if (!mascotActive) return null;
  return (
    <Suspense fallback={null}>
      <PrismMascotRigLazy {...props} />
    </Suspense>
  );
};

export const LazyPrismHomeStudio: React.FC<PrismHomeStudioProps> = (props) => (
  <Suspense fallback={null}>
    <PrismHomeStudioLazy {...props} />
  </Suspense>
);

export const LazyPrismPeriodicModelPicker: React.FC<PrismPeriodicModelPickerProps> = (props) => (
  <Suspense fallback={null}>
    <PrismPeriodicModelPickerLazy {...props} />
  </Suspense>
);

export const LazyPrismEffortSlider: React.FC<PrismEffortSliderProps> = (props) => (
  <Suspense fallback={null}>
    <PrismEffortSliderLazy {...props} />
  </Suspense>
);

export const LazyPrismContextVialGlyph: React.FC<PrismContextVialGlyphProps> = (props) => (
  <Suspense fallback={null}>
    <PrismContextVialGlyphLazy {...props} />
  </Suspense>
);

export const LazyPrismDualWindowQuota: React.FC<PrismDualWindowQuotaProps> = (props) => (
  <Suspense fallback={null}>
    <PrismDualWindowQuotaLazy {...props} />
  </Suspense>
);

export const LazyAntigravityQuotaGrid: React.FC<AntigravityQuotaGridProps> = (props) => (
  <Suspense fallback={null}>
    <AntigravityQuotaGridLazy {...props} />
  </Suspense>
);

export const LazyPrismWidgetsSettingsCard: React.FC<PrismWidgetsSettingsCardProps> = (props) => (
  <Suspense fallback={null}>
    <PrismWidgetsSettingsCardLazy {...props} />
  </Suspense>
);
