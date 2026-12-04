export type CharacterState =
  | 'idle'
  | 'done'
  | 'think'
  | 'read'
  | 'edit'
  | 'run'
  | 'help'
  | 'dizzy'
  | 'asleep';

export const ALL_CHARACTER_STATES: readonly CharacterState[] = [
  'idle',
  'done',
  'think',
  'read',
  'edit',
  'run',
  'help',
  'dizzy',
  'asleep',
] as const;

export type CharacterPackSource = 'builtin' | 'user';

export interface CharacterManifestEntry {
  index: number;
  accent: string;
  variants: Partial<Record<CharacterState, number[]>>;
}

export interface CharacterPackManifest {
  formatVersion: number;
  id: string;
  displayName: string;
  description?: string;
  encoding: 'deflate-raw' | 'json';
  states: CharacterState[];
  hasTextures: boolean;
  characterCount: number;
  characters: CharacterManifestEntry[];
}

export interface CharacterPackDescriptor {
  id: string;
  displayName: string;
  description?: string | null;
  source: CharacterPackSource;
  packagePath: string;
  characterCount: number;
  states: CharacterState[];
  hasTextures: boolean;
  encoding?: 'deflate-raw' | 'json';
}

export interface CharacterSelection {
  packId: string;
  characterIndex: number;
}

export interface SceneGraphTrack {
  times: number[];
  values: unknown[];
  discrete?: boolean;
}

export interface SceneGraphNode {
  id: string;
  tag: string;
  parent: string | null;
  slot?: number;
  attrs?: Record<string, unknown>;
  props?: Record<string, unknown>;
  tracks?: Record<string, SceneGraphTrack>;
}

export interface SceneGraphAnimation {
  version?: number;
  pack?: string;
  index?: number;
  state?: string;
  variant?: number;
  name?: string;
  duration: number;
  once?: boolean;
  vb: [number, number, number, number];
  nodes: SceneGraphNode[];
}

export interface CompiledSceneGraph {
  roots: SceneGraphNode[];
  byId: Record<string, SceneGraphNode[]>;
  ids: Record<string, string>;
  duration: number;
  once: boolean;
  vb: [number, number, number, number];
}
