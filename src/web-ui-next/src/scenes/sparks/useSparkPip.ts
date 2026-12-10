import { useCallback, useEffect, useRef, useState } from 'react';
import { daemonSdk, getDesktopHostBridge, type HostWindowCorner } from '@/daemon-sdk';
import { openSparkWindow } from './sparkWindows';

type Confirmed = { id: string; corner: HostWindowCorner };
// Only a confirmed native load may populate this cache. On scene re-entry
// verify the cached window still exists before showing its control bar.
let confirmed: Confirmed | null = null;
let generation = 0;
let snapSequence = 0;
let lastAppliedSnap = 0;
let nativeCloseSequence = 0;
async function isNativePipVisible() {
  const rows = await getDesktopHostBridge()?.window.listOpenWindows();
  return rows?.some(w => w.kind === 'spark-pip' && w.label === 'spark-pip' && w.visible) ?? false;
}

export function useSparkPip() {
  const [pip, setPip] = useState<Confirmed | null>(null);
  const alive = useRef(true);
  const publish = useCallback((next: Confirmed | null) => {
    confirmed = next;
    if (alive.current) setPip(next);
  }, []);
  useEffect(() => {
    alive.current = true;
    const seq = generation;
    const previous = confirmed;
    if (previous) void isNativePipVisible().then(visible => {
      if (seq === generation && alive.current && confirmed === previous) publish(visible ? previous : null);
    }).catch(() => { if (seq === generation && alive.current) publish(null); });
    const off = daemonSdk.events.listen('spark-pip-closed', () => {
      nativeCloseSequence++;
      publish(null);
    });
    return () => { alive.current = false; off(); };
  }, [publish]);
  return {
    pip,
    open: async (id: string, title: string) => {
      const seq = ++generation;
      const corner = pip?.corner ?? 'br';
      publish(null);
      await openSparkWindow(id, title, 'pip', corner);
      if (seq !== generation) return;
      const closeAtLoad = nativeCloseSequence;
      if (!await isNativePipVisible() || closeAtLoad !== nativeCloseSequence) throw new Error('PiP 窗口已关闭或不可见');
      if (seq === generation) publish({ id, corner });
    },
    snap: async (corner: HostWindowCorner) => {
      const before = confirmed;
      const owner = generation;
      const sequence = ++snapSequence;
      if (!before || !await getDesktopHostBridge()?.window.snapWindowToCorner('spark-pip', corner)) {
        if (!await isNativePipVisible() && owner === generation) publish(null);
        throw new Error('未能贴边：PiP 窗口不可用');
      }
      if (owner === generation && confirmed?.id === before.id && sequence > lastAppliedSnap) {
        lastAppliedSnap = sequence;
        publish({ ...before, corner });
      }
    },
    close: async () => {
      const seq = ++generation;
      if (!await getDesktopHostBridge()?.window.closeWindowByLabel('spark-pip')) {
        if (seq === generation) publish(null);
        throw new Error('PiP 窗口不存在');
      }
      if (seq === generation) publish(null);
    },
  };
}
