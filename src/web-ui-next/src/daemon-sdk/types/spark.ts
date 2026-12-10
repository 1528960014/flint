export interface SparkSummary {
  id: string;
  sparkId: string;
  name: string;
  description?: string;
  icon?: string;
  version?: string;
  origin?: string;
  runtimeProfile?: string;
  pinned?: boolean;
  updatedAt?: number;
}

export interface SparkRecord extends SparkSummary {
  compiledHtml?: string;
  compiled_html?: string;
  manifest?: Record<string, unknown>;
}

export interface SystemInfoSnapshot {
  platform: string;
  arch: string;
  osVersion?: string | null;
  homeDir?: string | null;
}

export interface DaemonPingResponse {
  pong: boolean;
  pid?: number;
  protocolVersion?: number;
}

export interface MainWindowStateSnapshot {
  isFullscreen: boolean;
  isMaximized: boolean;
  isMinimized?: boolean;
  isFocused?: boolean;
  isVisible?: boolean;
}
