/**
 * sparkIdbMigration.ts — one-time cross-shell migration of Spark *browser-local*
 * storage (IndexedDB) from the legacy Tauri/WebView2 shell into the Electron shell.
 *
 * ── Root cause this fixes ─────────────────────────────────────────────────────
 * Spark web surfaces run on isolated origins (`spark://<id>.localhost` in the
 * Electron shell, `http://spark.<id>.localhost` in the Windows WebView2 shell)
 * embedded as cross-origin iframes of the host UI. Chromium partitions every
 * cross-origin frame's browser storage by the *top-level site*, so the physical
 * IndexedDB partition is keyed by the (frame origin, top-level site) pair:
 *
 *   Tauri    : `http://spark.snap-shelf.localhost/^0http://openbitfun-ui.localhost`
 *              stored under `%LOCALAPPDATA%/<product>/EBWebView/Default/WebStorage/<N>`
 *   Electron : `spark://snap-shelf.localhost/^0flint://app`
 *              stored under `%APPDATA%/flint/electron-userdata/WebStorage/<N>`
 *
 * Sparks that persist large payloads directly in IndexedDB (e.g. SnapShelf
 * photos in `SnapShelfSparkDB_v1`) therefore "disappear" after switching
 * shells: the daemon-backed `host.storage` kv (storage.json) migrates
 * automatically because both shells share it, but the raw IndexedDB partition
 * does not.
 *
 * ── Migration strategy (Chromium-only, zero leveldb parsing) ──────────────────
 * READ  — copy the legacy WebView2 `WebStorage` tree (small) plus any legacy
 *         `IndexedDB/*spark*.leveldb` dirs into a throwaway Electron session
 *         profile, then replicate the exact legacy origin pair (top-level site
 *         + spark frame origin) inside that throwaway session via a
 *         session-scoped `http` interception. A real Chromium frame whose
 *         storage key matches the legacy partition can then read IndexedDB
 *         directly (`indexedDB.databases()` + cursors). Encode IDB values in
 *         that frame, before crossing Electron's executeJavaScript boundary.
 * WRITE — open a hidden window on the *default* session at
 *         `flint://app/__flint-migrate-host` containing a
 *         `spark://<id>.localhost/__flint-migrate-frame` iframe. That frame's
 *         storage key matches the live Spark surface partition exactly, so a
 *         script executed inside the frame can write the snapshot back into
 *         IndexedDB where the real Spark UI will find it.
 *
 * A v2 receipt identifies one verified store in one source/target partition.
 * Re-enumeration discovers unfinished stores without re-reading completed rows. Pure
 * helpers are exported for unit tests; Electron specifics are injected as
 * structural interfaces so this module never imports `electron` directly.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ─── Public types ────────────────────────────────────────────────────────────

/** One legacy partitioned storage key discovered in a QuotaManager database. */
export interface SparkStorageKeyHit {
  /** Spark id parsed from the `spark.<id>.localhost` frame origin. */
  sparkId: string;
  /** Full frame origin, e.g. `http://spark.snap-shelf.localhost`. */
  sparkOrigin: string;
  /** Top-level site of the legacy host UI, e.g. `http://openbitfun-ui.localhost`. */
  topLevelOrigin: string;
}

/** A legacy WebView2/Chromium profile that contains at least one spark partition. */
export interface LegacySparkProfile {
  /** Absolute path of the Chromium *profile* directory (…/EBWebView/Default). */
  profileDir: string;
  /** Profile key used in the marker file (relative to %LOCALAPPDATA%). */
  key: string;
  /** Partitioned hits parsed from `WebStorage/QuotaManager`. */
  partitionedHits: SparkStorageKeyHit[];
  /**
   * Legacy (non-partitioned) spark IndexedDB origin directories, e.g.
   * `http_spark.foo.localhost_0.indexeddb.leveldb`. The frame origin is
   * loaded top-level for these.
   */
  legacyOriginDirs: Array<{ sparkId: string; origin: string; dirName: string }>;
}

/** Schema + records of one IndexedDB object store. */
export interface SparkIdbStoreSnapshot {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: Array<{ name: string; keyPath: string | string[]; unique: boolean; multiEntry: boolean }>;
  /** Keys and values are tagged wire graphs produced inside the source frame. */
  records: Array<{ key: unknown; value: unknown }>;
  readError?: string;
}

/** Full snapshot of one IndexedDB database inside a legacy spark partition. */
export interface SparkIdbDatabaseSnapshot {
  name: string;
  version: number;
  stores: SparkIdbStoreSnapshot[];
}

/** Everything read from one legacy profile for one spark id. */
export interface SparkIdbSnapshot {
  sourcePartition: string;
  sparkId: string;
  sparkOrigin: string;
  topLevelOrigin: string;
  partitioned: boolean;
  databases: SparkIdbDatabaseSnapshot[];
}

interface StoreReceipt {
  at: string;
  inserted: number;
  retained: number;
}

// Both levels use JSON tuple keys, not concatenated or user-controlled object property names.
type StoreLedger = Record<string, Record<string, StoreReceipt>>;

export interface SparkIdbMigrationMarker {
  version: 1 | 2;
  completedStores?: StoreLedger;
  // Retained for reading old markers; neither map is proof of a committed store.
  updatedAt: string;
  reads: Record<string, { at: string; sparkIds: string[]; databases: number; records: number }>;
  imports: Record<string, { at: string; databases: number; records: number; skippedMissing?: boolean }>;
}

export interface SparkLocalStorageMigrationDeps {
  /** Creates an Electron session backed by an arbitrary profile directory. */
  sessionFromPath: (dir: string) => unknown;
  /** Creates a hidden BrowserWindow; returns its webContents-compatible shim. */
  createHiddenWindow: (options: {
    webPreferences?: Record<string, unknown>;
  }) => { loadURL: (url: string) => Promise<void>; webContents: WebContentsLike; destroy: () => void };
  /** e.g. `%LOCALAPPDATA%`. */
  localAppData: string;
  /** Destination Chromium profile. A shared data directory may serve several profiles. */
  targetProfile?: string;
  /** Current sparks root (only sparks present here get imported). */
  sparksRoot: string;
  /** Marker file path persisting one-time completion state. */
  markerPath: string;
  /** Logger (console/session log). */
  log?: (...parts: unknown[]) => void;
  /** Filesystem overrides for tests. */
  fsImpl?: Pick<typeof fs, 'existsSync' | 'readFileSync' | 'writeFileSync' | 'mkdirSync' | 'rmSync' | 'readdirSync' | 'statSync' | 'cpSync' | 'mkdtempSync' | 'renameSync'>;
  tmpRoot?: string;
  now?: () => Date;
  timeouts?: Partial<MigrationTimeouts>;
}

export interface MigrationTimeouts {
  windowLoadMs: number;
  findFrameMs: number;
  executeMs: number;
}

export interface SparkLocalStorageMigrationReport {
  skipped?: 'marker' | 'disabled' | 'no-profiles';
  profilesProbed: string[];
  snapshotsRead: number;
  recordsRead: number;
  imports: Array<{ sparkId: string; databases: number; records: number; skippedExisting: boolean }>;
  errors: string[];
}

interface WebContentsLike {
  mainFrame: FrameLike;
  'did-finish-load'?: unknown;
  on(event: string, listener: () => void): unknown;
  once(event: string, listener: () => void): unknown;
  isDestroyed(): boolean;
}

interface FrameLike {
  url: string;
  framesInSubtree: FrameLike[];
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
}

interface ProbeSession {
  protocol: {
    handle?: (scheme: string, handler: (request: Request) => Promise<Response> | Response) => void;
    interceptStreamProtocol?: (
      scheme: string,
      handler: (request: Request, callback: (stream: { data: Buffer; mimeType?: string; charset?: string }) => void) => void,
    ) => void;
  };
  clearStorageData?: () => Promise<void>;
}

const DEFAULT_TIMEOUTS: MigrationTimeouts = {
  windowLoadMs: 20_000,
  findFrameMs: 15_000,
  executeMs: 60_000,
};

export const MIGRATION_FRAME_PATHNAME = '/__flint-migrate-frame';
export const MIGRATION_HOST_PATHNAME = '/__flint-migrate-host';
export const MIGRATION_PROBE_HOST_PATHNAME = '/__flint-probe-host';

// ─── Pure parsing helpers ────────────────────────────────────────────────────

// Tauri/WebView2 legacy partition keys: `<scheme>://spark.<id>.localhost/^0<topLevelOrigin>`
// (Windows WebView2 serves the UI over http and embeds the spark iframe as
// `http://spark.<id>.localhost`).
const STORAGE_KEY_TAURI_PATTERN =
  /([a-zA-Z][a-zA-Z0-9+.-]*):\/\/spark\.([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})\.localhost\/\^0/g;
// Electron legacy partition keys: `spark://<id>.localhost/^0<topLevelOrigin>`
// (an older Electron shell build whose userData lived elsewhere).
const STORAGE_KEY_ELECTRON_PATTERN = /spark:\/\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})\.localhost\/\^0/g;

/**
 * Frame origins are parsed up to the literal `^0` storage-key separator, which
 * is an exact byte boundary. The top-level site that follows is NOT parsed out
 * of the raw bytes: SQLite record headers can place further printable column
 * bytes immediately after the storage_key value, so any host-shaped capture
 * would risk overrunning into the `host`/`name` columns. Instead the top-level
 * origin is enumerated per profile (see `discoverLegacyUiOrigins`) and each
 * (frame origin, top-level origin) candidate is validated by probing the
 * throwaway session — a wrong candidate simply finds an empty IndexedDB.
 */
export function parseSparkStorageKeysFromQuotaManager(bytes: Buffer | Uint8Array): SparkStorageKeyHit[] {
  const text = Buffer.from(bytes).toString('utf8');
  const hits = new Map<string, SparkStorageKeyHit>();
  const pushHit = (sparkId: string, sparkOrigin: string) => {
    if (!hits.has(sparkOrigin)) {
      hits.set(sparkOrigin, { sparkId, sparkOrigin, topLevelOrigin: '' });
    }
  };

  STORAGE_KEY_TAURI_PATTERN.lastIndex = 0;
  for (
    let match = STORAGE_KEY_TAURI_PATTERN.exec(text);
    match !== null;
    match = STORAGE_KEY_TAURI_PATTERN.exec(text)
  ) {
    const [, frameScheme, rawId] = match;
    pushHit(rawId.toLowerCase(), `${frameScheme.toLowerCase()}://spark.${rawId}.localhost`);
  }

  STORAGE_KEY_ELECTRON_PATTERN.lastIndex = 0;
  for (
    let match = STORAGE_KEY_ELECTRON_PATTERN.exec(text);
    match !== null;
    match = STORAGE_KEY_ELECTRON_PATTERN.exec(text)
  ) {
    const [, rawId] = match;
    pushHit(rawId.toLowerCase(), `spark://${rawId}.localhost`);
  }
  return [...hits.values()];
}

/**
 * UI origins observed in the legacy shell. WebView2 served the Tauri UI over
 * `http(s)://openbitfun-ui.localhost` (or `http(s)://tauri.localhost` on old
 * dev builds); these are the only top-level sites a spark partition can hang
 * off. Wrong candidates are harmless: their probe finds no frame data.
 */
const KNOWN_LEGACY_UI_ORIGINS = Object.freeze([
  'http://openbitfun-ui.localhost',
  'https://openbitfun-ui.localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

const UI_ORIGIN_IDB_DIR_PATTERN = /^(https?)_([a-zA-Z0-9.-]+?)(?:_(\d+))?_0\.indexeddb\.leveldb$/;

/**
 * Enumerates candidate top-level origins for a legacy profile: the known UI
 * origins plus every first-party origin recorded in the profile's own
 * `IndexedDB/<scheme>_<host>_0.indexeddb.leveldb` directory names.
 */
export function discoverLegacyUiOrigins(
  profileDir: string,
  fsImpl: Pick<typeof fs, 'existsSync' | 'readdirSync'> = fs,
): string[] {
  const candidates = new Set<string>(KNOWN_LEGACY_UI_ORIGINS);
  const idbDir = path.join(profileDir, 'IndexedDB');
  try {
    if (fsImpl.existsSync(idbDir)) {
      for (const entry of fsImpl.readdirSync(idbDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const match = UI_ORIGIN_IDB_DIR_PATTERN.exec(entry.name);
        if (!match) continue;
        if (/^spark\./i.test(match[2])) continue; // Spark frame origins, not UI origins.
        const port = match[3] ? `:${match[3]}` : '';
        candidates.add(`${match[1].toLowerCase()}://${match[2].toLowerCase()}${port}`);
      }
    }
  } catch {
    // Unreadable profile — fall back to the known origins only.
  }
  return [...candidates].slice(0, 12);
}

const LEGACY_IDB_DIR_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*)_spark\.([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})\.localhost_0\.indexeddb\.leveldb$/;
const LEGACY_IDB_DIR_ELECTRON_PATTERN = /^spark_([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})\.localhost_0\.indexeddb\.leveldb$/;

/** Parses a legacy (non-partitioned) IndexedDB origin directory name. */
export function parseLegacySparkIdbDirName(dirName: string): { sparkId: string; origin: string } | null {
  // The `spark_` prefix is unambiguous Electron-form; try it first so
  // `spark_spark.my-app.localhost_...` is not misread as the Tauri form.
  const electron = LEGACY_IDB_DIR_ELECTRON_PATTERN.exec(dirName);
  if (electron) {
    const rawId = electron[1];
    return { sparkId: rawId.toLowerCase(), origin: `spark://${rawId}.localhost` };
  }
  const tauri = LEGACY_IDB_DIR_PATTERN.exec(dirName);
  if (tauri) {
    const scheme = tauri[1].toLowerCase();
    const rawId = tauri[2];
    return { sparkId: rawId.toLowerCase(), origin: `${scheme}://spark.${rawId}.localhost` };
  }
  return null;
}

/**
 * Extracts the spark id from a spark frame origin. Both shells use distinct
 * host forms: the Tauri shell serves `http://spark.<id>.localhost` while the
 * Electron shell serves `spark://<id>.localhost`.
 */
export function sparkIdFromOrigin(origin: string): string | null {
  const trimmed = origin.trim();
  const tauri = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/spark\.([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})\.localhost\/?$/.exec(trimmed);
  if (tauri) return tauri[1].toLowerCase();
  const electron = /^spark:\/\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})\.localhost\/?$/.exec(trimmed);
  return electron ? electron[1].toLowerCase() : null;
}

/**
 * Scans `%LOCALAPPDATA%/*\/EBWebView/Default` profiles for legacy spark
 * storage partitions. Only profiles with at least one hit are returned.
 */
export function discoverLegacySparkProfiles(
  localAppData: string,
  fsImpl: Pick<typeof fs, 'existsSync' | 'readFileSync' | 'readdirSync' | 'statSync'> = fs,
): LegacySparkProfile[] {
  let roots: string[] = [];
  try {
    roots = fsImpl
      .readdirSync(localAppData, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }

  const profiles: LegacySparkProfile[] = [];
  for (const root of roots) {
    const profileDir = path.join(localAppData, root, 'EBWebView', 'Default');
    const key = path.join(root, 'EBWebView', 'Default');
    const partitionedHits: SparkStorageKeyHit[] = [];
    const legacyOriginDirs: LegacySparkProfile['legacyOriginDirs'] = [];

    // 1. Partitioned buckets (Chromium ≥ 122 layout): WebStorage/QuotaManager.
    const quotaPath = path.join(profileDir, 'WebStorage', 'QuotaManager');
    try {
      if (fsImpl.existsSync(quotaPath) && fsImpl.statSync(quotaPath).isFile()) {
        partitionedHits.push(...parseSparkStorageKeysFromQuotaManager(fsImpl.readFileSync(quotaPath)));
      }
    } catch {
      // Unreadable profile — skip partitioned probing for it.
    }

    // 2. Legacy first-party origin directories: IndexedDB/<scheme>_spark.<id>.localhost_0....
    const idbDir = path.join(profileDir, 'IndexedDB');
    try {
      if (fsImpl.existsSync(idbDir)) {
        for (const entry of fsImpl.readdirSync(idbDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const parsed = parseLegacySparkIdbDirName(entry.name);
          if (parsed) {
            legacyOriginDirs.push({ ...parsed, dirName: entry.name });
          }
        }
      }
    } catch {
      // Unreadable profile — skip legacy probing for it.
    }

    if (partitionedHits.length > 0 || legacyOriginDirs.length > 0) {
      profiles.push({ profileDir, key, partitionedHits, legacyOriginDirs });
    }
  }
  return profiles;
}

// ─── Pure page/script builders ───────────────────────────────────────────────

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Throwaway-session top-level page: its only job is embedding the spark frame. */
export function buildProbeHostPage(sparkOrigin: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Flint Spark Migration Probe</title></head>
<body><iframe id="probe-frame" src="${escapeHtmlAttr(sparkOrigin)}/?__flint_idb_probe=1" style="width:10px;height:10px;border:0"></iframe></body></html>`;
}

/** Blank frame page served for both probe and import spark frames. */
export function buildBlankMigrationFramePage(sparkId: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Flint Spark Migration Frame</title></head>
<body data-flint-migration-frame="${escapeHtmlAttr(sparkId)}"></body></html>`;
}

/** Real-session top-level page carrying the import spark frame. */
export function buildMigrationHostPage(sparkOrigin: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Flint Spark Migration</title></head>
<body><iframe id="migrate-frame" src="${escapeHtmlAttr(sparkOrigin)}${MIGRATION_FRAME_PATHNAME}" style="width:10px;height:10px;border:0"></iframe></body></html>`;
}

const MIGRATION_PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; frame-src 'self' data: blob: http: https: spark:; style-src 'unsafe-inline'";

export function migrationPageResponse(html: string): Response {
  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': MIGRATION_PAGE_CSP,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  });
}

/**
 * Script executed inside the *probe* spark frame (throwaway session) that
 * dumps every IndexedDB database of the frame's storage key. Returns plain
 * objects only (structured-clone safe).
 */
export function buildIdbDumpScript(completedStores: readonly string[] = []): string {
  return `(async () => {
  async function encode(root) {
    const nodes = [];
    const seen = new Map();
    function base64(buffer) {
      const bytes = new Uint8Array(buffer), parts = [];
      // A multiple of three: concatenated chunks contain no interior padding.
      for (let i = 0; i < bytes.length; i += 24576)
        parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))));
      return parts.join('');
    }
    async function visit(value) {
      if (value !== null && typeof value === 'object' && seen.has(value)) return seen.get(value);
      const id = nodes.length;
      nodes.push(null);
      if (value !== null && typeof value === 'object') seen.set(value, id);
      let node;
      if (value === null || typeof value === 'boolean' || typeof value === 'string') node = ['scalar', value];
      else if (typeof value === 'number') node = ['number', Object.is(value, -0) ? '-0' : String(value)];
      else if (typeof value === 'undefined') node = ['undefined'];
      else if (typeof value === 'bigint') node = ['bigint', String(value)];
      else if (value instanceof Date) node = ['date', String(value.getTime())];
      else if (value instanceof RegExp) node = ['regexp', value.source, value.flags];
      else if (value instanceof File) node = ['file', base64(await value.arrayBuffer()), value.type, value.name, value.lastModified];
      else if (value instanceof Blob) node = ['blob', base64(await value.arrayBuffer()), value.type];
      else if (value instanceof ArrayBuffer) node = ['buffer', base64(value)];
      else if (ArrayBuffer.isView(value)) {
        node = ['view', value.constructor.name, await visit(value.buffer), value.byteOffset, value.length ?? value.byteLength];
      } else if (value instanceof Map) {
        node = ['map', []];
        for (const [k, v] of value) node[1].push([await visit(k), await visit(v)]);
      } else if (value instanceof Set) {
        node = ['set', []];
        for (const v of value) node[1].push(await visit(v));
      } else if (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) {
        node = [Array.isArray(value) ? 'array' : 'object', [], Array.isArray(value) ? value.length : 0];
        for (const [k, v] of Object.entries(value)) node[1].push([k, await visit(v)]);
      } else {
        throw new Error('Unsupported IndexedDB value: ' + Object.prototype.toString.call(value));
      }
      nodes[id] = node;
      return id;
    }
    await visit(root);
    return nodes;
  }
  const completed = new Set(${embedJson(completedStores)});
  const dbs = await indexedDB.databases();
  const out = [];
  for (const info of dbs) {
    if (typeof info?.name !== 'string') continue;
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(info.name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const stores = [];
      let pending = false;
      for (const name of db.objectStoreNames) {
        const tx = db.transaction(name, 'readonly');
        const store = tx.objectStore(name);
        const snapshot = {
          name, keyPath: store.keyPath, autoIncrement: store.autoIncrement, records: [],
          indexes: Array.from(store.indexNames, n => {
            const { name, keyPath, unique, multiEntry } = store.index(n);
            return { name, keyPath, unique, multiEntry };
          }),
        };
        stores.push(snapshot);
        // Keep the whole schema available when creating the target DB, but don't read completed stores.
        if (completed.has(JSON.stringify([db.name, name]))) continue;
        pending = true;
        try {
          const raw = [];
          await new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error || new Error('Source transaction aborted'));
            const req = store.openCursor();
            req.onsuccess = () => {
              const cursor = req.result;
              if (!cursor) return;
              raw.push([cursor.primaryKey, cursor.value]);
              cursor.continue();
            };
          });
          // Blob reads are asynchronous: encode after the cursor transaction closes.
          for (const [key, value] of raw) snapshot.records.push({ key: await encode(key), value: await encode(value) });
        } catch (error) {
          snapshot.records = [];
          snapshot.readError = String(error);
        }
      }
      if (pending) out.push({ name: db.name, version: db.version, stores });
    } finally {
      db.close();
    }
  }
  return out;
})()`;
}

export interface SparkIdbImportPayload {
  name: string;
  version: number;
  stores: SparkIdbStoreSnapshot[];
}

/** Builds a JSON object literal for safe embedding into an executed script. */
function embedJson(value: unknown): string {
  const json = JSON.stringify(value);
  // Escape U+2028/U+2029 so the literal stays a valid JS expression.
  const ls = String.fromCharCode(0x2028);
  const ps = String.fromCharCode(0x2029);
  return json.replace(ls, '\\u2028').replace(ps, '\\u2029');
}

/** The outer JSON contains only schema and tagged wire nodes, never raw IDB values. */
export function buildIdbImportScript(payload: SparkIdbImportPayload, onlyStore?: string): string {
  const schema = payload.stores.map(({ name, keyPath, indexes, autoIncrement }) => ({ name, keyPath, indexes, autoIncrement }));
  const stores = payload.stores.filter(s => onlyStore === undefined || onlyStore === s.name);
  if (!stores.length || stores.some(s => s.readError !== undefined)) throw new Error('No complete source store to import');
  const literal = embedJson({ name: payload.name, version: payload.version, schema, stores: stores.map(({ name, records }) => ({ name, records })) });
  return `(async () => {
  const payload = ${literal};
  function decode(nodes) {
    const cache = new Map();
    const bytes = str => Uint8Array.from(atob(str), c => c.charCodeAt(0));
    function read(id) {
      if (cache.has(id)) return cache.get(id);
      const [tag, a, b, c, d] = nodes[id];
      let result;
      switch (tag) {
        case 'scalar': return a;
        case 'number': return Number(a);
        case 'undefined': return undefined;
        case 'bigint': return BigInt(a);
        case 'date': result = new Date(Number(a)); break;
        case 'regexp': result = new RegExp(a, b); break;
        case 'blob': result = new Blob([bytes(a)], { type: b }); break;
        case 'file': result = new File([bytes(a)], c, { type: b, lastModified: d }); break;
        case 'buffer': result = bytes(a).buffer; break;
        case 'view': {
          const types = [DataView, Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
            Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array, globalThis.Float16Array];
          const ctor = types.find(type => type && type.name === a);
          if (!ctor) throw new Error('Unsupported IndexedDB view: ' + a);
          result = new ctor(read(b), c, d); break;
        }
        case 'object': case 'array':
          result = tag === 'object' ? {} : new Array(b);
          cache.set(id, result);
          for (const [key, ref] of a) Object.defineProperty(result, key,
            { value: read(ref), enumerable: true, configurable: true, writable: true });
          return result;
        case 'map':
          result = new Map(); cache.set(id, result);
          for (const [k, v] of a) result.set(read(k), read(v));
          return result;
        case 'set':
          result = new Set(); cache.set(id, result);
          for (const ref of a) result.add(read(ref));
          return result;
        default: throw new Error('Invalid IndexedDB wire tag');
      }
      cache.set(id, result);
      return result;
    }
    return read(0);
  }
  function open(version) {
    return new Promise((resolve, reject) => {
      const req = version === undefined ? indexedDB.open(payload.name) : indexedDB.open(payload.name, version);
      let blocked = false;
      req.onblocked = () => { blocked = true; reject(new Error('Schema upgrade blocked')); };
      req.onupgradeneeded = () => {
        if (blocked) { req.transaction.abort(); return; }
        for (const s of payload.schema) {
          if (req.result.objectStoreNames.contains(s.name)) continue;
          const store = req.result.createObjectStore(s.name, { keyPath: s.keyPath, autoIncrement: s.autoIncrement });
          for (const idx of s.indexes) store.createIndex(idx.name, idx.keyPath, { unique: idx.unique, multiEntry: idx.multiEntry });
        }
      };
      req.onsuccess = () => blocked ? req.result.close() : resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  const existing = (await indexedDB.databases()).find(d => d.name === payload.name);
  let db = await open(existing ? undefined : payload.version);
  try {
    if (payload.stores.some(s => !db.objectStoreNames.contains(s.name))) {
      const version = Math.max(payload.version, db.version + 1);
      db.close();
      db = await open(version);
    }
    const transaction = (name, mode, fn) => new Promise((resolve, reject) => {
      const tx = db.transaction(name, mode, { durability: 'strict' });
      let failure;
      const abort = err => { failure = err; tx.abort(); };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure || tx.error || new Error('Destination transaction aborted'));
      try { fn(tx.objectStore(name), abort); } catch (err) { abort(err); }
    });
    const receipts = [];
    for (const s of payload.stores) {
      const records = s.records.map(r => ({ key: decode(r.key), value: decode(r.value) }));
      let inserted = 0, retained = 0;
      await transaction(s.name, 'readwrite', (store, abort) => {
        // Check and insert in the SAME readwrite transaction. Never put, clear or replace.
        for (const { key, value } of records) {
          const lookup = store.getKey(key);
          lookup.onsuccess = () => {
            if (lookup.result !== undefined) { retained++; return; }
            try {
              const added = store.keyPath === null ? store.add(value, key) : store.add(value);
              added.onsuccess = () => {
                if (indexedDB.cmp(added.result, key) !== 0) abort(new Error('Target key path changed the primary key'));
                else inserted++;
              };
            } catch (err) { abort(err); }
          };
        }
      });
      // Re-open a transaction after commit, not after the last request's onsuccess.
      await transaction(s.name, 'readonly', (store, abort) => {
        for (const { key } of records) {
          const check = store.getKey(key);
          check.onsuccess = () => {
            if (check.result === undefined) abort(new Error('Committed primary key missing'));
          };
        }
      });
      receipts.push({ status: 'verified', store: s.name, inserted, retained });
    }
    return receipts;
  } finally {
    db.close();
  }
})()`;
}

// ─── Marker bookkeeping ──────────────────────────────────────────────────────

export function readMigrationMarker(markerPath: string, fsImpl: Pick<typeof fs, 'existsSync' | 'readFileSync'> = fs): SparkIdbMigrationMarker | null {
  try {
    if (!fsImpl.existsSync(markerPath)) return null;
    const parsed = JSON.parse(fsImpl.readFileSync(markerPath, 'utf8')) as SparkIdbMigrationMarker;
    if (!parsed || (parsed.version !== 1 && parsed.version !== 2)) return null;
    parsed.reads ??= {};
    parsed.imports ??= {};
    if (parsed.version === 2) {
      // A partial/malformed receipt must be retried, never interpreted as success.
      const valid: StoreLedger = Object.create(null);
      for (const [partition, receipts] of Object.entries(parsed.completedStores ?? {})) {
        for (const [store, r] of Object.entries(receipts ?? {})) {
          if (r && typeof r.at === 'string' && Number.isSafeInteger(r.inserted) && r.inserted >= 0 &&
              Number.isSafeInteger(r.retained) && r.retained >= 0) {
            (valid[partition] ??= Object.create(null))[store] = r;
          }
        }
      }
      parsed.completedStores = valid;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writeMigrationMarker(
  markerPath: string,
  marker: SparkIdbMigrationMarker,
  fsImpl: Pick<typeof fs, 'mkdirSync' | 'writeFileSync' | 'renameSync' | 'rmSync'> = fs,
): void {
  fsImpl.mkdirSync(path.dirname(markerPath), { recursive: true });
  const temp = markerPath + '.' + process.pid + '.tmp';
  try {
    const persisted = marker.version === 2
      ? { version: marker.version, updatedAt: marker.updatedAt, completedStores: marker.completedStores }
      : marker;
    fsImpl.writeFileSync(temp, JSON.stringify(persisted, null, 2), 'utf8');
    fsImpl.renameSync(temp, markerPath);
  } finally {
    fsImpl.rmSync(temp, { force: true });
  }
}

// ─── Orchestration ───────────────────────────────────────────────────────────

async function waitForFrame(
  webContents: WebContentsLike,
  expectedUrl: string,
  timeoutMs: number,
): Promise<FrameLike | null> {
  const mainFrame = webContents.mainFrame;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!webContents.isDestroyed()) {
      try {
        const child = mainFrame.framesInSubtree.find(
          (frame) => frame !== mainFrame && frame.url === expectedUrl,
        );
        if (child) return child;
      } catch {
        // Frame tree not ready yet.
      }
    }
    if (Date.now() > deadline) {
      // A missing frame usually means this (frame origin, top-level origin)
      // candidate has no storage partition — an expected outcome, not an error.
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Routes only synthetic probe pages; never contact a legacy host over the network. */
function routeProbeRequest(request: Request, hits: SparkStorageKeyHit[]): Response {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return new Response('Bad Request', { status: 400 });
  }
  if (url.pathname === MIGRATION_PROBE_HOST_PATHNAME) {
    // The probe host URL carries the spark id so the intercepted top-level
    // origin can serve the matching frame origin.
    const sparkId = (url.searchParams.get('spark') ?? '').toLowerCase();
    const origin = url.searchParams.get('origin');
    const hit = hits.find(candidate => candidate.sparkId === sparkId && (!origin || candidate.sparkOrigin === origin));
    if (hit) {
      const sparkOrigin = hit.sparkOrigin;
      return migrationPageResponse(buildProbeHostPage(sparkOrigin));
    }
  }
  for (const hit of hits) {
    if (`${url.protocol}//${url.host}` === hit.sparkOrigin) {
      return migrationPageResponse(buildBlankMigrationFramePage(hit.sparkId));
    }
  }
  return new Response('Not Found', { status: 404 });
}

function installProbeInterception(session: ProbeSession, hits: SparkStorageKeyHit[], scheme: string): void {
  if (!['http', 'https', 'flint', 'spark'].includes(scheme)) throw new Error('Unsupported legacy scheme: ' + scheme);
  const handler = (request: Request) => routeProbeRequest(request, hits);
  let installed = false;
  try {
    if (typeof session.protocol?.handle === 'function') {
      session.protocol.handle(scheme, handler);
      installed = true;
    }
  } catch {
    installed = false;
  }
  if (installed) return;
  const intercept = session.protocol?.interceptStreamProtocol;
  if (typeof intercept !== 'function') {
    throw new Error(`Cannot intercept ${scheme} in probe session`);
  }
  intercept.call(session.protocol, scheme, (request, callback) => {
    Promise.resolve(handler(request))
      .then(async (response) => {
        const bytes = response.status === 200 ? Buffer.from(await response.arrayBuffer()) : Buffer.alloc(0);
        callback({
          data: bytes,
          mimeType: response.headers.get('content-type')?.split(';')[0] || 'text/html',
          charset: 'utf-8',
        });
      })
      .catch(() => {
        callback({ data: Buffer.from('Not Found'), mimeType: 'text/plain', charset: 'utf-8' });
      });
  });
}

interface CopyFs {
  cpSync: typeof fs.cpSync;
}

function copyProfileStorage(
  profile: LegacySparkProfile,
  tmpProfileDir: string,
  fsImpl: CopyFs & Pick<typeof fs, 'existsSync' | 'mkdirSync'>,
): void {
  const webStorageSrc = path.join(profile.profileDir, 'WebStorage');
  if (fsImpl.existsSync(webStorageSrc)) {
    fsImpl.cpSync(webStorageSrc, path.join(tmpProfileDir, 'WebStorage'), { recursive: true, force: true });
  }
  const idbSrc = path.join(profile.profileDir, 'IndexedDB');
  for (const legacy of profile.legacyOriginDirs) {
    // Chromium keeps large Blob bodies in a sibling .indexeddb.blob directory.
    for (const name of [legacy.dirName, legacy.dirName.replace(/\.leveldb$/, '.blob')]) {
      const src = path.join(idbSrc, name);
      if (fsImpl.existsSync(src)) fsImpl.cpSync(src, path.join(tmpProfileDir, 'IndexedDB', name), { recursive: true, force: true });
    }
  }
}

function countSnapshotRecords(snapshot: SparkIdbSnapshot): number {
  return snapshot.databases.reduce(
    (total, db) => total + db.stores.reduce((sum, store) => sum + store.records.length, 0),
    0,
  );
}

/**
 * Full one-time migration: discover legacy profiles → read IndexedDB snapshots
 * via throwaway Chromium sessions → import into the live default-session spark
 * partitions → persist the marker. Never throws: all failures land in
 * `report.errors`.
 */
export async function runSparkLocalStorageMigration(
  deps: SparkLocalStorageMigrationDeps,
): Promise<SparkLocalStorageMigrationReport> {
  const fsImpl = deps.fsImpl ?? fs;
  const log = deps.log ?? (() => {});
  const timeouts = { ...DEFAULT_TIMEOUTS, ...(deps.timeouts ?? {}) };
  const report: SparkLocalStorageMigrationReport = {
    profilesProbed: [],
    snapshotsRead: 0,
    recordsRead: 0,
    imports: [],
    errors: [],
  };

  if (process.env.FLINT_DISABLE_SPARK_IDB_MIGRATION === '1') {
    report.skipped = 'disabled';
    return report;
  }

  const previous = readMigrationMarker(deps.markerPath, fsImpl);
  // v1 reads/imports were written at probe- or spark-level and cannot prove that
  // any particular store committed. Replay them with the non-destructive merge.
  const completedStores: StoreLedger = previous?.version === 2 ? previous.completedStores! : Object.create(null);
  const marker: SparkIdbMigrationMarker = { version: 2, updatedAt: '', reads: {}, imports: {}, completedStores };
  const now = deps.now ?? (() => new Date());
  const stamp = () => now().toISOString();

  const profiles = discoverLegacySparkProfiles(deps.localAppData, fsImpl);
  if (profiles.length === 0) {
    report.skipped = 'no-profiles';
    return report;
  }

  const snapshots: SparkIdbSnapshot[] = [];

  for (const profile of profiles) {
    let tmpProfileDir: string | null = null;
    try {
      tmpProfileDir = fsImpl.mkdtempSync(path.join(deps.tmpRoot ?? os.tmpdir(), 'flint-spark-idb-'));
      copyProfileStorage(profile, tmpProfileDir, fsImpl);
      const session = (await deps.sessionFromPath(tmpProfileDir)) as ProbeSession;
      const readHits: SparkStorageKeyHit[] = [
        ...profile.partitionedHits.map((hit) => ({ ...hit })),
        ...profile.legacyOriginDirs.map((legacy) => ({
          sparkId: legacy.sparkId,
          sparkOrigin: legacy.origin,
          topLevelOrigin: legacy.origin,
        })),
      ];
      const intercepted = new Set<string>();
      // The QuotaManager byte scan yields frame origins only; enumerate the
      // possible top-level UI origins for this profile and let each probe
      // validate itself (wrong candidates simply find no frame/data).
      const topLevelCandidates = discoverLegacyUiOrigins(profile.profileDir, fsImpl);
      const probedKeys = new Set<string>();
      for (const hit of readHits) {
        const candidateTops = hit.topLevelOrigin ? [hit.topLevelOrigin] :
          hit.sparkOrigin.startsWith('spark:') ? ['flint://app', ...topLevelCandidates] : topLevelCandidates;
        for (const topLevelOrigin of candidateTops) {
          const probeKey = `${hit.sparkOrigin}^0${topLevelOrigin}`;
          if (probedKeys.has(probeKey)) continue;
          probedKeys.add(probeKey);
          const sourcePartition = JSON.stringify([deps.targetProfile ?? 'default', profile.key, hit.sparkOrigin, topLevelOrigin]);
          try {
            // Cover both halves of the storage key, including HTTPS top-level sites.
            for (const origin of [hit.sparkOrigin, topLevelOrigin]) {
              const scheme = new URL(origin).protocol.slice(0, -1);
              if (!intercepted.has(scheme)) {
                installProbeInterception(session, readHits, scheme);
                intercepted.add(scheme);
              }
            }
            const win = deps.createHiddenWindow({
              webPreferences: { session, nodeIntegration: false, contextIsolation: true, sandbox: true },
            });
            try {
              const partitioned = topLevelOrigin !== hit.sparkOrigin;
              await withTimeout(
                win.loadURL(
                  partitioned
                    ? `${topLevelOrigin}${MIGRATION_PROBE_HOST_PATHNAME}?spark=${encodeURIComponent(hit.sparkId)}&origin=${encodeURIComponent(hit.sparkOrigin)}`
                    : `${hit.sparkOrigin}/?__flint_idb_probe=1`,
                ),
                timeouts.windowLoadMs,
                `probe window load (${hit.sparkOrigin})`,
              );
              // Partitioned probes dump from the embedded spark frame; legacy
              // first-party origins load the spark origin top-level, so the
              // main frame itself carries the target storage key.
              const frame = partitioned
                ? await waitForFrame(win.webContents, `${hit.sparkOrigin}/?__flint_idb_probe=1`, timeouts.findFrameMs)
                : win.webContents.mainFrame;
              if (!frame || frame.url !== `${hit.sparkOrigin}/?__flint_idb_probe=1`) {
                log(`no matching spark document found for ${hit.sparkOrigin} under top ${topLevelOrigin}; skipping`);
                continue;
              }
              const dumped = (await withTimeout(
                frame.executeJavaScript(buildIdbDumpScript(Object.keys(completedStores[sourcePartition] ?? {})), false),
                timeouts.executeMs,
                `idb dump (${hit.sparkOrigin})`,
              )) as SparkIdbDatabaseSnapshot[] | null;
              if (Array.isArray(dumped) && dumped.length > 0) {
                const snapshot: SparkIdbSnapshot = {
                  sourcePartition,
                  sparkId: hit.sparkId,
                  sparkOrigin: hit.sparkOrigin,
                  topLevelOrigin,
                  partitioned,
                  databases: dumped,
                };
                snapshots.push(snapshot);
                report.snapshotsRead += 1;
                report.recordsRead += countSnapshotRecords(snapshot);
                log(
                  `read ${countSnapshotRecords(snapshot)} records across ${dumped.length} database(s) from ${hit.sparkOrigin} (top: ${topLevelOrigin})`,
                );
              }
            } finally {
              win.destroy();
            }
          } catch (error) {
            report.errors.push(`probe ${hit.sparkOrigin}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      report.profilesProbed.push(profile.key);
    } catch (error) {
      report.errors.push(`profile ${profile.key}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (tmpProfileDir) {
        try {
          fsImpl.rmSync(tmpProfileDir, { recursive: true, force: true });
        } catch {
          // Windows may briefly hold locks; leave the temp dir behind (harmless).
        }
      }
    }
  }

  // Import phase — only sparks that still exist in the current sparks root.
  for (const snapshot of snapshots) {
    if (!fsImpl.existsSync(path.join(deps.sparksRoot, snapshot.sparkId))) {
      log(`skip import for ${snapshot.sparkId}: spark no longer installed`);
      continue;
    }
    try {
      const sparkOrigin = `spark://${snapshot.sparkId}.localhost`;
      const win = deps.createHiddenWindow({
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
      });
      try {
        await withTimeout(
          win.loadURL(`flint://app${MIGRATION_HOST_PATHNAME}?spark=${encodeURIComponent(snapshot.sparkId)}`),
          timeouts.windowLoadMs,
          `import window load (${snapshot.sparkId})`,
        );
        const frame = await waitForFrame(win.webContents, `${sparkOrigin}${MIGRATION_FRAME_PATHNAME}`, timeouts.findFrameMs);
        if (!frame) {
          throw new Error(`import frame not found for ${sparkOrigin}`);
        }
        let importedDatabases = 0;
        let importedRecords = 0;
        let skippedExisting = false;
        for (const database of snapshot.databases) {
          let verifiedDatabase = false;
          for (const store of database.stores) {
            const key = JSON.stringify([database.name, store.name]);
            if (completedStores[snapshot.sourcePartition]?.[key]) continue;
            const label = `${snapshot.sparkId}/${database.name}/${store.name}`;
            try {
              if (store.readError !== undefined) throw new Error(store.readError);
              const results = await withTimeout(
                frame.executeJavaScript(buildIdbImportScript(database, store.name), false),
                timeouts.executeMs,
                `idb import (${label})`,
              );
              const r = Array.isArray(results) && results.length === 1 ? results[0] : null;
              if (r?.status !== 'verified' || r.store !== store.name ||
                  !Number.isSafeInteger(r.inserted) || r.inserted < 0 ||
                  !Number.isSafeInteger(r.retained) || r.retained < 0 ||
                  r.inserted + r.retained !== store.records.length) {
                throw new Error('Missing or inconsistent committed-store receipt');
              }
              const at = stamp();
              (completedStores[snapshot.sourcePartition] ??= Object.create(null))[key] = {
                at, inserted: r.inserted, retained: r.retained,
              };
              marker.updatedAt = at;
              writeMigrationMarker(deps.markerPath, marker, fsImpl);
              verifiedDatabase = true;
              importedRecords += r.inserted;
              skippedExisting ||= r.retained > 0;
            } catch (error) {
              report.errors.push(`store ${label} (source ${snapshot.sourcePartition}): ${String(error)}`);
            }
          }
          if (verifiedDatabase) importedDatabases++;
        }
        report.imports.push({
          sparkId: snapshot.sparkId,
          databases: importedDatabases,
          records: importedRecords,
          skippedExisting,
        });
        log(`imported ${importedRecords} record(s) into live spark partition ${sparkOrigin}`);
      } finally {
        win.destroy();
      }
    } catch (error) {
      report.errors.push(`import ${snapshot.sparkId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return report;
}
