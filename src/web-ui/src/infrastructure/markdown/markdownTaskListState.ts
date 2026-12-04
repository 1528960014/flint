const STORAGE_KEY = 'flint.markdownTaskChecks.v1';
const MAX_STORED_ENTRIES = 600;

type Listener = () => void;

const listeners = new Set<Listener>();
let loaded = false;
let cache = new Map<string, boolean>();
let version = 0;

function ensureLoaded(): void {
  if (loaded) {
    return;
  }
  loaded = true;
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return;
    }
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'boolean') {
          cache.set(key, value);
        }
      }
    }
  } catch {
    // Ignore corrupted storage entries and start clean.
  }
}

function persist(): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    while (cache.size > MAX_STORED_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      cache.delete(oldestKey);
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(cache)));
  } catch {
    // Storage quota or private mode: keep in-memory state working seamlessly.
  }
}

function notify(): void {
  version += 1;
  for (const listener of listeners) {
    listener();
  }
}

/** Fast deterministic FNV-1a 32-bit hash for fallback Markdown scope keys. */
export function hashMarkdownTaskScope(content: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < content.length; i += 1) {
    hash ^= content.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function getMarkdownTaskChecked(key: string | undefined, fallback: boolean): boolean {
  if (!key) {
    return fallback;
  }
  ensureLoaded();
  const stored = cache.get(key);
  return stored === undefined ? fallback : stored;
}

export function setMarkdownTaskChecked(key: string, checked: boolean): void {
  ensureLoaded();
  // Refresh insertion order for bounded LRU eviction.
  cache.delete(key);
  cache.set(key, checked);
  persist();
  notify();
}

export function subscribeMarkdownTaskChecks(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getMarkdownTaskChecksVersion(): number {
  return version;
}

export function resetMarkdownTaskChecksForTest(): void {
  cache = new Map();
  loaded = false;
  version += 1;
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  for (const listener of listeners) {
    listener();
  }
}
