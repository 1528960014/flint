import React, { useEffect, useRef, useState } from 'react';
import { usePrismSuite } from './usePrismSuite';
import {
  loadPrismWallpaper,
  subscribePrismWallpaper,
  type StoredPrismWallpaper,
} from './prismWallpaperDb';
import './PrismWallpaperLayer.scss';

/**
 * Custom Static / Video Wallpaper Layer (Ch7, Beta).
 * Mounted ONLY when a Prism Optical theme is active AND `wallpaperEnabled` is true.
 * Auto-pauses video at 0fps when the window is hidden or reduced-motion is requested.
 */
export const PrismWallpaperLayer: React.FC = () => {
  const { wallpaperActive, isDarkMode, prefs } = usePrismSuite();
  const [record, setRecord] = useState<StoredPrismWallpaper | null>(null);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (!wallpaperActive) {
      setRecord(null);
      return undefined;
    }
    let cancelled = false;
    const refresh = () => {
      void loadPrismWallpaper().then(loaded => {
        if (!cancelled) setRecord(loaded);
      });
    };
    refresh();
    const unsubscribe = subscribePrismWallpaper(refresh);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [wallpaperActive]);

  useEffect(() => {
    if (!record?.blob) {
      setObjectUrl(null);
      return undefined;
    }
    const url = URL.createObjectURL(record.blob);
    setObjectUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [record]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !objectUrl || record?.kind !== 'video') return undefined;
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;

    let windowFocused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
    const syncPlayback = () => {
      if (document.hidden || !windowFocused || reducedMotion?.matches) {
        video.pause();
      } else {
        void video.play().catch(() => undefined);
      }
    };
    const onBlur = () => {
      windowFocused = false;
      syncPlayback();
    };
    const onFocus = () => {
      windowFocused = true;
      syncPlayback();
    };
    document.addEventListener('visibilitychange', syncPlayback);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    reducedMotion?.addEventListener?.('change', syncPlayback);
    syncPlayback();
    return () => {
      document.removeEventListener('visibilitychange', syncPlayback);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      reducedMotion?.removeEventListener?.('change', syncPlayback);
      video.pause();
    };
  }, [objectUrl, record?.kind]);

  if (!wallpaperActive || !objectUrl || !record) return null;

  const mediaStyle: React.CSSProperties = {
    opacity: prefs.wallpaperOpacity,
    filter: prefs.wallpaperBlur > 0 ? `blur(${prefs.wallpaperBlur}px)` : undefined,
    transform: prefs.wallpaperBlur > 0 ? 'scale(1.04)' : undefined,
  };

  const scrimColor = isDarkMode
    ? `rgba(9, 9, 13, ${prefs.wallpaperScrim})`
    : `rgba(246, 248, 252, ${prefs.wallpaperScrim})`;

  return (
    <div
      className="prism-wallpaper-layer"
      data-openbitfun-component="prism-suite"
      data-openbitfun-part="wallpaperLayer"
      data-testid="prism-wallpaper-layer"
      data-wallpaper-kind={record.kind}
      aria-hidden="true"
    >
      {record.kind === 'video' ? (
        <video
          ref={videoRef}
          className="prism-wallpaper-layer__media"
          src={objectUrl}
          style={mediaStyle}
          autoPlay
          loop
          muted
          playsInline
        />
      ) : (
        <img
          className="prism-wallpaper-layer__media"
          src={objectUrl}
          alt=""
          style={mediaStyle}
        />
      )}
      <div
        className="prism-wallpaper-layer__scrim"
        data-openbitfun-component="prism-suite"
        data-openbitfun-part="wallpaperScrim"
        style={{ background: scrimColor }}
      />
    </div>
  );
};
