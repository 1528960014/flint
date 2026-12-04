export {
  ALL_CHARACTER_STATES,
  type CharacterManifestEntry,
  type CharacterPackDescriptor,
  type CharacterPackManifest,
  type CharacterPackSource,
  type CharacterSelection,
  type CharacterState,
  type CompiledSceneGraph,
  type SceneGraphAnimation,
  type SceneGraphNode,
  type SceneGraphTrack,
} from './types';

export {
  applySceneFrame,
  buildSceneSvg,
  compileSceneGraph,
  rewriteSvgIdRefs,
  sampleTrack,
  type BuiltSceneItem,
  type BuiltSceneSvg,
  type TextureHrefResolver,
} from './sceneGraphCompiler';

export {
  BUILTIN_CHARACTER_PACK_BASE,
  BUILTIN_CHARACTER_PACKS,
  DEFAULT_ASSISTANT_PACK_ID,
  DEFAULT_CHARACTER_PACK_ID,
  DEFAULT_SUBAGENT_PACK_ID,
  getCachedCharacterAccent,
  getCachedPackManifest,
  getRegisteredPackDescriptor,
  listRegisteredPackDescriptors,
  loadCharacterAnimation,
  loadPackManifest,
  preloadAnimationTextures,
  registerUserCharacterPacks,
  releaseUserPackResources,
} from './characterPackLoader';

export {
  SceneGraphCharacter,
  type SceneGraphCharacterProps,
} from './SceneGraphCharacter';
