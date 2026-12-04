/**
 * MiniAppGalleryScene — Local Mini App gallery scene.
 * Installed cards offer an in-app tab or an independent window.
 */
import { lazyWithRecovery } from '@/shared/utils/lazyWithRecovery';
import React, { Suspense } from 'react';

import type { MiniAppMeta } from '@/infrastructure/api/service-api/MiniAppAPI';
import GallerySkeleton from '@/app/components/GalleryLayout/GallerySkeleton';
import './MiniAppGalleryScene.scss';

const MiniAppLibraryView = lazyWithRecovery(() => import('./views/MiniAppLibraryView'));

interface MiniAppGallerySceneProps {
  initialDetailApp?: MiniAppMeta;
  onDetailBack?: () => void;
  detailBackLabel?: string;
}

const MiniAppGalleryScene: React.FC<MiniAppGallerySceneProps> = ({ initialDetailApp, onDetailBack, detailBackLabel }) => {
  return (
    <div className="miniapp-gallery-scene" data-openbitfun-scene="miniapp-gallery" data-openbitfun-part="root">
      <div className="miniapp-gallery-scene__content">
        <Suspense fallback={<GallerySkeleton />}>
          <MiniAppLibraryView
            initialDetailApp={initialDetailApp}
            onDetailBack={onDetailBack}
            detailBackLabel={detailBackLabel}
          />
        </Suspense>
      </div>
    </div>
  );
};

export default MiniAppGalleryScene;
