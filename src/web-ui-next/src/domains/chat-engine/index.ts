export {
  NEWLINE_JOIN_OVERLAP_CHARS,
  appendNormalizedNewlineChunk,
  computeBoundaryAppend,
  normalizeStandaloneChunk,
  type BoundaryAppendResult,
} from './newlineNormalizer';

export {
  StreamBufferPool,
  buildToolMergeKey,
  type DrainedStreamBatch,
  type TextBufferEntry,
  type ToolBufferPatch,
} from './streamBufferPool';

export {
  StreamFrameScheduler,
  type FrameSchedulerClock,
  type StreamFrameSchedulerOptions,
} from './streamFrameScheduler';

export {
  createEmptySessionSlice,
  phaseFromTurnStatus,
  purgeSessionTurnIds,
  reduceRestoredSessionView,
  reduceStreamBatch,
  type NormalizedChatEntities,
} from './turnReducer';

export {
  ChatStreamCoordinator,
  chatStreamCoordinator,
  type ChatStreamCoordinatorOptions,
} from './streamCoordinator';

export {
  cancelActiveTurn,
  executeScopedRewind,
  loadAvailableModels,
  loadReadonlyDiffPreview,
  loadReadonlyFilePreview,
  loadSessionHistory,
  loadTurnCheckpoints,
  respondToPermission,
  selectSessionMode,
  selectSessionModel,
  sendChatMessage,
  type ChatSdkLike,
  type PermissionUserDecision,
  type SendChatMessageInput,
} from './chatActions';
