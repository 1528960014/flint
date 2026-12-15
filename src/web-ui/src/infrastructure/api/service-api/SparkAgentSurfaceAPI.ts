/**
 * Transport adapter for the host-driven Spark WebView agent surface.
 */

import { api } from './ApiClient';

export const SPARK_AGENT_SURFACE_REQUEST_EVENT = 'agentic://spark-web-request';

export interface SparkAgentSurfaceRequest {
  requestId: string;
  expiresAt?: number;
  action: 'open' | 'execute' | 'list_agent_tools' | 'invoke_agent_tool';
  appId?: string;
  name?: string;
  strictRuntime?: boolean;
  toolName?: string;
  params?: Record<string, unknown> | null;
  autoWake?: boolean;
  timeoutMs?: number;
  command?: {
    appId: string;
    instanceId?: string;
    method: string;
    params?: Record<string, unknown> | null;
  };
}

export interface SparkAgentSurfaceReport {
  requestId: string;
  success: boolean;
  result?: unknown;
  error?: string;
}

let readinessUpdate: Promise<void> = Promise.resolve();

export const sparkAgentSurfaceAPI = {
  markReady: (ready: boolean): Promise<void> => {
    readinessUpdate = readinessUpdate.catch(() => undefined).then(() =>
      api.invoke<void>('flint_spark_surface_mark_ready', { request: { ready } }));
    return readinessUpdate;
  },

  reportResult: (report: SparkAgentSurfaceReport) =>
    api.invoke<void>('flint_spark_surface_report_result', { request: report }),

  listenRequests: (handler: (request: SparkAgentSurfaceRequest) => void) =>
    api.listen<SparkAgentSurfaceRequest>(SPARK_AGENT_SURFACE_REQUEST_EVENT, handler),
};
