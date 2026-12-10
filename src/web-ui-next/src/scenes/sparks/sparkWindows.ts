import { getDesktopHostBridge, type DesktopHostBridge, type HostWindowCorner, type HostWindowSummary } from '@/daemon-sdk';

interface SparkWindowOptions {
  label: string;
  kind: 'spark-pip' | 'auxiliary';
  title: string;
  url: string;
  width: number;
  height: number;
  alwaysOnTop: boolean;
  skipTaskbar: boolean;
  frame: true;
  resizable: true;
  corner?: HostWindowCorner;
}

// openAuxiliaryWindow is an additive preload capability, absent on older hosts.
function windows() {
  return getDesktopHostBridge()?.window as (DesktopHostBridge['window'] & {
    openAuxiliaryWindow?: (options: SparkWindowOptions) => Promise<HostWindowSummary>;
  }) | undefined;
}
export const supportsSparkWindows = () => typeof windows()?.openAuxiliaryWindow === 'function';

export async function openSparkWindow(id: string, title: string, surface: 'pip' | 'window', corner?: HostWindowCorner) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('无效的 Spark ID');
  const host = windows();
  if (!host?.openAuxiliaryWindow) throw new Error('宿主不支持 Spark 独立窗口');
  const pip = surface === 'pip';
  const label = pip ? 'spark-pip' : 'spark-window-' + id;
  // For PiP this IPC awaits the navigation-specific loadURL promise. Do not
  // fall back to flint_spark_pip_open (only a dispatch acknowledgement).
  const result = await host.openAuxiliaryWindow({
    label, kind: pip ? 'spark-pip' : 'auxiliary', title,
    url: 'spark://' + id + '.localhost/?surface=' + (pip ? 'pip' : 'stage'),
    width: pip ? 440 : 920, height: pip ? 270 : 680,
    alwaysOnTop: pip, skipTaskbar: pip, resizable: true, frame: true,
    ...(pip ? { corner } : {}),
  });
  if (result?.label !== label || (pip && (result.kind !== 'spark-pip' || !result.visible))) {
    throw new Error('宿主未确认 Spark 窗口加载');
  }
  // An ordinary auxiliary window is revealed by Electron asynchronously.
  // Its acknowledgement must never drive a "loaded" badge.
}
