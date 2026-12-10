/** Owned by the caller; never derive any of these identities from figure HTML. */
export interface VisualScope { ownerId: string; workspaceId: string; sessionId: string; turnId: string }
export interface VisualOrigin extends VisualScope { itemId: string; revision: string; subagentSessionId?: string }
export function scopeKey(o: VisualScope) {
  return JSON.stringify([o.ownerId, o.workspaceId, o.sessionId, o.turnId]);
}
export function originKey(o: VisualOrigin) { return JSON.stringify([scopeKey(o), o.itemId, o.revision, ...(o.subagentSessionId===undefined?[]:[o.subagentSessionId])]); }
export function validScope(o: VisualScope) {
  return !!o && [o.ownerId, o.workspaceId, o.sessionId, o.turnId].every(s => typeof s === 'string' && s.trim().length > 0);
}
export function validOrigin(o: VisualOrigin) {
  return validScope(o) && [o.itemId,o.revision,...(o.subagentSessionId===undefined?[]:[o.subagentSessionId])]
    .every(s=>typeof s==='string' && s.trim().length>0);
}
export const KiB = 1024;
export const withinBytes = (s: string, limit: number) =>
  s.length <= limit && new TextEncoder().encode(s).byteLength <= limit;
export function errorText(e: unknown) { return e instanceof Error ? e.message : String(e); }
