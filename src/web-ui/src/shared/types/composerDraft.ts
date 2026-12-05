import type { ContextItem } from './context';

/**
 * Shared composer draft payload carried by queued messages and mid-turn steering
 * requests. Kept in `shared/types` so `core/orchestration` never depends upward
 * on `flow_chat`.
 */
export interface QueuedComposerDraft {
  /** Original editor value before transport-specific prompt expansion. */
  value: string;
  /** Composer-owned context chips, including the original image attachments. */
  contexts: ContextItem[];
  /** Large-paste substitutions needed to expand placeholders on resubmission. */
  pendingLargePastes: Record<string, string>;
}
