import { pairingApi, type PairingApi, type PairingChange, type PairingMethod, type PairingStatus,
  type StopScope } from '@/daemon-sdk/domains/remote-workspaces/pairing';
import { pairingEvidence, pairingMaterial, pairingStopped, pairingStopScope,
  type PairingEvidence, type PairingMaterial } from './pairingMaterial';

export type { PairingApi, PairingMethod, StopScope, PairingMaterial };
// Cap local display/copy even if the host omits expiry or allows longer.
// Reaching this deadline must not stop a shared route.
export const PAIRING_DISPLAY_MS = 2 * 60_000;
export type PairingNotice = PairingEvidence | 'ready' | 'empty' | 'unavailable' | 'blocked'
  | 'permission-unknown' | 'token-expired' | 'expired' | 'changed' | 'unusable'
  | 'start-unconfirmed' | 'stopped' | 'stop-unconfirmed';
type Busy = 'checking' | 'starting' | 'stopping' | null;
export interface PairingView {
  methods: readonly PairingMethod[] | null;
  method: PairingMethod;
  busy: Busy;
  notice: PairingNotice;
  canIssue: boolean;
  stopScope: StopScope | null;
  material: (PairingMaterial & { displayUntil: number }) | null;
}
const initial = (): PairingView => ({
  methods: null, method: 'openbitfun_server', busy: null, notice: 'ready', canIssue: false, stopScope: null, material: null,
});

function blocked(status: PairingStatus): PairingNotice | null {
  if (status.tokenExpired) return 'token-expired';
  if (status.allowed === null) return 'permission-unknown';
  return status.allowed ? null : 'blocked';
}

/** One ephemeral owner per visible dialog. A closed/hidden dialog, an identity
 * transition and a new method each retire their reads AND the previous secret.
 * No persisted store, retrying writes or timer-based status polling. */
export class PairingSession {
  private view = initial();
  private listeners = new Set<() => void>();
  private active = false;
  private off?: () => void;
  private request?: AbortController;
  private candidate?: NonNullable<PairingView['material']>;
  private timer?: ReturnType<typeof setTimeout>;
  private emptyNotice: PairingNotice = 'ready';
  private requestedStop: StopScope | null = null;

  constructor(private readonly api: PairingApi = pairingApi) {}
  snapshot = (): PairingView => this.view;
  listen = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  private update(patch: Partial<PairingView>) {
    this.view = { ...this.view, ...patch };
    this.listeners.forEach(fn => fn());
  }
  private forget() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.candidate = undefined;
  }
  private reset() {
    this.request?.abort();
    this.forget();
    this.requestedStop = null;
    this.emptyNotice = 'ready';
    this.update(initial());
  }
  activate() {
    if (this.active) return;
    this.active = true;
    this.off = this.api.onChange(this.changed);
    void this.refresh();
  }
  deactivate() {
    this.active = false;
    this.off?.();
    this.off = undefined;
    this.reset();
  }
  private changed = (kind: PairingChange) => {
    if (!this.active) return;
    if (kind !== 'status') {
      this.reset(); // daemon restart, account change or missed identity event
      if (kind === 'offline') { this.update({ notice: 'unavailable' }); return; }
    } else if (this.view.busy === 'starting' || this.view.busy === 'stopping') {
      return; // Rust emits during the mutation. Its receipt is followed by a fresh read.
    }
    void this.refresh();
  };
  private begin(busy: Busy) {
    this.request?.abort();
    this.request = new AbortController();
    this.update({ busy, canIssue: false, material: null });
    return this.request.signal;
  }
  select(method: string) {
    const selected = this.view.methods?.find(id => id === method);
    if (!this.active || !selected || selected === this.view.method || this.view.busy) return;
    this.forget();
    this.requestedStop = null;
    this.emptyNotice = 'ready';
    this.update({ method: selected, stopScope: null, material: null });
    void this.refresh();
  }
  private expire() {
    this.forget();
    this.emptyNotice = 'expired';
    this.update({ material: null, notice: 'expired' });
  }
  copyValue(field: 'code' | 'link'): string | null {
    if (this.candidate && Date.now() >= this.candidate.displayUntil) this.expire();
    const material = this.view.material;
    if (!this.active || !material) return null;
    return field === 'link' ? material.link : material.kind === 'bot' ? material.code : null;
  }

  async refresh() {
    if (!this.active || this.view.busy === 'starting' || this.view.busy === 'stopping') return;
    const signal = this.begin('checking');
    try {
      const [methods, status] = await Promise.all([
        this.view.methods ?? this.api.methods(signal), this.api.status(signal),
      ]);
      if (signal.aborted) return;
      const method = methods.includes(this.view.method) ? this.view.method : methods[0] ?? this.view.method;
      const gate = blocked(status);
      const stopScope = pairingStopScope(method, status);
      let notice = this.emptyNotice;
      let material: PairingView['material'] = null;
      if (this.requestedStop) {
        notice = pairingStopped(this.requestedStop, status) ? 'stopped' : 'stop-unconfirmed';
      } else if (gate || !methods.length) {
        this.forget();
        notice = gate ?? 'empty';
      } else if (this.candidate) {
        if (Date.now() >= this.candidate.displayUntil) {
          this.expire();
          notice = 'expired';
        } else {
          const evidence = pairingEvidence(this.candidate, status);
          if (evidence) {
            material = this.candidate;
            notice = evidence;
          } else {
            this.forget();
            notice = this.emptyNotice = 'changed';
          }
        }
      }
      this.update({ methods, method, busy: null, canIssue: !gate && methods.length > 0,
        stopScope, notice, material });
    } catch {
      if (signal.aborted) return;
      this.forget();
      this.update({ busy: null, stopScope: null, notice: this.requestedStop ? 'stop-unconfirmed' : 'unavailable' });
    }
  }

  async start() {
    const { method, methods, busy, canIssue } = this.view;
    if (!this.active || busy || !canIssue || !methods?.includes(method) || this.view.material) return;
    this.forget();
    this.requestedStop = null;
    this.emptyNotice = 'ready';
    const signal = this.begin('starting');
    try {
      // The standalone offline branches don't enforce the permission flag.
      const gate = blocked(await this.api.status(signal));
      if (signal.aborted) return;
      if (gate) { this.update({ busy: null, notice: gate }); return; }
      const localDeadline = Date.now() + PAIRING_DISPLAY_MS;
      const result = await this.api.start(method, signal);
      if (signal.aborted) return;
      const until = Math.min(localDeadline, result.expiresAtMs ?? localDeadline);
      const material = result.method === method ? pairingMaterial(result) : null;
      if (!material) this.emptyNotice = 'unusable';
      else if (until <= Date.now()) this.expire();
      else {
        this.candidate = { ...material, displayUntil: until };
        this.timer = setTimeout(() => this.expire(), until - Date.now());
      }
    } catch {
      if (signal.aborted) return;
      this.emptyNotice = 'start-unconfirmed'; // possibly lost ACK; never repeat the mutation
    }
    this.update({ busy: null });
    await this.refresh();
  }

  async stop(scope: StopScope): Promise<boolean> {
    if (!this.active || this.view.busy || this.view.stopScope !== scope) return false;
    this.forget(); // redact BEFORE dispatch; a failure must never restore it
    const method = this.view.method;
    const signal = this.begin('stopping');
    this.requestedStop = scope;
    try {
      const before = await this.api.status(signal);
      if (signal.aborted) return false;
      // Scope shown in the confirmation must still match. Never silently broaden it.
      if (pairingStopScope(method, before) === scope) await this.api.stop(scope, signal);
    } catch { /* A dropped ACK isn't proof of failure or success. Read back. */ }
    if (signal.aborted) return false;
    this.update({ busy: null });
    await this.refresh();
    return this.active && this.requestedStop === scope && this.view.notice === 'stopped';
  }
}
