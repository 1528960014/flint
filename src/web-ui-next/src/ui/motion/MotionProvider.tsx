import { LazyMotion, MotionConfig } from 'motion/react';
import type { ReactNode } from 'react';
import { useMotionReduced } from './core-reduced-motion';

const loadFeatures = {
  animation: () => import('./features-animation').then(bundle => bundle.default),
  max: () => import('./features-max').then(bundle => bundle.default),
};

export type MotionFeatures = keyof typeof loadFeatures;
export interface MotionProviderProps {
  children: ReactNode;
  /** Mount-time bundle: opt into max for layout or drag. */
  features?: MotionFeatures;
}

/** Select the feature tier at the root of a motion subtree, not inside each recipe. */
export function MotionProvider({ children, features = 'animation' }: MotionProviderProps) {
  const reduced = useMotionReduced();
  return (
    <LazyMotion features={loadFeatures[features]} strict>
      <MotionConfig reducedMotion={reduced ? 'always' : 'never'} skipAnimations={reduced}>
        <>{children}</>
      </MotionConfig>
    </LazyMotion>
  );
}

// eslint-disable-next-line react-refresh/only-export-components -- Public companion hook lives in its own module.
export { useMotionReduced };
