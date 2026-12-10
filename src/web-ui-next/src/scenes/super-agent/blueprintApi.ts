import { daemonSdk } from '@/daemon-sdk';
import { record, rows, str, strings, writeCommand, type Row } from './commandApi';

export interface DraftStep extends Row { id: string; title: string; leadAssistantId: string; dependsOnStepIds: string[] }
export interface DraftPayload { id?: string; title: string; summary?: string; source?: string; projectWorkspaceId?: string; workspacePath?: string; steps: DraftStep[] }

function readStep(r: Row): DraftStep {
  if (!str(r.id) || !str(r.title) || !str(r.leadAssistantId) ||
      (r.dependsOnStepIds != null && (!Array.isArray(r.dependsOnStepIds) || !r.dependsOnStepIds.every(x => typeof x === 'string')))) {
    throw new Error('宿主返回的蓝图步骤不完整，未覆盖原草稿');
  }
  return { ...r, id: String(r.id), title: String(r.title), leadAssistantId: String(r.leadAssistantId), dependsOnStepIds: strings(r.dependsOnStepIds) };
}

/** The store view omits execution options & project binding. Never upsert that projection. */
export async function readDraft(id: string): Promise<DraftPayload> {
  const r = (await daemonSdk.superAgent.getOverview()).workflowDrafts?.find(d => d.id === id && d.status === 'draft');
  if (!r || !str(r.title)) throw new Error('蓝图已启动、被丢弃或不再可编辑');
  return { id, title: String(r.title), summary: str(r.summary), source: str(r.source),
    workspacePath: str(r.workspacePath), projectWorkspaceId: str(r.projectWorkspaceId), steps: rows(r.steps, '蓝图步骤').map(readStep) };
}

export function addDependency(steps: DraftStep[], from: string, to: string): DraftStep[] {
  const index = new Map(steps.map(s => [s.id, s]));
  if (!index.has(from) || !index.has(to)) throw new Error('连线的步骤已不存在');
  if (index.get(to)!.dependsOnStepIds.includes(from)) throw new Error('依赖已存在');
  const visited = new Set<string>(), stack = [from];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === to) throw new Error('此连线会形成循环依赖');
    if (visited.has(id)) continue;
    visited.add(id);
    for (const parent of index.get(id)?.dependsOnStepIds ?? []) stack.push(parent);
  }
  return steps.map(s => s.id === to ? { ...s, dependsOnStepIds: [...s.dependsOnStepIds, from] } : s);
}

export function removeDependency(steps: DraftStep[], from: string, to: string): DraftStep[] {
  const target = steps.find(s => s.id === to);
  if (!target?.dependsOnStepIds.includes(from)) throw new Error('该依赖已被移除，请刷新蓝图');
  return steps.map(s => s !== target ? s : { ...s, dependsOnStepIds: s.dependsOnStepIds.filter(id => id !== from) });
}

export async function saveDraft(payload: DraftPayload) {
  const saved = record(await writeCommand('flint_super_agent_upsert_workflow_draft', { ...payload }));
  const id = str(saved.id);
  const steps = rows(saved.steps, '已保存的蓝图步骤').map(readStep);
  if (!id || (payload.id && id !== payload.id) || saved.status !== 'draft' ||
    steps.length !== payload.steps.length || !payload.steps.every(wanted => steps.some(s =>
      s.id === wanted.id && s.dependsOnStepIds.length === wanted.dependsOnStepIds.length &&
      wanted.dependsOnStepIds.every(dep => s.dependsOnStepIds.includes(dep))))) {
    throw new Error('宿主未确认蓝图变更');
  }
  return id;
}
