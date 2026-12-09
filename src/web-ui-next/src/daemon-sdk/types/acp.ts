export interface AcpAccountSummary {
  id: string;
  email?: string;
  displayName?: string;
  active: boolean;
  provider?: string;
  expiresAt?: number;
}

export interface AcpAuthStatus {
  authenticated: boolean;
  activeAccountId?: string | null;
  accounts: AcpAccountSummary[];
}

export interface AcpClientModelInfo {
  id: string;
  name: string;
  clientId: string;
  capabilities?: Record<string, unknown>;
}

export interface AcpSessionOption {
  id: string;
  label: string;
  currentValue: string;
  options: Array<{ value: string; label: string }>;
}

export interface AcpPermissionResponseRequest {
  sessionId: string;
  requestId: string;
  optionId: string;
}
