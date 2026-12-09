export interface SparkSummary {
  sparkId: string;
  name: string;
  description?: string;
  version?: string;
  origin?: string;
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
  osVersion?: string;
  hostname?: string;
}

export interface DaemonPingResponse {
  pong: boolean;
  pid?: number;
  uptimeMs?: number;
}

export interface MainWindowStateSnapshot {
  isFullscreen: boolean;
  isMaximized: boolean;
  isMinimized?: boolean;
  isFocused?: boolean;
}
