import { getActiveSurfaceScope, surfaceScopedKey } from '@/infrastructure/peer-device/deviceSurface';

// This is a presentation guard, not a distributed lock. The kernel admits the
// operation. After a lost acknowledgement/terminal event retry the SAME id so
// reconnecting cannot apply two cuts or permanently disable the composer.
type Admission = { turnId?: string; retryAt: number };
const admissions = new Map<string, Admission>();
const key = (id: string, surface = getActiveSurfaceScope().surfaceId) =>
  surfaceScopedKey(surface, id.trim());

export function markManualCompactionPending(sessionId: string, turnId?: string): void {
  if (!sessionId.trim()) return;
  const k = key(sessionId);
  admissions.set(k, { turnId: turnId ?? admissions.get(k)?.turnId, retryAt: Date.now() + 5 * 60_000 });
}

export function isManualCompactionPending(sessionId: string): boolean {
  const admission = admissions.get(key(sessionId));
  return !!admission && Date.now() < admission.retryAt;
}

export function retryManualCompactionId(sessionId: string): string | undefined {
  const admission = admissions.get(key(sessionId));
  return admission && Date.now() >= admission.retryAt ? admission.turnId : undefined;
}

export function markManualCompactionUncertain(sessionId: string, turnId: string, surface?: string): void {
  const admission = admissions.get(key(sessionId, surface));
  if (admission?.turnId === turnId) admission.retryAt = 0;
}

export function settleManualCompaction(sessionId: string, turnId?: string, surface?: string): void {
  const k = key(sessionId, surface);
  const pending = admissions.get(k);
  if (!pending || (pending.turnId && pending.turnId !== turnId)) return;
  admissions.delete(k);
}

export function clearManualCompaction(sessionId: string): void {
  admissions.delete(key(sessionId));
}

export function resetManualCompactionStateForTest(): void {
  admissions.clear();
}
