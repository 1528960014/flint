export interface StoredPrismWallpaper {
  kind: 'image' | 'video';
  mimeType: string;
  name: string;
  blob: Blob;
  updatedAt: number;
}

const DB_NAME = 'flint_prism_wallpaper_v1';
const STORE_NAME = 'wallpapers';
const ACTIVE_KEY = 'active';
const MAX_WALLPAPER_BYTES = 80 * 1024 * 1024; // 80 MB safety cap

const listeners = new Set<() => void>();

function notifyListeners(): void {
  listeners.forEach(listener => listener());
}

export function subscribePrismWallpaper(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open wallpaper DB'));
  });
}

export async function loadPrismWallpaper(): Promise<StoredPrismWallpaper | null> {
  try {
    const db = await openDb();
    return await new Promise<StoredPrismWallpaper | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(ACTIVE_KEY);
      req.onsuccess = () => resolve((req.result as StoredPrismWallpaper | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function savePrismWallpaperFile(file: File): Promise<StoredPrismWallpaper> {
  if (file.size > MAX_WALLPAPER_BYTES) {
    throw new Error('Wallpaper file exceeds 80 MB limit');
  }
  const isVideo = file.type.startsWith('video/') || /\.(mp4|webm|mov)$/i.test(file.name);
  const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|avif)$/i.test(file.name);
  if (!isVideo && !isImage) {
    throw new Error('Unsupported wallpaper format');
  }
  const record: StoredPrismWallpaper = {
    kind: isVideo ? 'video' : 'image',
    mimeType: file.type || (isVideo ? 'video/mp4' : 'image/png'),
    name: file.name,
    blob: file,
    updatedAt: Date.now(),
  };
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record, ACTIVE_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  notifyListeners();
  return record;
}

export async function clearPrismWallpaper(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(ACTIVE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    notifyListeners();
  }
}
