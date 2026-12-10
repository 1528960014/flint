import type { ModelPoolBinding, ModelSelection, SessionModelTarget } from '@/infrastructure/api/service-api/ModelPoolAPI';
import type { FlowChatStore } from '../store/FlowChatStore';
import type { Session } from '../types/flow-chat';

/** Compare only selection ownership; streaming a message is not a model switch. */
export function sessionModelTargetKey(s: Session | undefined): string {
  const c = s?.config;
  const b = c?.modelPoolBinding;
  return JSON.stringify([!!s, s?.sessionKind, s?.mode, c?.agentType, s?.draft?.workspaceId,
    s?.workspaceId ?? c?.workspaceId, s?.projectWorkspaceId ?? c?.projectWorkspaceId,
    s?.workspacePath ?? c?.workspacePath, s?.projectWorkspacePath ?? c?.projectWorkspacePath,
    s?.remoteConnectionId ?? c?.remoteConnectionId, s?.remoteSshHost ?? c?.remoteSshHost,
    c?.modelName, c?.reasoningPreset, c?.reasoningModelId, c?.modelPoolId, c?.modelPoolSelectionPending,
    b?.poolId, b?.modelId, b?.configurationFingerprint, b?.generation]);
}

/** A well-formed observation is not an ACK for a different operation. */
export function assertSessionModelTarget(
  target: SessionModelTarget, sessionId: string, expected?: ModelSelection, previous?: ModelPoolBinding,
): void {
  const sel = target?.selection;
  const b = target?.binding;
  const nonempty = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
  if (target?.sessionId !== sessionId || !sel
    || (target.reasoningPreset != null && !nonempty(target.reasoningPreset))
    || (target.reasoningModelId != null && (!target.reasoningPreset || !nonempty(target.reasoningModelId)))
    || (sel.kind === 'model' ? !nonempty(sel.model_ref) || !!b
      : sel.kind !== 'pool' || !nonempty(sel.pool_id) || target.reasoningPreset != null)
    || (expected && (expected.kind === 'pool' ? sel.kind !== 'pool' || sel.pool_id !== expected.pool_id
      : sel.kind !== 'model' || sel.model_ref !== expected.model_ref))
    || (b && (sel.kind !== 'pool' || b.poolId !== sel.pool_id || !nonempty(b.modelId)
      || !nonempty(b.configurationFingerprint) || !Number.isSafeInteger(b.generation) || b.generation < 0))
    || (previous && !b && sel.kind === 'pool' && previous.poolId === sel.pool_id)
    || (previous && b && previous.poolId === b.poolId && (previous.generation > b.generation
      || (previous.generation === b.generation && (previous.modelId !== b.modelId
        || previous.configurationFingerprint !== b.configurationFingerprint))))) {
    throw new Error('The execution host did not confirm the session model target');
  }
}

/** Project a validated, scoped observation; never publish it back as a setter. */
export function applySessionModelTarget(store: Pick<FlowChatStore,
  'updateSessionModelPool' | 'updateSessionModelName' | 'updateSessionReasoningPreset'>,
  session: Session, target: SessionModelTarget,
): void {
  const id = target.sessionId;
  if (target.selection.kind === 'pool') {
    store.updateSessionModelPool(id, target.selection.pool_id, target.binding);
    return;
  }
  const config = session.config;
  const ref = target.selection.model_ref;
  if (config.modelPoolId || config.modelPoolSelectionPending) store.updateSessionModelPool(id, undefined);
  if (config.modelName !== ref) store.updateSessionModelName(id, ref);
  // A legacy concrete selection can identify its own deployment; a slot cannot.
  const owner = target.reasoningModelId ?? (!['primary', 'fast', 'auto', 'default', 'economy'].includes(ref) ? ref : undefined);
  store.updateSessionReasoningPreset(id, owner ? target.reasoningPreset : undefined, owner);
}
