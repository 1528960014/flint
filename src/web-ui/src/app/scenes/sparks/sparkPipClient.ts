import { api } from '@/infrastructure/api/service-api/ApiClient';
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

export async function openSparkPipWindow(options: OpenSparkPipOptions): Promise<void> {
  const corner = options.corner ?? useSparkSurfaceStore.getState().pip?.corner ?? 'br';
  const title = options.title?.trim() || options.appId;
  const targetUrl = options.url?.trim() || defaultSparkPipUrl(options.appId);

  useSparkSurfaceStore.getState().setPipState({
    appId: options.appId,
    title,
    url: targetUrl,
    corner,
    visible: true,
  });

  if (!isDesktopRuntime()) return;

  await api.invoke('flint_spark_pip_open', {
    request: {
      appId: options.appId,
      title,
      url: targetUrl,
      corner,
      width: options.width,
      height: options.height,
    },
  });
}

export async function snapSparkPipWindow(corner: SparkPipCorner): Promise<void> {
  const current = useSparkSurfaceStore.getState().pip;
  if (current) {
    useSparkSurfaceStore.getState().setPipState({
      ...current,
      corner,
    });
  }
  if (!isDesktopRuntime()) return;
  await api.invoke('flint_spark_pip_snap', {
    request: { corner },
  });
}

export async function closeSparkPipWindow(): Promise<void> {
  useSparkSurfaceStore.getState().setPipState(null);
  if (!isDesktopRuntime()) return;
  await api.invoke('flint_spark_pip_close');
}
