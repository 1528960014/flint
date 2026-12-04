/** Shared contract for the planned Flint Antigravity auth host commands. */
export type AntigravityAuthStatus =
  | 'signed_in'
  | 'signed_out'
  | 'expired'
  | 'checking'
  | 'cli_missing'
  | 'unavailable';

export type AntigravityAuthKind = 'google_oauth' | 'api_key' | 'vertex';

export type AntigravitySignInIntent = 'sign_in' | 'add_account';

export type AntigravitySignInPhase =
  | 'starting'
  | 'waiting'
  | 'verifying'
  | 'signed_in'
  | 'failed'
  | 'cancelled'
  | 'expired';

export interface AntigravityAccountRecord {
  id: string;
  email: string | null;
  displayName: string | null;
  authKind: AntigravityAuthKind;
  /** Host path of the isolated agy home; null for the native default home. */
  geminiDir: string | null;
  active: boolean;
  /** ISO-8601 timestamp of the last successful host verification. */
  lastVerifiedAt: string | null;
  /** Last passively cached usage snapshot for this account (zero network cost). */
  usage?: AntigravityUsageSnapshot | null;
}

export interface AntigravitySignInFlow {
  flowId: string;
  phase: AntigravitySignInPhase;
  verificationUrl?: string;
  error?: string;
}

export interface AntigravityAuthSnapshot extends AntigravityAccountList {
  agyPath?: string;
  cliVersion?: string;
  defaultGeminiDir?: string;
  flow?: AntigravitySignInFlow | null;
}

export interface AntigravityAccountList {
  accounts: AntigravityAccountRecord[];
  activeAccountId: string | null;
  /** Absent on older hosts; null means the host reports no selected auth method. */
  authKind?: AntigravityAuthKind | null;
  adcAvailable?: boolean;
  status: AntigravityAuthStatus;
  backendAvailable: boolean;
  checkedAt: string;
  error?: string;
}

export type AntigravitySignInRequest =
  | { action: 'start'; intent: AntigravitySignInIntent; geminiDir?: string }
  | { action: 'complete'; flowId: string; code: string }
  | { action: 'cancel'; flowId: string };

export type AntigravitySignInResult = AntigravitySignInFlow;

export interface AntigravityStatusRequest {
  refresh?: boolean;
  geminiDir?: string;
}

export interface AntigravityListAccountsRequest {
  refresh?: boolean;
}

export interface AntigravitySwitchAccountRequest {
  accountId: string;
}

export interface AntigravityRemoveAccountRequest {
  accountId: string;
}

export interface AntigravitySetApiKeyRequest {
  apiKey: string;
  geminiDir?: string;
}

export type AntigravityUsageStatus =
  | 'ok'
  | 'unavailable'
  | 'unsupported'
  | 'update_required'
  | 'signed_out'
  | 'cli_missing';

export interface AntigravityUsageBucket {
  id: string;
  name: string;
  window: '5h' | 'weekly' | string;
  remainingPercent: number;
  usedPercent: number;
  resetsAt?: string;
  windowDurationMins?: number;
}

export interface AntigravityUsageGroup {
  name: string;
  description?: string;
  buckets: AntigravityUsageBucket[];
}

export interface AntigravityUsageSnapshot {
  status: AntigravityUsageStatus;
  accountId?: string;
  accountEmail?: string;
  groups: AntigravityUsageGroup[];
  checkedAt: string;
  cached: boolean;
  message?: string;
}

export interface AntigravityUsageRequest {
  force?: boolean;
  accountId?: string;
}

export const ANTIGRAVITY_CLIENT_ID = 'antigravity';
export const ANTIGRAVITY_AGENT_TYPE = `acp:${ANTIGRAVITY_CLIENT_ID}`;

export function isAntigravityAgentType(agentType: string | null | undefined): boolean {
  return agentType === ANTIGRAVITY_AGENT_TYPE;
}

export function isSettledSignInPhase(phase: AntigravitySignInPhase | null | undefined): boolean {
  return phase !== 'starting' && phase !== 'waiting' && phase !== 'verifying';
}
