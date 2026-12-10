import { SessionBackfillReconciler } from './backfillReconciler';
import { acpDomain, createAcpDomain } from './domains/acp';
import { chatDomain, createChatDomain } from './domains/chat';
import { configDomain, createConfigDomain } from './domains/config';
import { createExtensionsDomain, extensionsDomain } from './domains/extensions';
import { createMemoryApi, memoryApi } from './domains/memory';
import { createGitDomain, gitDomain } from './domains/git';
import {
  createSessionsDomain,
  normalizeSessionLifecycleState,
  sessionsDomain,
} from './domains/sessions';
import { createSparksDomain, sparksDomain } from './domains/sparks';
import { createSuperAgentDomain, superAgentDomain } from './domains/superAgent';
import { createSystemDomain, systemDomain } from './domains/system';
import { createTerminalDomain, terminalDomain } from './domains/terminal';
import { createWorkspaceDomain, workspaceDomain } from './domains/workspace';
import { daemonEventStream, DaemonEventStream } from './eventStream';
import {
  getDesktopHostBridge,
  hasDesktopHostBridge,
  requireDesktopHostBridge,
} from './hostBridge';
import { daemonRpc, DaemonRpcClient, normalizeDaemonError } from './rpcClient';

export const sessionBackfillReconciler = new SessionBackfillReconciler(sessionsDomain);

export const daemonSdk = {
  rpc: daemonRpc,
  events: daemonEventStream,
  backfill: sessionBackfillReconciler,
  config: configDomain,
  memory: memoryApi,
  workspace: workspaceDomain,
  sessions: sessionsDomain,
  chat: chatDomain,
  acp: acpDomain,
  git: gitDomain,
  terminal: terminalDomain,
  superAgent: superAgentDomain,
  sparks: sparksDomain,
  extensions: extensionsDomain,
  system: systemDomain,
} as const;

export function createDaemonSdk(rpc: DaemonRpcClient, events: DaemonEventStream) {
  const sessions = createSessionsDomain(rpc);
  return {
    rpc,
    events,
    backfill: new SessionBackfillReconciler(sessions),
    config: createConfigDomain(rpc),
    memory: createMemoryApi(rpc, events),
    workspace: createWorkspaceDomain(rpc),
    sessions,
    chat: createChatDomain(rpc),
    acp: createAcpDomain(rpc),
    git: createGitDomain(rpc),
    terminal: createTerminalDomain(rpc, events),
    superAgent: createSuperAgentDomain(rpc),
    sparks: createSparksDomain(rpc),
    extensions: createExtensionsDomain(rpc),
    system: createSystemDomain(rpc),
  };
}

export {
  createMemoryApi, memoryApi,
  DaemonEventStream,
  DaemonRpcClient,
  SessionBackfillReconciler,
  daemonEventStream,
  daemonRpc,
  getDesktopHostBridge,
  hasDesktopHostBridge,
  normalizeDaemonError,
  normalizeSessionLifecycleState,
  requireDesktopHostBridge,
};

export * from './types/common';
export * from './types/config';
export * from './types/workspace';
export * from './types/session';
export * from './types/memory';
export * from './types/chat';
export * from './types/acp';
export * from './types/git';
export * from './types/terminal';
export * from './types/superAgent';
export * from './types/spark';
