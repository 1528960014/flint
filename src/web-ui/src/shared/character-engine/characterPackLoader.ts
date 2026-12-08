import { api } from '@/infrastructure/api/service-api/ApiClient';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { createLogger } from '@/shared/utils/logger';
import type {
  CharacterPackDescriptor,
  CharacterPackManifest,
  CharacterState,
  SceneGraphAnimation,
} from './types';

const log = createLogger('CharacterPackLoader');

export const BUILTIN_CHARACTER_PACK_BASE = '/character-packs';
export const DEFAULT_CHARACTER_PACK_ID = 'tufts';
export const DEFAULT_SUBAGENT_PACK_ID = 'heroes';
export const DEFAULT_ASSISTANT_PACK_ID = 'tufts';

export const BUILTIN_CHARACTER_PACKS: readonly CharacterPackDescriptor[] = [
  {
    id: 'tufts',
    displayName: 'Tufts',
    description: 'Playful tufted vector companions with 25 distinct characters.',
    source: 'builtin',
    packagePath: `${BUILTIN_CHARACTER_PACK_BASE}/tufts`,
    characterCount: 25,
    states: ['asleep', 'dizzy', 'done', 'edit', 'help', 'idle', 'read', 'run', 'think'],
    hasTextures: false,
    encoding: 'deflate-raw',
  },
  {
    id: 'heroes',
    displayName: 'Heroes',
    description: 'Bold ink-outlined hero companions with 25 distinct characters.',
    source: 'builtin',
    packagePath: `${BUILTIN_CHARACTER_PACK_BASE}/heroes`,
    characterCount: 25,
    states: ['asleep', 'dizzy', 'done', 'edit', 'help', 'idle', 'read', 'run', 'think'],
    hasTextures: false,
    encoding: 'deflate-raw',
  },
] as const;

const MAX_ANIM_CACHE_ENTRIES = 128;

const userPacksById = new Map<string, CharacterPackDescriptor>();
const manifestCache = new Map<string, CharacterPackManifest>();
const manifestLoads = new Map<string, Promise<CharacterPackManifest>>();
const animCache = new Map<string, SceneGraphAnimation>();
const animLoads = new Map<string, Promise<SceneGraphAnimation>>();
const textureBlobCache = new Map<string, string>();
const textureBlobLoads = new Map<string, Promise<string>>();

export function registerUserCharacterPacks(packs: CharacterPackDescriptor[]): void {
  userPacksById.clear();
  for (const pack of packs) {
    if (pack.source === 'user') {
      userPacksById.set(pack.id, pack);
    }
  }
}

export function getRegisteredPackDescriptor(packId: string): CharacterPackDescriptor | undefined {
  return BUILTIN_CHARACTER_PACKS.find(p => p.id === packId) ?? userPacksById.get(packId);
}

export function listRegisteredPackDescriptors(): CharacterPackDescriptor[] {
  return [...BUILTIN_CHARACTER_PACKS, ...userPacksById.values()];
}

export function releaseUserPackResources(packId: string): void {
  manifestCache.delete(packId);
  manifestLoads.delete(packId);
  const animPrefix = `${packId}:`;
  for (const key of Array.from(animCache.keys())) {
    if (key.startsWith(animPrefix)) animCache.delete(key);
  }
  const texPrefix = `${packId}/`;
  for (const [key, url] of Array.from(textureBlobCache.entries())) {
    if (key.startsWith(texPrefix)) {
      URL.revokeObjectURL(url);
      textureBlobCache.delete(key);
    }
  }
}

async function readPackAssetBytes(pack: CharacterPackDescriptor, relativePath: string): Promise<Uint8Array> {
  if (pack.source === 'builtin') {
    const res = await fetch(`${pack.packagePath}/${relativePath}`);
    if (!res.ok) {
      throw new Error(`Failed to fetch character pack asset ${pack.id}/${relativePath}: ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }
  if (!isDesktopRuntime()) {
    throw new Error(`User character pack ${pack.id} requires desktop runtime`);
  }
  const response = await api.invoke<ArrayBuffer | Uint8Array | number[]>('load_character_pack_asset', {
    request: {
      packagePath: pack.packagePath,
      relativePath,
    },
  });
  if (response instanceof ArrayBuffer) return new Uint8Array(response);
  if (response instanceof Uint8Array) return response;
  return new Uint8Array(response);
}

async function inflateRawToText(bytes: Uint8Array): Promise<string> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream is unavailable in this runtime');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  void writer.write(copy);
  void writer.close();
  return new Response(ds.readable).text();
}

export async function loadPackManifest(packId: string): Promise<CharacterPackManifest> {
  const cached = manifestCache.get(packId);
  if (cached) return cached;
  const pending = manifestLoads.get(packId);
  if (pending) return pending;

  const pack = getRegisteredPackDescriptor(packId) ?? BUILTIN_CHARACTER_PACKS[0];
  const promise = (async () => {
    const bytes = await readPackAssetBytes(pack, 'manifest.json');
    const text = new TextDecoder('utf-8').decode(bytes);
    const manifest = JSON.parse(text) as CharacterPackManifest;
    manifestCache.set(packId, manifest);
    return manifest;
  })().finally(() => {
    manifestLoads.delete(packId);
  });

  manifestLoads.set(packId, promise);
  return promise;
}

export function getCachedPackManifest(packId: string): CharacterPackManifest | undefined {
  return manifestCache.get(packId);
}

export function getCachedCharacterAccent(packId: string, characterIndex: number): string | null {
  const manifest = manifestCache.get(packId);
  if (!manifest || !manifest.characters.length) return null;
  const normalized = ((characterIndex % manifest.characters.length) + manifest.characters.length) % manifest.characters.length;
  return manifest.characters[normalized]?.accent ?? null;
}

function setLruAnim(key: string, anim: SceneGraphAnimation): void {
  if (animCache.has(key)) {
    animCache.delete(key);
  } else if (animCache.size >= MAX_ANIM_CACHE_ENTRIES) {
    const oldest = animCache.keys().next().value;
    if (oldest !== undefined) animCache.delete(oldest);
  }
  animCache.set(key, anim);
}

export async function loadCharacterAnimation(
  packId: string,
  characterIndex: number,
  state: CharacterState,
  preferredVariant?: number,
): Promise<{ anim: SceneGraphAnimation; pack: CharacterPackDescriptor }> {
  const pack = getRegisteredPackDescriptor(packId) ?? BUILTIN_CHARACTER_PACKS[0];
  const manifest = await loadPackManifest(pack.id);
  const count = Math.max(1, manifest.characters.length);
  const safeIdx = ((Math.trunc(characterIndex) % count) + count) % count;
  const entry = manifest.characters[safeIdx] ?? manifest.characters[0];

  const resolvedState: CharacterState =
    entry.variants[state]?.length ? state
      : entry.variants.idle?.length ? 'idle'
        : (Object.keys(entry.variants)[0] as CharacterState) ?? 'idle';

  const variants = entry.variants[resolvedState] ?? [0];
  const variant = preferredVariant !== undefined && variants.includes(preferredVariant)
    ? preferredVariant
    : variants[0] ?? 0;

  const cacheKey = `${pack.id}:${entry.index}:${resolvedState}:${variant}`;
  const cached = animCache.get(cacheKey);
  if (cached) {
    setLruAnim(cacheKey, cached);
    return { anim: cached, pack };
  }

  let pending = animLoads.get(cacheKey);
  if (!pending) {
    const charFolder = `char${String(entry.index).padStart(2, '0')}`;
    const ext = manifest.encoding === 'json' ? 'json' : 'json.deflate';
    const relativePath = `anims/${charFolder}/${resolvedState}-${variant}.${ext}`;
    pending = (async () => {
      const bytes = await readPackAssetBytes(pack, relativePath);
      const jsonText = manifest.encoding === 'json'
        ? new TextDecoder('utf-8').decode(bytes)
        : await inflateRawToText(bytes);
      const anim = JSON.parse(jsonText) as SceneGraphAnimation;
      setLruAnim(cacheKey, anim);
      return anim;
    })().finally(() => {
      animLoads.delete(cacheKey);
    });
    animLoads.set(cacheKey, pending);
  }

  const anim = await pending;
  return { anim, pack };
}

function guessTextureMime(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}

export async function preloadAnimationTextures(
  pack: CharacterPackDescriptor,
  anim: SceneGraphAnimation,
): Promise<Map<string, string>> {
  const resolvedMap = new Map<string, string>();
  if (!pack.hasTextures) return resolvedMap;

  const rawFiles = new Set<string>();
  for (const node of anim.nodes) {
    const href = node.attrs?.href ?? node.attrs?.['xlink:href'] ?? node.props?.href;
    if (typeof href === 'string' && href && !/^(data:|https?:|#|\/|\.\.?\/)/.test(href)) {
      rawFiles.add(href.replace(/^.*[\\/]/, ''));
    }
  }
  if (!rawFiles.size) return resolvedMap;

  await Promise.all(Array.from(rawFiles).map(async (fileName) => {
    if (pack.source === 'builtin') {
      resolvedMap.set(fileName, `${pack.packagePath}/textures/${fileName}`);
      return;
    }
    const cacheKey = `${pack.id}/${fileName}`;
    const cached = textureBlobCache.get(cacheKey);
    if (cached) {
      resolvedMap.set(fileName, cached);
      return;
    }
    let pending = textureBlobLoads.get(cacheKey);
    if (!pending) {
      pending = readPackAssetBytes(pack, `textures/${fileName}`).then(bytes => {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const url = URL.createObjectURL(new Blob([copy], { type: guessTextureMime(fileName) }));
        textureBlobCache.set(cacheKey, url);
        return url;
      }).catch(err => {
        log.warn(`Failed to load texture ${pack.id}/${fileName}`, err);
        return '';
      }).finally(() => {
        textureBlobLoads.delete(cacheKey);
      });
      textureBlobLoads.set(cacheKey, pending);
    }
    const url = await pending;
    if (url) resolvedMap.set(fileName, url);
  }));

  return resolvedMap;
}
