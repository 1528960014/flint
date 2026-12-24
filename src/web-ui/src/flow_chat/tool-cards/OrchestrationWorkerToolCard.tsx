/**
 * Dedicated FlowChat deal-strip card for Flint orchestration worker dispatch
 * tools (`super_agent_dispatch`, `super_agent_reinforce`, `worker_start`).
 *
 * Reuses `SubagentElementDealStrip` so L0 thin subagents and Chief->L1
 * delegations render with the same animated character dealing strip as
 * built-in `Task` / `AgentSpawn` subagents, live-synced against
 * `useOrchestrationStore` and `useSuperAgentStore`, with 1-click session jump.
 */

import React, { useCallback, useEffect, useMemo } from 'react';
import { useI18n } from '@/infrastructure/i18n';
import { projectBackgroundWorkers, useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import type { BackgroundWorkerRow, BackgroundWorkerRowStatus } from '@/core/orchestration/types';
import { useSuperAgentStore } from '@/core/super-agent/useSuperAgentStore';
import type {
  AssistantProfileCard,
  DelegationRecord,
  MissionArtifact,
  MissionRecord,
  WorkerRunRecord,
} from '@/core/super-agent/types';
import { openBackgroundWorkerSession } from '@/flow_chat/services/openBackgroundWorkerSession';
import { useOptionalWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { getActiveSurfaceScope, isSurfaceChangedError } from '@/infrastructure/peer-device/deviceSurface';
import { notificationService } from '@/shared/notification-system';
import type { WorkspaceInfo } from '@/shared/types';
import { resolveAssistantName } from '@/shared/utils/assistantName';
import type { FlowToolItem, ToolCardProps } from '../types/flow-chat';
import { DelegationCapsuleCard } from './DelegationCapsuleCard';
import { SubagentElementDealStrip, type SubagentDealStripState } from './SubagentElementDealStrip';
import {
  extractOrchestrationToolErrorText,
  matchOrchestrationWorkerTool,
  unwrapOrchestrationToolPayload,
  type OrchestrationWorkerToolKind,
} from './orchestrationWorkerTool';
import './OrchestrationWorkerToolCard.scss';

const PARAMETER_STREAMING_STATUSES = new Set<FlowToolItem['status']>([
  'preparing',
  'streaming',
  'receiving',
]);

interface WorkerStripEntry {
  kind: 'subagent' | 'delegation';
  identity: string;
  workerId?: string;
  subagentType: string;
  roleLabel: string;
  modelName?: string;
  description?: string;
  state: SubagentDealStripState;
  statusLabel?: string;
  elapsedLabel?: string;
  sessionId?: string;
  workspaceId?: string;
  // Delegation-specific structured fields (Scheme A capsule)
  assistantName?: string;
  avatarPresetId?: string | null;
  avatarEmoji?: string | null;
  avatarStableKey?: string | null;
  taskTitle?: string;
  latestReport?: string;
  goal?: string;
  doneMeans?: string;
  artifacts?: MissionArtifact[];
  startedAt?: string | null;
  endedAt?: string | null;
  isTerminal?: boolean;
}

interface ResolvedAssistantMeta {
  name: string;
  avatarPresetId?: string;
  avatarEmoji?: string;
  stableKey?: string;
  workspaceId?: string;
}

function resolveTargetAssistantMeta(params: {
  targetAssistantId?: string;
  targetWorkspaceId?: string;
  assistantWorkspaces: readonly WorkspaceInfo[];
  profiles: readonly AssistantProfileCard[];
  fallbackLabel: string;
}): ResolvedAssistantMeta {
  const { targetAssistantId, targetWorkspaceId, assistantWorkspaces, profiles, fallbackLabel } = params;
  const rawId = targetAssistantId?.trim() ?? '';
  const rawWsId = targetWorkspaceId?.trim() ?? '';
  const loweredId = rawId.toLowerCase();

  const matchedWorkspace = assistantWorkspaces.find((ws) => {
    if (rawWsId && ws.id === rawWsId) return true;
    if (!rawId) return false;
    if (ws.assistantId?.trim() === rawId || ws.id === rawId) return true;
    return resolveAssistantName(ws).trim().toLowerCase() === loweredId;
  });

  const matchedProfile = profiles.find((profile) => {
    if (!rawId) return false;
    if (profile.assistantId === rawId) return true;
    return profile.displayName?.trim().toLowerCase() === loweredId;
  });

  const resolvedName =
    (matchedWorkspace ? resolveAssistantName(matchedWorkspace).trim() : '')
    || matchedProfile?.displayName?.trim()
    || rawId
    || fallbackLabel;

  return {
    name: resolvedName,
    avatarPresetId: matchedWorkspace?.identity?.avatar,
    avatarEmoji: matchedWorkspace?.identity?.emoji,
    stableKey: matchedWorkspace?.assistantId?.trim() || matchedWorkspace?.id || rawId || undefined,
    workspaceId: matchedWorkspace?.id || rawWsId || undefined,
  };
}

function readString(source: unknown, ...keys: string[]): string {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return '';
  }
  const record = source as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

function readStringArray(source: unknown, ...keys: string[]): string[] {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return [];
  }
  const record = source as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      return value
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim());
    }
  }
  return [];
}

function parseInputObject(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function normalizeEngineBadge(engine?: string | null): string | undefined {
  const trimmed = engine?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'readonly') {
    return undefined;
  }
  return trimmed.startsWith('acp:') ? trimmed.slice(4) : trimmed;
}

function formatDurationMs(durationMs: number | undefined): string | undefined {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return undefined;
  }
  if (durationMs >= 60_000) {
    const minutes = Math.floor(durationMs / 60_000);
    const seconds = Math.round((durationMs % 60_000) / 1000);
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  return `${Math.max(1, Math.round(durationMs / 1000))}s`;
}

function computeElapsedLabel(
  startedAt?: string | null,
  endedAt?: string | null,
  isTerminal?: boolean,
): string | undefined {
  if (!startedAt || !endedAt || !isTerminal) {
    return undefined;
  }
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return undefined;
  }
  return formatDurationMs(endMs - startMs);
}

function mapWorkerStatusToStrip(
  status: string | undefined,
  t: (key: string) => string,
): { state: SubagentDealStripState; statusLabel?: string; isTerminal: boolean } {
  switch ((status ?? '').toLowerCase()) {
    case 'queued':
      return { state: 'waiting', statusLabel: t('turnCheckpoint.dealStrip.stateWaiting'), isTerminal: false };
    case 'waiting':
      return { state: 'waiting', statusLabel: t('turnCheckpoint.dealStrip.stateWaiting'), isTerminal: false };
    case 'ready_for_approval':
      return { state: 'waiting', statusLabel: t('turnCheckpoint.dealStrip.stateReadyForApproval'), isTerminal: false };
    case 'starting':
    case 'working':
    case 'running':
      return { state: 'running', statusLabel: t('turnCheckpoint.dealStrip.stateRunning'), isTerminal: false };
    case 'merged':
      return { state: 'completed', statusLabel: t('turnCheckpoint.dealStrip.stateMerged'), isTerminal: true };
    case 'completed':
      return { state: 'completed', statusLabel: undefined, isTerminal: true };
    case 'interrupted':
      return { state: 'failed', statusLabel: t('turnCheckpoint.dealStrip.stateInterrupted'), isTerminal: true };
    case 'failed':
      return { state: 'failed', statusLabel: t('turnCheckpoint.dealStrip.stateFailed'), isTerminal: true };
    case 'stopped':
      return { state: 'cancelled', statusLabel: t('turnCheckpoint.dealStrip.stateStopped'), isTerminal: true };
    case 'cancelled':
    case 'canceled':
      return { state: 'cancelled', statusLabel: t('turnCheckpoint.dealStrip.stateCancelled'), isTerminal: true };
    default:
      return { state: 'running', statusLabel: t('turnCheckpoint.dealStrip.stateRunning'), isTerminal: false };
  }
}

function localizeTemplateRole(
  templateId: string,
  t: (key: string) => string,
): string {
  switch (templateId.trim().toLowerCase()) {
    case 'coder':
      return t('turnCheckpoint.dealStrip.roleCoder');
    case 'frontend':
    case 'ui-dev':
      return t('turnCheckpoint.dealStrip.roleFrontend');
    case 'verifier':
    case 'qa-verifier':
      return t('turnCheckpoint.dealStrip.roleVerifier');
    case 'researcher':
      return t('turnCheckpoint.dealStrip.roleResearcher');
    case 'delegation':
      return t('turnCheckpoint.dealStrip.roleDelegation');
    case 'worker':
    case '':
      return t('turnCheckpoint.dealStrip.roleWorker');
    default:
      return templateId;
  }
}

function joinDetails(...parts: Array<string | null | undefined>): string | undefined {
  const unique: string[] = [];
  for (const part of parts) {
    const trimmed = part?.trim();
    if (trimmed && !unique.includes(trimmed)) {
      unique.push(trimmed);
    }
  }
  return unique.length > 0 ? unique.join(' · ') : undefined;
}

function isMcpResultError(rawResult: unknown): boolean {
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) {
    return false;
  }
  const record = rawResult as Record<string, unknown>;
  return record.isError === true || record.is_error === true;
}

function findRecoveredMissionAndDelegation(params: {
  input: Record<string, unknown>;
  delegationsById: Map<string, DelegationRecord>;
  missionsById: Map<string, MissionRecord>;
}): { mission?: MissionRecord; delegation?: DelegationRecord } {
  const { input, delegationsById, missionsById } = params;
  const inputWorkflowId = readString(input, 'workflowId', 'workflow_id');
  const inputTargetAssistantId = readString(
    input,
    'leadAssistantId',
    'lead_assistant_id',
    'targetAssistantId',
    'target_assistant_id',
  ).toLowerCase();
  const inputTitle = readString(input, 'title').toLowerCase();

  const sortLatest = <T extends { updatedAt?: string; createdAt?: string }>(items: T[]): T[] =>
    [...items].sort((a, b) => {
      const timeA = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      const timeB = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      return timeB - timeA;
    });

  // 1. Try matching mission by workflowId + title (+ assistant if present)
  let recoveredMission: MissionRecord | undefined;
  const missionCandidates = sortLatest([...missionsById.values()]).filter((mission) => {
    const titleMatches = Boolean(inputTitle) && mission.title.trim().toLowerCase() === inputTitle;
    if (!titleMatches) return false;
    if (inputWorkflowId && mission.workflowId && mission.workflowId.trim() !== inputWorkflowId) {
      return false;
    }
    if (inputTargetAssistantId && mission.leadAssistantId.trim().toLowerCase() !== inputTargetAssistantId) {
      return false;
    }
    return true;
  });

  if (inputWorkflowId) {
    recoveredMission = missionCandidates.find((mission) => mission.workflowId?.trim() === inputWorkflowId)
      ?? missionCandidates[0];
  } else {
    recoveredMission = missionCandidates[0];
  }

  // 2. Try matching delegation by recovered missionId, or by targetAssistantId + title (+ workflowId)
  const delegationCandidates = sortLatest([...delegationsById.values()]);
  let recoveredDelegation: DelegationRecord | undefined;

  if (recoveredMission) {
    const recoveredMissionId = recoveredMission.id;
    recoveredDelegation = delegationCandidates.find((dlg) => {
      if (dlg.missionId !== recoveredMissionId) return false;
      if (inputTargetAssistantId && dlg.targetAssistantId.trim().toLowerCase() !== inputTargetAssistantId) {
        return false;
      }
      return true;
    }) ?? delegationCandidates.find((dlg) => dlg.missionId === recoveredMissionId);
  }

  if (!recoveredDelegation && inputTargetAssistantId && inputTitle) {
    const matchedByTargetAndTitle = delegationCandidates.filter((dlg) => {
      if (dlg.targetAssistantId.trim().toLowerCase() !== inputTargetAssistantId) return false;
      if (dlg.title.trim().toLowerCase() !== inputTitle) return false;
      if (inputWorkflowId) {
        const linkedMission = missionsById.get(dlg.missionId);
        if (linkedMission?.workflowId && linkedMission.workflowId.trim() !== inputWorkflowId) {
          return false;
        }
      }
      return true;
    });
    if (inputWorkflowId) {
      recoveredDelegation = matchedByTargetAndTitle.find(
        (dlg) => missionsById.get(dlg.missionId)?.workflowId?.trim() === inputWorkflowId,
      ) ?? matchedByTargetAndTitle[0];
    } else {
      recoveredDelegation = matchedByTargetAndTitle[0];
    }
    if (recoveredDelegation && !recoveredMission) {
      recoveredMission = missionsById.get(recoveredDelegation.missionId);
    }
  }

  return { mission: recoveredMission, delegation: recoveredDelegation };
}

function mapMissionStatusToFallbackWorkerStatus(status: MissionRecord['status'] | undefined): string | undefined {
  switch ((status ?? '').toLowerCase()) {
    case 'planned':
    case 'needs_approval':
      return 'waiting';
    case 'running':
      return 'running';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'interrupted':
      return 'interrupted';
    case 'cancelled':
      return 'cancelled';
    default:
      return undefined;
  }
}

function buildStripEntries(params: {
  toolKind: OrchestrationWorkerToolKind;
  toolId: string;
  toolStatus: FlowToolItem['status'];
  isParameterStreaming: boolean;
  input: Record<string, unknown>;
  rawResult: unknown;
  toolResultSuccess?: boolean;
  toolResultError?: string;
  projectedById: Map<string, BackgroundWorkerRow>;
  workerRecordsById: Map<string, WorkerRunRecord>;
  delegationsById: Map<string, DelegationRecord>;
  missionsById: Map<string, MissionRecord>;
  assistantWorkspaces: readonly WorkspaceInfo[];
  profiles: readonly AssistantProfileCard[];
  t: (key: string) => string;
}): WorkerStripEntry[] {
  const {
    toolKind,
    toolId,
    toolStatus,
    isParameterStreaming,
    input,
    rawResult,
    toolResultSuccess,
    toolResultError,
    projectedById,
    workerRecordsById,
    delegationsById,
    missionsById,
    assistantWorkspaces,
    profiles,
    t,
  } = params;

  const isFailed = toolStatus === 'error'
    || toolResultSuccess === false
    || isMcpResultError(rawResult);
  const isCancelled = toolStatus === 'cancelled' || toolStatus === 'rejected';
  const errorText = isFailed ? extractOrchestrationToolErrorText(rawResult, toolResultError) : '';
  const payload = !isFailed ? unwrapOrchestrationToolPayload(rawResult) : null;

  const inputTitle = readString(input, 'title');
  const inputGoal = readString(input, 'summary', 'prompt');
  const inputDoneMeans = readString(input, 'doneMeans', 'done_means');
  const inputSummary = inputGoal || inputDoneMeans;
  const inputModel = readString(input, 'modelId', 'model_id', 'model')
    || normalizeEngineBadge(readString(input, 'engine'));

  const buildFallbackStrip = (
    identity: string,
    subagentType: string,
    roleLabel: string,
    modelName?: string,
    description?: string,
  ): WorkerStripEntry => {
    if (isParameterStreaming) {
      return {
        kind: 'subagent',
        identity,
        subagentType,
        roleLabel,
        modelName,
        description,
        state: 'running',
        statusLabel: t('toolCards.default.preparing'),
      };
    }
    if (isFailed) {
      return {
        kind: 'subagent',
        identity,
        subagentType,
        roleLabel,
        modelName,
        description: joinDetails(description, errorText),
        state: 'failed',
        statusLabel: t('turnCheckpoint.dealStrip.stateFailed'),
      };
    }
    if (isCancelled) {
      return {
        kind: 'subagent',
        identity,
        subagentType,
        roleLabel,
        modelName,
        description,
        state: 'cancelled',
        statusLabel: t('turnCheckpoint.dealStrip.stateCancelled'),
      };
    }
    return {
      kind: 'subagent',
      identity,
      subagentType,
      roleLabel,
      modelName,
      description,
      state: 'running',
      statusLabel: t('turnCheckpoint.dealStrip.stateRunning'),
    };
  };

  // 1. `super_agent_dispatch`
  if (toolKind === 'super_agent_dispatch') {
    const delegationPayload = payload?.delegation && typeof payload.delegation === 'object'
      ? (payload.delegation as Record<string, unknown>)
      : null;

    if (delegationPayload || readString(input, 'callerTier', 'caller_tier').toLowerCase() === 'chief') {
      const recovered = !delegationPayload && !isFailed && !isCancelled && !isParameterStreaming
        ? findRecoveredMissionAndDelegation({ input, delegationsById, missionsById })
        : {};
      const delegationId = readString(delegationPayload, 'delegationId', 'delegation_id')
        || recovered.delegation?.delegationId
        || '';
      const missionId = readString(delegationPayload, 'missionId', 'mission_id')
        || (payload?.mission && typeof payload.mission === 'object'
          ? readString(payload.mission, 'id')
          : '')
        || recovered.delegation?.missionId
        || recovered.mission?.id
        || '';
      const liveRow = delegationId ? projectedById.get(delegationId) : undefined;
      const liveDelegation = (delegationId ? delegationsById.get(delegationId) : undefined)
        ?? recovered.delegation;
      const liveMission = (liveDelegation?.missionId ? missionsById.get(liveDelegation.missionId) : undefined)
        ?? (missionId ? missionsById.get(missionId) : undefined)
        ?? recovered.mission;

      const rawTargetAssistantId = liveDelegation?.targetAssistantId
        || readString(delegationPayload, 'targetAssistantId', 'target_assistant_id')
        || readString(input, 'leadAssistantId', 'lead_assistant_id')
        || liveMission?.leadAssistantId
        || '';
      const rawTargetWorkspaceId = liveRow?.workspaceId
        ?? liveDelegation?.targetWorkspaceId
        ?? readString(delegationPayload, 'targetWorkspaceId', 'target_workspace_id');

      const assistantMeta = resolveTargetAssistantMeta({
        targetAssistantId: rawTargetAssistantId,
        targetWorkspaceId: rawTargetWorkspaceId,
        assistantWorkspaces,
        profiles,
        fallbackLabel: t('turnCheckpoint.dealStrip.roleDelegation'),
      });

      const title = liveRow?.title
        || liveDelegation?.title
        || liveMission?.title
        || readString(delegationPayload, 'title')
        || inputTitle;
      const goal = liveDelegation?.summary
        || liveMission?.summary
        || readString(delegationPayload, 'summary')
        || inputGoal;
      const latestReport = liveRow?.lastReport
        || liveDelegation?.lastReport
        || readString(delegationPayload, 'lastReport', 'last_report')
        || undefined;
      const modelName = normalizeEngineBadge(
        liveRow?.engine
        ?? liveDelegation?.engine
        ?? readString(delegationPayload, 'engine'),
      ) || inputModel;
      const sessionId = liveRow?.sessionId
        ?? liveDelegation?.sessionId
        ?? (readString(delegationPayload, 'sessionId', 'session_id') || undefined);
      const workspaceId = assistantMeta.workspaceId
        ?? (rawTargetWorkspaceId || undefined);

      const hasLiveLink = Boolean(liveRow || liveDelegation || liveMission);
      const inputDependsOnMissionIds = readStringArray(
        input,
        'dependsOnMissionIds',
        'depends_on_mission_ids',
      );
      const hasDependencies = inputDependsOnMissionIds.length > 0
        || (liveMission?.dependsOnMissionIds?.length ?? 0) > 0;

      if ((!delegationPayload && !hasLiveLink) || isFailed || isCancelled || isParameterStreaming) {
        const fallbackState: SubagentDealStripState = isParameterStreaming
          ? 'running'
          : isFailed
            ? 'failed'
            : isCancelled
              ? 'cancelled'
              : hasDependencies
                ? 'waiting'
                : 'running';
        const fallbackStatus = isParameterStreaming
          ? t('toolCards.default.preparing')
          : isFailed
            ? t('turnCheckpoint.dealStrip.stateFailed')
            : isCancelled
              ? t('turnCheckpoint.dealStrip.stateCancelled')
              : hasDependencies
                ? t('turnCheckpoint.dealStrip.stateWaiting')
                : t('turnCheckpoint.dealStrip.stateRunning');
        return [{
          kind: 'delegation',
          identity: delegationId || toolId,
          workerId: delegationId || undefined,
          subagentType: 'delegation',
          roleLabel: assistantMeta.name,
          modelName,
          description: joinDetails(title, errorText || latestReport || goal),
          state: fallbackState,
          statusLabel: fallbackStatus,
          sessionId,
          workspaceId,
          assistantName: assistantMeta.name,
          avatarPresetId: assistantMeta.avatarPresetId,
          avatarEmoji: assistantMeta.avatarEmoji,
          avatarStableKey: assistantMeta.stableKey,
          taskTitle: title || undefined,
          latestReport: isFailed ? (errorText || latestReport) : latestReport,
          goal: goal || undefined,
          doneMeans: inputDoneMeans || undefined,
          artifacts: liveMission?.artifacts,
          startedAt: liveRow?.startedAt ?? liveDelegation?.createdAt ?? liveMission?.createdAt ?? null,
          endedAt: liveRow?.updatedAt ?? liveDelegation?.updatedAt ?? liveMission?.updatedAt ?? null,
          isTerminal: isFailed || isCancelled,
        }];
      }

      const effectiveStatus: BackgroundWorkerRowStatus | string =
        liveRow?.status
        ?? liveDelegation?.status
        ?? readString(delegationPayload, 'status')
        ?? mapMissionStatusToFallbackWorkerStatus(liveMission?.status)
        ?? (hasDependencies ? 'waiting' : 'starting');
      const mapped = mapWorkerStatusToStrip(effectiveStatus, t);
      const startedAt = liveRow?.startedAt
        ?? liveDelegation?.createdAt
        ?? (readString(delegationPayload, 'createdAt', 'created_at') || undefined)
        ?? liveMission?.createdAt;
      const endedAt = liveRow?.updatedAt
        ?? liveDelegation?.updatedAt
        ?? (readString(delegationPayload, 'updatedAt', 'updated_at') || undefined)
        ?? liveMission?.updatedAt;

      return [{
        kind: 'delegation',
        identity: delegationId || toolId,
        workerId: delegationId || undefined,
        subagentType: 'delegation',
        roleLabel: assistantMeta.name,
        modelName,
        description: joinDetails(title, latestReport || goal),
        state: mapped.state,
        statusLabel: mapped.statusLabel,
        elapsedLabel: computeElapsedLabel(startedAt, endedAt, mapped.isTerminal),
        sessionId,
        workspaceId,
        assistantName: assistantMeta.name,
        avatarPresetId: assistantMeta.avatarPresetId,
        avatarEmoji: assistantMeta.avatarEmoji,
        avatarStableKey: assistantMeta.stableKey,
        taskTitle: title || undefined,
        latestReport,
        goal: goal || undefined,
        doneMeans: inputDoneMeans || undefined,
        artifacts: liveMission?.artifacts,
        startedAt: startedAt ?? null,
        endedAt: endedAt ?? null,
        isTerminal: mapped.isTerminal,
      }];
    }

    const payloadWorkers = Array.isArray(payload?.workers)
      ? payload.workers.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      : [];

    if (payloadWorkers.length > 0 && !isFailed && !isCancelled && !isParameterStreaming) {
      return payloadWorkers.map((workerPayload, index) => {
        const workerId = readString(workerPayload, 'id', 'workerId', 'worker_id');
        const liveRow = workerId ? projectedById.get(workerId) : undefined;
        const liveRecord = workerId ? workerRecordsById.get(workerId) : undefined;
        const templateId = liveRecord?.templateId
          || readString(workerPayload, 'templateId', 'template_id')
          || 'worker';
        const roleLabel = localizeTemplateRole(templateId, t);
        const title = liveRow?.title
          || liveRecord?.title
          || readString(workerPayload, 'title')
          || inputTitle;
        const branch = liveRow?.branch ?? liveRecord?.branch ?? readString(workerPayload, 'branch');
        const report = liveRow?.lastReport
          ?? liveRecord?.handoff?.summary
          ?? readString(workerPayload, 'summary')
          ?? inputSummary;
        const engine = normalizeEngineBadge(
          liveRow?.engine
          ?? liveRecord?.engine
          ?? readString(workerPayload, 'engine'),
        ) || inputModel;
        const effectiveStatus = liveRow?.status
          ?? liveRecord?.status
          ?? readString(workerPayload, 'status')
          ?? 'queued';
        const mapped = mapWorkerStatusToStrip(effectiveStatus, t);
        const startedAt = liveRow?.startedAt ?? liveRecord?.startedAt ?? readString(workerPayload, 'startedAt');
        const endedAt = liveRecord?.finishedAt ?? liveRow?.updatedAt ?? liveRecord?.updatedAt ?? readString(workerPayload, 'updatedAt');

        return {
          kind: 'subagent',
          identity: workerId || `${toolId}:${index}:${templateId}`,
          workerId: workerId || undefined,
          subagentType: templateId,
          roleLabel,
          modelName: engine,
          description: joinDetails(title, branch ? `branch: ${branch}` : undefined, report),
          state: mapped.state,
          statusLabel: mapped.statusLabel,
          elapsedLabel: computeElapsedLabel(startedAt, endedAt, mapped.isTerminal),
          sessionId: liveRow?.sessionId ?? undefined,
          workspaceId: liveRow?.workspaceId ?? undefined,
        };
      });
    }

    const plannedTemplates = readStringArray(input, 'templateIds', 'template_ids');
    const templates = plannedTemplates.length > 0 ? plannedTemplates : ['worker'];
    return templates.map((templateId, index) =>
      buildFallbackStrip(
        `${toolId}:${index}:${templateId}`,
        templateId,
        localizeTemplateRole(templateId, t),
        inputModel,
        joinDetails(inputTitle, inputSummary),
      ),
    );
  }

  // 2. `super_agent_reinforce`
  if (toolKind === 'super_agent_reinforce') {
    const workerId = readString(payload, 'id', 'workerId', 'worker_id');
    const liveRow = workerId ? projectedById.get(workerId) : undefined;
    const liveRecord = workerId ? workerRecordsById.get(workerId) : undefined;
    const templateId = liveRecord?.templateId
      || readString(payload, 'templateId', 'template_id')
      || readString(input, 'templateId', 'template_id')
      || 'worker';
    const roleLabel = localizeTemplateRole(templateId, t);
    const title = liveRow?.title || liveRecord?.title || readString(payload, 'title') || inputTitle;
    const report = liveRow?.lastReport ?? liveRecord?.handoff?.summary ?? inputSummary;
    const modelName = normalizeEngineBadge(liveRow?.engine ?? liveRecord?.engine ?? readString(payload, 'engine'))
      || inputModel;

    if (!payload || !workerId || isFailed || isCancelled || isParameterStreaming) {
      return [
        buildFallbackStrip(
          workerId || toolId,
          templateId,
          roleLabel,
          modelName,
          joinDetails(title, report),
        ),
      ];
    }

    const effectiveStatus = liveRow?.status ?? liveRecord?.status ?? readString(payload, 'status') ?? 'queued';
    const mapped = mapWorkerStatusToStrip(effectiveStatus, t);
    const startedAt = liveRow?.startedAt ?? liveRecord?.startedAt ?? readString(payload, 'startedAt');
    const endedAt = liveRecord?.finishedAt ?? liveRow?.updatedAt ?? liveRecord?.updatedAt ?? readString(payload, 'updatedAt');

    return [{
      kind: 'subagent',
      identity: workerId,
      workerId,
      subagentType: templateId,
      roleLabel,
      modelName,
      description: joinDetails(title, liveRow?.branch ? `branch: ${liveRow.branch}` : undefined, report),
      state: mapped.state,
      statusLabel: mapped.statusLabel,
      elapsedLabel: computeElapsedLabel(startedAt, endedAt, mapped.isTerminal),
      sessionId: liveRow?.sessionId ?? undefined,
      workspaceId: liveRow?.workspaceId ?? undefined,
    }];
  }

  // 3. `worker_start`
  const workerId = readString(payload, 'id', 'workerId', 'worker_id');
  const liveRow = workerId ? projectedById.get(workerId) : undefined;
  const title = liveRow?.title || readString(payload, 'title') || inputTitle;
  const roleLabel = title || t('turnCheckpoint.dealStrip.roleWorker');
  const branch = liveRow?.branch ?? readString(payload, 'branch') ?? readString(input, 'branch', 'baseRef');
  const report = liveRow?.lastReport ?? readString(payload, 'lastReport', 'last_report') ?? inputSummary;
  const modelName = normalizeEngineBadge(liveRow?.engine ?? readString(payload, 'engine')) || inputModel;

  if (!payload || !workerId || isFailed || isCancelled || isParameterStreaming) {
    return [
      buildFallbackStrip(
        workerId || toolId,
        'worker',
        roleLabel,
        modelName,
        joinDetails(branch ? `branch: ${branch}` : undefined, report),
      ),
    ];
  }

  const effectiveStatus = liveRow?.status ?? readString(payload, 'status') ?? 'starting';
  const mapped = mapWorkerStatusToStrip(effectiveStatus, t);
  const startedAt = liveRow?.startedAt ?? readString(payload, 'startedAt', 'started_at');
  const endedAt = liveRow?.updatedAt ?? readString(payload, 'updatedAt', 'updated_at');

  return [{
    kind: 'subagent',
    identity: workerId,
    workerId,
    subagentType: 'worker',
    roleLabel,
    modelName,
    description: joinDetails(branch ? `branch: ${branch}` : undefined, report),
    state: mapped.state,
    statusLabel: mapped.statusLabel,
    elapsedLabel: computeElapsedLabel(startedAt, endedAt, mapped.isTerminal),
    sessionId: liveRow?.sessionId ?? readString(payload, 'sessionId', 'session_id') ?? undefined,
    workspaceId: liveRow?.workspaceId ?? readString(payload, 'workspaceId', 'workspace_id') ?? undefined,
  }];
}

export const OrchestrationWorkerToolCard: React.FC<ToolCardProps> = ({ toolItem }) => {
  const { t, currentLanguage } = useI18n('flow-chat');
  const { t: tComponents } = useI18n('components');
  const workspaceContext = useOptionalWorkspaceContext();
  const assistantWorkspaces = workspaceContext?.allAssistantWorkspacesList;
  const liveWorkers = useOrchestrationStore((state) => state.workers);
  const loadWorkers = useOrchestrationStore((state) => state.loadWorkers);
  const overview = useSuperAgentStore((state) => state.overview);
  const ensureSubscribed = useSuperAgentStore((state) => state.ensureSubscribed);

  useEffect(() => {
    void loadWorkers();
  }, [loadWorkers]);

  useEffect(() => ensureSubscribed(), [ensureSubscribed]);

  const projectedWorkers = useMemo(
    () => projectBackgroundWorkers(liveWorkers, overview?.workers, overview?.delegations),
    [liveWorkers, overview?.workers, overview?.delegations],
  );

  const projectedById = useMemo(() => {
    const map = new Map<string, BackgroundWorkerRow>();
    for (const row of projectedWorkers) {
      map.set(row.id, row);
    }
    return map;
  }, [projectedWorkers]);

  const workerRecordsById = useMemo(() => {
    const map = new Map<string, WorkerRunRecord>();
    for (const worker of overview?.workers ?? []) {
      map.set(worker.id, worker);
    }
    return map;
  }, [overview?.workers]);

  const delegationsById = useMemo(() => {
    const map = new Map<string, DelegationRecord>();
    for (const delegation of overview?.delegations ?? []) {
      map.set(delegation.delegationId, delegation);
    }
    return map;
  }, [overview?.delegations]);

  const missionsById = useMemo(() => {
    const map = new Map<string, MissionRecord>();
    for (const mission of overview?.missions ?? []) {
      map.set(mission.id, mission);
    }
    return map;
  }, [overview?.missions]);

  const profiles = useMemo(() => overview?.profiles ?? [], [overview?.profiles]);

  const toolId = toolItem.id ?? toolItem.toolCall?.id ?? 'orchestration-worker';
  const toolKind = matchOrchestrationWorkerTool(toolItem.toolName) ?? 'super_agent_dispatch';
  const isParameterStreaming = Boolean(toolItem.isParamsStreaming)
    || PARAMETER_STREAMING_STATUSES.has(toolItem.status);
  const input = useMemo(
    () => parseInputObject(toolItem.partialParams ?? toolItem.toolCall?.input),
    [toolItem.partialParams, toolItem.toolCall?.input],
  );

  const entries = useMemo(
    () =>
      buildStripEntries({
        toolKind,
        toolId,
        toolStatus: toolItem.status,
        isParameterStreaming,
        input,
        rawResult: toolItem.toolResult?.result,
        toolResultSuccess: toolItem.toolResult?.success,
        toolResultError: toolItem.toolResult?.error,
        projectedById,
        workerRecordsById,
        delegationsById,
        missionsById,
        assistantWorkspaces: assistantWorkspaces ?? [],
        profiles,
        t,
      }),
    [
      assistantWorkspaces,
      delegationsById,
      input,
      isParameterStreaming,
      missionsById,
      profiles,
      projectedById,
      t,
      toolId,
      toolItem.status,
      toolItem.toolResult?.error,
      toolItem.toolResult?.result,
      toolItem.toolResult?.success,
      toolKind,
      workerRecordsById,
    ],
  );

  const handleOpenWorkerSession = useCallback(
    (sessionId: string, workspaceId?: string) => (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      const scope = getActiveSurfaceScope();
      void openBackgroundWorkerSession(sessionId, workspaceId).catch((error) => {
        if (scope.isCurrent() && !isSurfaceChangedError(error)) {
          notificationService.error(tComponents('workerBar.openSessionFailed'));
        }
      });
    },
    [tComponents],
  );

  const openLabel = t('turnCheckpoint.dealStrip.openWorkerSession');

  return (
    <div
      lang={currentLanguage}
      className="flint-orchestration-deal-group"
      data-openbitfun-component="subagent-element-deal-strip"
      data-openbitfun-part="group"
      data-openbitfun-adapter="orchestration-worker-tool-card"
      data-orchestration-tool={toolKind}
      data-tool-card-id={toolId}
    >
      {entries.map((entry) =>
        entry.kind === 'delegation' ? (
          <DelegationCapsuleCard
            key={entry.identity}
            identity={entry.identity}
            assistantName={entry.assistantName ?? entry.roleLabel}
            avatarPresetId={entry.avatarPresetId}
            avatarEmoji={entry.avatarEmoji}
            avatarStableKey={entry.avatarStableKey}
            taskTitle={entry.taskTitle}
            latestReport={entry.latestReport}
            goal={entry.goal}
            doneMeans={entry.doneMeans}
            engineLabel={entry.modelName}
            artifacts={entry.artifacts}
            state={entry.state}
            statusLabel={entry.statusLabel}
            startedAt={entry.startedAt}
            endedAt={entry.endedAt}
            isTerminal={Boolean(entry.isTerminal)}
            onOpenSession={
              entry.sessionId
                ? handleOpenWorkerSession(entry.sessionId, entry.workspaceId)
                : undefined
            }
          />
        ) : (
          <SubagentElementDealStrip
            key={entry.identity}
            identity={entry.identity}
            subagentType={entry.subagentType}
            agentTypeLabel={entry.roleLabel}
            modelName={entry.modelName}
            description={entry.description}
            state={entry.state}
            statusLabel={entry.statusLabel}
            elapsedLabel={entry.elapsedLabel}
            onOpenAgent={
              entry.sessionId
                ? handleOpenWorkerSession(entry.sessionId, entry.workspaceId)
                : undefined
            }
            openAgentLabel={openLabel}
          />
        ),
      )}
    </div>
  );
};

OrchestrationWorkerToolCard.displayName = 'OrchestrationWorkerToolCard';
