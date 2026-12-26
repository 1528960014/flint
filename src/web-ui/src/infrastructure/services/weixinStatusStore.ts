import { useSyncExternalStore } from 'react';
import {
  remoteConnectAPI,
  type WeixinStatus,
} from '@/infrastructure/api/service-api/RemoteConnectAPI';
import { createLogger } from '@/shared/utils/logger';

const log = createLogger('weixinStatusStore');

type Listener = () => void;

const listeners = new Set<Listener>();
let snapshot: WeixinStatus | null = null;
let initialized = false;
let unlistenStatusChanged: (() => void) | null = null;
let inflightRefresh: Promise<WeixinStatus | null> | null = null;

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function ensureStarted(): void {
  if (initialized) return;
  initialized = true;
  try {
    unlistenStatusChanged = remoteConnectAPI.onWeixinStatusChanged((next) => {
      snapshot = next;
      emit();
    });
  } catch (error) {
    log.debug('Weixin status listener unavailable on current runtime', error);
  }
  void refreshWeixinStatus();
}

export function getWeixinStatusSnapshot(): WeixinStatus | null {
  return snapshot;
}

export function setWeixinStatusSnapshot(next: WeixinStatus | null): void {
  snapshot = next;
  emit();
}

export async function refreshWeixinStatus(): Promise<WeixinStatus | null> {
  if (inflightRefresh) {
    return inflightRefresh;
  }
  inflightRefresh = remoteConnectAPI
    .weixinStatus()
    .then((next) => {
      snapshot = next;
      emit();
      return next;
    })
    .catch((error) => {
      // Quietly degrade on hosts/environments where Weixin bridge is not mounted.
      log.debug('Weixin status probe skipped or unavailable', error);
      return snapshot;
    })
    .finally(() => {
      inflightRefresh = null;
    });
  return inflightRefresh;
}

export function subscribeWeixinStatus(listener: Listener): () => void {
  listeners.add(listener);
  ensureStarted();
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Shared reactive subscription to `weixin://status-changed` + initial `weixinStatus` probe.
 * Returns `null` silently when WeChat is unavailable or before the first probe resolves.
 */
export function useWeixinStatus(): WeixinStatus | null {
  return useSyncExternalStore(
    subscribeWeixinStatus,
    getWeixinStatusSnapshot,
    getWeixinStatusSnapshot,
  );
}

/** @internal Test helper to reset singleton state between Vitest cases. */
export function resetWeixinStatusStoreForTests(): void {
  unlistenStatusChanged?.();
  unlistenStatusChanged = null;
  listeners.clear();
  snapshot = null;
  initialized = false;
  inflightRefresh = null;
}
