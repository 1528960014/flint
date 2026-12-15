import { api } from '@/infrastructure/api/service-api/ApiClient';
import { openDesktopAuxiliaryWindow } from '@/infrastructure/desktop-host/window';
import { isDesktopRuntime, isElectronRuntime } from '@/infrastructure/runtime';
import { useSparkSurfaceStore, type SparkPipCorner } from './sparkSurfaceStore';

export interface OpenSparkPipOptions {
  appId: string;
  title?: string;
  url?: string;
  corner?: SparkPipCorner;
  width?: number;
  height?: number;
}

function defaultSparkPipUrl(appId: string): string {
  const isWindowsHttpHost =
    !isElectronRuntime() && typeof window !== 'undefined' && window.location?.protocol === 'http:';
  const base = isWindowsHttpHost
    ? `http://spark.${appId}.localhost/`
    : `spark://${appId}.localhost/`;
  return `${base}?surface=pip`;
}

// Opens and closes replace the single native window. An older reply must not
// publish state for its replacement, even when both requests use the same URL.
let pipGeneration = 0;
let snapSequence = 0;
let lastConfirmedSnap: { generation: number; sequence: number; corner: SparkPipCorner } | undefined;

export async function openSparkPipWindow(options: OpenSparkPipOptions): Promise<void> {
  if (!isDesktopRuntime()) throw new Error('Spark PiP requires a desktop window');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(options.appId) && isElectronRuntime()) {
    throw new Error('Invalid Spark PiP app id');
  }
  const corner = options.corner ?? useSparkSurfaceStore.getState().pip?.corner ?? 'br';
  const title = options.title?.trim() || options.appId;
  const targetUrl = options.url?.trim() || defaultSparkPipUrl(options.appId);

  if (isElectronRuntime() && !['spark:', 'http:', 'https:'].includes(new URL(targetUrl).protocol)) {
    throw new Error('Invalid Spark PiP URL');
  }
  const generation = ++pipGeneration;
  const target = { appId: options.appId, title, url: targetUrl, corner };
  useSparkSurfaceStore.getState().setPipState({ ...target, visible: false });

  try {
    if (isElectronRuntime()) {
      // WINDOW_OPEN_AUXILIARY forwards the manager's navigation promise. The
      // legacy command acknowledges dispatch, not Chromium's load result.
      const result = await openDesktopAuxiliaryWindow({
        label: 'spark-pip', kind: 'spark-pip', title, url: targetUrl, corner,
        width: options.width, height: options.height,
        alwaysOnTop: true, skipTaskbar: true, resizable: true, frame: true,
      });
      if (!result?.visible) throw new Error('Spark PiP did not open');
    } else {
      await api.invoke('flint_spark_pip_open', {
        request: { ...target, width: options.width, height: options.height },
      });
    }
  } catch (error) {
    if (generation === pipGeneration) useSparkSurfaceStore.getState().setPipState(null);
    throw error;
  }

  if (generation === pipGeneration) {
    // The previous window's closed event may have cleared the projection while
    // this one was loading. Its own native confirmation is authoritative.
    useSparkSurfaceStore.getState().setPipState({
      ...target,
      corner: lastConfirmedSnap?.generation === generation ? lastConfirmedSnap.corner : corner,
      visible: true,
    });
  }
}

export async function snapSparkPipWindow(corner: SparkPipCorner): Promise<void> {
  if (!isDesktopRuntime()) return;
  const generation = pipGeneration;
  const sequence = ++snapSequence;
  await api.invoke('flint_spark_pip_snap', {
    request: { corner },
  });
  const { pip, setPipState } = useSparkSurfaceStore.getState();
  if (generation === pipGeneration && sequence > (lastConfirmedSnap?.sequence ?? 0)) {
    lastConfirmedSnap = { generation, sequence, corner };
    if (pip) setPipState({ ...pip, corner });
  }
}

export async function closeSparkPipWindow(): Promise<void> {
  const generation = ++pipGeneration;
  const { pip, setPipState } = useSparkSurfaceStore.getState();
  // Invalidate a pending open immediately. For an already-visible window,
  // retain the confirmed state if the native close fails.
  if (pip && !pip.visible) setPipState(null);
  if (isDesktopRuntime()) await api.invoke('flint_spark_pip_close');
  if (generation === pipGeneration) setPipState(null);
}
