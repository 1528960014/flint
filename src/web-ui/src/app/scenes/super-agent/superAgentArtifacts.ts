import type { PanelContent } from '@/app/components/panels/base/types';
import type {
  ApprovalItem,
  DelegationRecord,
  MissionRecord,
  SuperAgentOverview,
} from '@/core/super-agent';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import type { AnyFlowItem, DialogTurn, FlowToolItem, ModelRound } from '@/flow_chat/types/flow-chat';
import { matchesAssistantId, stripMarkdownSummary, type AssistantViewItem } from './superAgentViewModel';

export type SuperAgentArtifactKind = 'web' | 'diff' | 'markdown' | 'code' | 'image' | 'pdf' | 'report';

export interface SuperAgentArtifact {
  id: string;
  kind: SuperAgentArtifactKind;
  title: string;
  subtitle: string;
  sourceLabel: string;
  assistantId?: string;
  assistantName?: string;
  missionId?: string;
  workerId?: string;
  approvalId?: string;
  workspaceId?: string;
  workspacePath?: string;
  filePath?: string;
  url?: string;
  markdownBody?: string;
  diffStats?: string;
  pinned?: boolean;
  updatedAt?: string;
}

export interface PinnedPreviewItem {
  id: string;
  target: string;
  title: string;
  kind: SuperAgentArtifactKind;
  createdAt: string;
}

const PINNED_PREVIEWS_STORAGE_PREFIX = 'flint.superAgent.pinnedPreviews.v1.';
const DISMISSED_ARTIFACTS_STORAGE_PREFIX = 'flint.superAgent.dismissedArtifacts.v1.';

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
const HTML_EXT_RE = /\.(html?|htm)$/i;
const MARKDOWN_EXT_RE = /\.(md|mdx|markdown)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const URL_RE = /\bhttps?:\/\/(?:[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})?(?:\/[^\s`'"<>()]*)?\b/gi;

export function inferArtifactKindFromTarget(target: string): SuperAgentArtifactKind {
  const trimmed = target.trim();
  if (/^https?:\/\//i.test(trimmed)) return 'web';
  if (HTML_EXT_RE.test(trimmed)) return 'web';
  if (IMAGE_EXT_RE.test(trimmed)) return 'image';
  if (PDF_EXT_RE.test(trimmed)) return 'pdf';
  if (MARKDOWN_EXT_RE.test(trimmed)) return 'markdown';
  return 'code';
}

export function basenameOfPath(target: string): string {
  const cleaned = target.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return target;
  if (/^https?:\/\//i.test(cleaned)) {
    try {
      const parsed = new URL(cleaned);
      const pathPart = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
      return `${parsed.host}${pathPart}`;
    } catch {
      return cleaned;
    }
  }
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

// Legacy titles may contain decoder replacements or control bytes. Repair display
// text only; never change the IDs, paths or URLs used to open the artifact.
const DAMAGED_TITLE = /[\p{Cc}\p{Cs}\uFFFC-\uFFFF]|\u25a1{2,}/u;

function previewTitle(raw: string | undefined, id: string, ...sources: (string | null | undefined)[]): string {
  const title = raw?.trim();
  if (title && !DAMAGED_TITLE.test(title)) return title;
  // A surviving name is useful, but a dangling extension such as “,ts…” isn't.
  const fragments = title?.split(DAMAGED_TITLE)
    .map(part => part.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter(part => /[\p{L}\p{N}]{3}|\p{Script=Han}{2}/u.test(part));
  if (fragments?.length) return fragments.join(' ');

  for (const source of sources) {
    for (const line of source?.split(/\r?\n/) ?? []) {
      if (DAMAGED_TITLE.test(line) || /^\s*(?:~~~|```)/.test(line) || !hasDeliveryText(line.trim())) continue;
      const label = stripMarkdownSummary(line);
      if (!/[\p{L}\p{N}]/u.test(label)) continue;
      const chars = Array.from(label);
      return chars.length > 80 ? chars.slice(0, 79).join('') + '…' : label;
    }
  }
  return id;
}

function previewBody(raw: string | null | undefined, rawTitle: string): string {
  const body = raw?.trim() ?? '';
  if (!body.startsWith('#') && !body.startsWith(rawTitle)) return body;
  const [line] = body.split('\n', 1);
  const first = line.trimEnd();
  if (!DAMAGED_TITLE.test(first)) return body;
  // Drop a repeated corrupt title (we supply the H1), but keep legible words
  // from a distinct report heading. Never rewrite examples inside the report.
  const heading = /^(#{1,6})[ \t]+(.+)$/.exec(first);
  if (!heading && first !== rawTitle) return body;
  const label = heading && heading[2] !== rawTitle && previewTitle(heading[2], '');
  return label ? heading[1] + ' ' + label + body.slice(first.length) : body.slice(line.length).trimStart();
}

// Match complete notices rather than keywords: an audit can quote the exact
// provider diagnostic and then go on to explain its findings.
const NON_DELIVERY_NOTICES = [
  /^(?:individual quota reached|quota (?:reached|exceeded|exhausted)|insufficient[_ ]quota)[.!]?(?:\s+please upgrade your subscription to increase your limits[.!]?)?(?:\s+resets in [\ddhms :]+[.!]?)?$/i,
  /^operation outcome is unknown(?::\s*the ACP agent did not confirm the stop)?[.!]?(?:\s+check the previous turn['’]s work before sending it again[.!]?)?$/i,
  /^NOT_FOUND\s*\(code\s+404\)(?:\s*:\s*requested entity was not found)?[.!]?$/i,
  /^(?:(?:worker(?: turn)?|mission|delegation|task|request|operation)\s+(?:was\s+)?)?(?:error|failed|cancelled|canceled|aborted|stopped|interrupted)(?: by (?:the )?user|:\s*[^\n.!?]+)?[.!]?$/i,
  /^(?:(?:worker(?: turn)?|mission|delegation|task) )?(?:queued|starting|running|waiting|completed|done|succeeded)[.!]?$/i,
  /^(?:任务|请求|操作)?(?:失败|已取消|已中断|配额不足|额度已用尽|配额超限)[。！]?$/u,
  /^(?:host exited before the receiving turn settled|delegation requires a registered project workspace)[.!]?$/i,
];

function hasDeliveryText(body: string): boolean {
  const text = body.replace(/^(?:⚠\uFE0F?|❌)\s*/u, '');
  return Boolean(text) && !NON_DELIVERY_NOTICES.some(notice => notice.test(text));
}

function missionReportBody(mission: MissionRecord, delegation?: DelegationRecord): string {
  const status = delegation?.status ?? mission.status;
  // Queued attempts haven't delivered; on unsuccessful attempts lastReport is
  // the stop/failure reason. Explicit artifacts and handoffs are independent.
  if (status !== 'completed' && status !== 'running' && status !== 'waiting') return '';
  const result = delegation?.lastReport?.trim();
  // A dispatch summary isn't a delivery. Allow the legacy summary fallback only
  // on completion, and never use it in place of an explicit error.
  const body = previewBody(result || (status === 'completed' ? mission.summary : ''), mission.title);
  if (body === mission.title.trim() || (status !== 'completed' && body === mission.summary?.trim())) return '';
  if ((!result || status !== 'completed') && body === delegation?.summary?.trim()) return '';
  return hasDeliveryText(body) ? body : '';
}

function isDiscoverableUrl(url: string): boolean {
  try {
    // Structured artifacts may carry a bare host; only normalize for the check.
    const host = new URL(url.includes('://') ? url : 'http://' + url).hostname.replace(/\.$/, '');
    return !/(?:^|\.)(?:test|example|invalid|example\.(?:com|net|org))$/i.test(host);
  } catch {
    return false;
  }
}

function isAbsolutePathLike(p: string): boolean {
  return p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p);
}

function joinPath(root: string | null | undefined, filePath: string): string {
  const trimmed = filePath.trim();
  if (!root || isAbsolutePathLike(trimmed)) return trimmed;
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  const normalizedRoot = root.replace(/[\\/]+$/, '');
  const normalizedRel = trimmed.replace(/^[\\/]+/, '');
  return `${normalizedRoot}${sep}${normalizedRel}`;
}

export function loadPinnedPreviews(surfaceId: string): PinnedPreviewItem[] {
  try {
    if (typeof window === 'undefined') return [];
    const raw = window.localStorage.getItem(`${PINNED_PREVIEWS_STORAGE_PREFIX}${surfaceId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PinnedPreviewItem =>
        Boolean(item && typeof item.id === 'string' && typeof item.target === 'string'),
    );
  } catch {
    return [];
  }
}

export function savePinnedPreviews(surfaceId: string, items: PinnedPreviewItem[]): void {
  try {
    if (typeof window === 'undefined') return;
    const key = `${PINNED_PREVIEWS_STORAGE_PREFIX}${surfaceId}`;
    if (items.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(items.slice(0, 30)));
    }
  } catch {
    // ignore storage errors
  }
}

export function loadDismissedArtifactIds(surfaceId: string): string[] {
  try {
    if (typeof window === 'undefined') return [];
    const raw = window.localStorage.getItem(`${DISMISSED_ARTIFACTS_STORAGE_PREFIX}${surfaceId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  } catch {
    return [];
  }
}

export function saveDismissedArtifactIds(surfaceId: string, ids: string[]): void {
  try {
    if (typeof window === 'undefined') return;
    const key = `${DISMISSED_ARTIFACTS_STORAGE_PREFIX}${surfaceId}`;
    const unique = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0)));
    if (unique.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(unique.slice(-200)));
    }
  } catch {
    // ignore storage errors
  }
}

export function createPinnedPreviewItem(rawTarget: string): PinnedPreviewItem | null {
  const target = rawTarget.trim();
  if (!target) return null;
  const kind = inferArtifactKindFromTarget(target);
  return {
    id: `pin:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
    target,
    title: basenameOfPath(target),
    kind,
    createdAt: new Date().toISOString(),
  };
}

interface ArtifactTargets {
  readonly filePaths: readonly string[];
  readonly urls: readonly string[];
}

const NO_TARGETS: ArtifactTargets = { filePaths: [], urls: [] };

// FlowChatStore replaces the changed content branch immutably. Key by those versions,
// not session/turn IDs or timestamps (history replacement and peers can reuse both).
// Weak keys don't keep a discarded transcript or any of its old versions alive.
function byContentVersion<K extends object, V>(read: (source: K) => V): (source: K) => V {
  const cache = new WeakMap<K, V>();
  return source => {
    const cached = cache.get(source);
    if (cached !== undefined) return cached;
    const value = read(source);
    cache.set(source, value);
    return value;
  };
}

function extractUrls(value: unknown): readonly string[] {
  if (typeof value !== 'string' || !value) return NO_TARGETS.urls;
  const urls = new Set<string>();
  for (const [match] of value.matchAll(URL_RE)) {
    const url = match.replace(/[.,;:!?)]+$/, '');
    if (isDiscoverableUrl(url)) urls.add(url);
  }
  return urls.size ? [...urls] : NO_TARGETS.urls;
}

// A tool can acquire new status/timing/arguments without replacing its result.
const toolResultUrls = byContentVersion((result: NonNullable<FlowToolItem['toolResult']>) => {
  const preferred = result.resultForAssistant;
  return extractUrls(typeof preferred === 'string' ? preferred : result.result);
});

const itemTargets = byContentVersion((item: AnyFlowItem): ArtifactTargets => {
  if (item.type === 'text') {
    const urls = extractUrls(item.content);
    return urls.length ? { filePaths: NO_TARGETS.filePaths, urls } : NO_TARGETS;
  }
  if (item.type !== 'tool') return NO_TARGETS;

  const input = item.toolCall?.input;
  let filePath: string | undefined;
  if (input && typeof input === 'object' && /write|edit|create|patch|file/i.test(item.toolName)) {
    const candidate = input.file_path ?? input.filePath ?? input.path ?? input.Path ?? input.target_file;
    if (typeof candidate === 'string') filePath = candidate.trim();
  }
  const result = item.toolResult;
  const urls = result && typeof result === 'object' ? toolResultUrls(result) : NO_TARGETS.urls;
  return filePath || urls.length ? { filePaths: filePath ? [filePath] : NO_TARGETS.filePaths, urls } : NO_TARGETS;
});

function mergeTargets(parts: readonly ArtifactTargets[]): ArtifactTargets {
  const filePaths = new Set<string>();
  const urls = new Set<string>();
  for (const part of parts) {
    for (const path of part.filePaths) filePaths.add(path);
    for (const url of part.urls) urls.add(url);
  }
  return filePaths.size || urls.size ? { filePaths: [...filePaths], urls: [...urls] } : NO_TARGETS;
}

const roundTargets = byContentVersion((items: AnyFlowItem[]) => mergeTargets(items.map(itemTargets)));
const turnTargets = byContentVersion((rounds: ModelRound[]) =>
  mergeTargets(rounds.map(round => Array.isArray(round.items) ? roundTargets(round.items) : NO_TARGETS)),
);

const sessionTargets = byContentVersion((turns: DialogTurn[]): ArtifactTargets => {
  // A token sample can replace dialogTurns and the turn wrapper, but not its modelRounds.
  // Merge in the CURRENT window's order; clipping individual turns loses first-seen deduplication.
  const { filePaths, urls } = mergeTargets(turns.slice(-8).map(turn =>
    Array.isArray(turn.modelRounds) ? turnTargets(turn.modelRounds) : NO_TARGETS,
  ));
  return { filePaths: filePaths.slice(-10), urls: urls.slice(-6) };
});

function extractSessionPathsAndUrls(sessionId: string): ArtifactTargets {
  const turns = flowChatStore.getState().sessions.get(sessionId)?.dialogTurns;
  return Array.isArray(turns) ? sessionTargets(turns) : NO_TARGETS;
}

type ArtifactOwner = Pick<AssistantViewItem, 'id' | 'name' | 'displayLabel' | 'workspaceId' | 'workspacePath'>;

export interface CollectArtifactsParams {
  overview: Pick<SuperAgentOverview, 'missions' | 'workers' | 'delegations' | 'pendingApprovals'> | null;
  assistants: readonly ArtifactOwner[];
  findAssistant?: (candidateId: string) => ArtifactOwner | undefined;
  pinnedItems: PinnedPreviewItem[];
  projectWorkspaces?: Array<{ id: string; rootPath: string }>;
}

/**
 * Aggregates previewable artifacts produced across Super Agent:
 * - User-pinned URLs / files
 * - Structured artifacts explicitly recorded on missions
 * - Pending approval diffs & review reports
 * - Worker handoff filesChanged & summaries
 * - Delegation session written files, discovered localhost/web URLs, and reports
 */
export function collectSuperAgentArtifacts({
  overview,
  assistants,
  findAssistant = id => assistants.find(a => matchesAssistantId(id, a)),
  pinnedItems,
  projectWorkspaces = [],
}: CollectArtifactsParams): SuperAgentArtifact[] {
  const artifacts: SuperAgentArtifact[] = [];
  const seenKey = new Set<string>();

  const pushUnique = (dedupKey: string, item: SuperAgentArtifact) => {
    if (seenKey.has(dedupKey)) return;
    seenKey.add(dedupKey);
    artifacts.push(item);
  };

  const resolveProjectWorkspaceId = (path?: string | null): string | undefined => {
    if (!path) return undefined;
    const normalized = path.replace(/\\/g, '/').toLowerCase();
    return projectWorkspaces.find((ws) => {
      const wsNorm = ws.rootPath.replace(/\\/g, '/').toLowerCase();
      return normalized === wsNorm || normalized.startsWith(`${wsNorm}/`);
    })?.id;
  };

  // 1. Pinned custom URLs / files
  for (const pin of pinnedItems) {
    const isUrl = /^https?:\/\//i.test(pin.target);
    const name = basenameOfPath(pin.target);
    pushUnique(`pin:${pin.target}`, {
      id: pin.id,
      kind: pin.kind,
      title: previewTitle(pin.title || name, pin.id, name),
      subtitle: pin.target,
      sourceLabel: '已钉选',
      url: isUrl ? pin.target : undefined,
      filePath: isUrl ? undefined : pin.target,
      pinned: true,
      updatedAt: pin.createdAt,
    });
  }

  // 2. Structured artifacts recorded on missions
  for (const mission of overview?.missions ?? []) {
    const owner = findAssistant(mission.leadAssistantId);
    const baseRoot = mission.workspacePath || owner?.workspacePath;
    const wsId = resolveProjectWorkspaceId(baseRoot) ?? owner?.workspaceId;
    for (const art of mission.artifacts ?? []) {
      const url = art.url?.trim();
      const targetUrl = url && isDiscoverableUrl(url) ? url : undefined;
      const targetPath = art.path?.trim() ? joinPath(baseRoot, art.path.trim()) : undefined;
      if (art.kind === 'web' && url && !targetUrl && !targetPath) continue;
      const summary = previewBody(art.summary, art.title);
      if (art.kind === 'report' && !targetUrl && !targetPath && !hasDeliveryText(summary)) continue;
      const target = targetUrl || targetPath;
      const title = previewTitle(art.title || (target && basenameOfPath(target)), art.id, summary, mission.title);
      const dedup = targetUrl
        ? `url:${targetUrl}`
        : targetPath
          ? `file:${targetPath}`
          : `mission-art:${mission.id}:${art.id}`;
      pushUnique(dedup, {
        id: `mission-artifact:${mission.id}:${art.id}`,
        kind: art.kind,
        title,
        subtitle: summary || target || title,
        sourceLabel: `${owner?.displayLabel ?? mission.leadAssistantId} · 交付产物`,
        assistantId: owner?.id ?? mission.leadAssistantId,
        assistantName: owner?.displayLabel ?? mission.leadAssistantId,
        missionId: mission.id,
        workspaceId: wsId,
        workspacePath: baseRoot ?? undefined,
        filePath: targetPath,
        url: targetUrl,
        markdownBody: summary ? `# ${title}\n\n${summary}` : undefined,
        updatedAt: art.createdAt || mission.updatedAt,
      });
    }
  }

  const missions = overview?.missions ?? [];
  const workers = (overview?.workers ?? []).filter((w) => !w.supersededBy);
  const delegations = overview?.delegations ?? [];
  const approvals = overview?.pendingApprovals ?? [];

  const missionById = new Map<string, MissionRecord>(missions.map((m) => [m.id, m]));
  const delegationByMission = new Map<string, DelegationRecord>(delegations.map((d) => [d.missionId, d]));

  // 3. Pending Approvals (Diffs / Review Reports)
  for (const apr of approvals) {
    if (apr.status !== 'pending' && apr.status !== 'needs_review' && apr.status !== 'applying') {
      continue;
    }
    const owner = findAssistant(apr.leadAssistantId);
    const mission = missionById.get(apr.missionId);
    const repoPath = apr.worktreePath || mission?.workspacePath || undefined;
    const wsId = resolveProjectWorkspaceId(repoPath) ?? owner?.workspaceId;
    const isDiff = apr.kind === 'merge_worktree' || Boolean(apr.diffStats || apr.mergeReview);

    const summary = previewBody(apr.summary, apr.title);
    if (!isDiff && summary && !hasDeliveryText(summary) && !apr.decisionNote?.trim()) continue;
    const title = previewTitle(apr.title, apr.id, summary, mission?.title);
    const mdLines = [
      `# ${title}`,
      '',
      summary || '等待确认。',
      '',
      apr.diffStats ? `- **变更统计**：\`${apr.diffStats}\`` : '',
      apr.branch ? `- **分支**：\`${apr.branch}\`` : '',
      apr.mergeReview
        ? `- **合并提交**：\`${apr.mergeReview.sourceOid}\` → \`${apr.mergeReview.targetRef}\``
        : '',
      apr.worktreePath ? `- **Worktree**：\`${apr.worktreePath}\`` : '',
      apr.decisionNote ? `- **备注**：${apr.decisionNote}` : '',
    ].filter(Boolean);

    pushUnique(`approval:${apr.id}`, {
      id: `approval:${apr.id}`,
      kind: isDiff ? 'diff' : 'report',
      title,
      subtitle: apr.diffStats || apr.branch || summary || '待拍板交付',
      sourceLabel: `待拍板 · ${owner?.displayLabel ?? apr.leadAssistantId}`,
      assistantId: owner?.id ?? apr.leadAssistantId,
      assistantName: owner?.displayLabel ?? apr.leadAssistantId,
      missionId: apr.missionId,
      workerId: apr.workerId ?? undefined,
      approvalId: apr.id,
      workspaceId: wsId,
      workspacePath: repoPath,
      diffStats: apr.diffStats ?? undefined,
      markdownBody: mdLines.join('\n'),
      updatedAt: apr.createdAt,
    });
  }

  // 4. Worker changed files + handoff reports
  for (const w of workers) {
    const owner = findAssistant(w.leadAssistantId);
    const mission = missionById.get(w.missionId);
    const baseRoot = w.worktreePath || mission?.workspacePath || owner?.workspacePath;
    const wsId = resolveProjectWorkspaceId(baseRoot) ?? owner?.workspaceId;

    const files = w.handoff?.filesChanged ?? [];
    for (const rawFile of files) {
      const fullPath = joinPath(baseRoot, rawFile);
      const kind = inferArtifactKindFromTarget(fullPath);
      pushUnique(`file:${fullPath}`, {
        id: `worker-file:${w.id}:${rawFile}`,
        kind,
        title: previewTitle(basenameOfPath(fullPath), w.id, mission?.title),
        subtitle: fullPath,
        sourceLabel: `${owner?.displayLabel ?? w.leadAssistantId} · ${w.roleName}`,
        assistantId: owner?.id ?? w.leadAssistantId,
        assistantName: owner?.displayLabel ?? w.leadAssistantId,
        missionId: w.missionId,
        workerId: w.id,
        workspaceId: wsId,
        workspacePath: baseRoot ?? undefined,
        filePath: fullPath,
        updatedAt: w.updatedAt,
      });
    }

    if (!w.handoff) continue;
    const summary = previewBody(w.handoff.summary, w.title);
    const failedHandoff = w.handoff.outcome
      ? w.handoff.outcome !== 'succeeded'
      : w.status === 'failed' || w.status === 'interrupted' || w.status === 'stopped';
    const hasChanges = files.length > 0 || Boolean(w.handoff.diffStats || w.handoff.pitfalls?.length);
    if (hasDeliveryText(summary) && (!failedHandoff || hasChanges)) {
      const title = previewTitle(w.title || w.roleName, w.id, summary, mission?.title, w.roleName);
      const mdLines = [
        `# ${title}`,
        '',
        summary,
        '',
        w.handoff.diffStats ? `**变更统计**：\`${w.handoff.diffStats}\`` : '',
        files.length > 0 ? `\n## 改动文件\n${files.map((f) => `- \`${f}\``).join('\n')}` : '',
        w.handoff.pitfalls?.length > 0
          ? `\n## 注意事项\n${w.handoff.pitfalls.map((p) => `- ${p}`).join('\n')}`
          : '',
      ].filter(Boolean);

      pushUnique(`worker-report:${w.id}`, {
        id: `worker-report:${w.id}`,
        kind: 'report',
        title: `${title} · 交付报告`,
        subtitle: summary,
        sourceLabel: `${owner?.displayLabel ?? w.leadAssistantId} · ${w.roleName}`,
        assistantId: owner?.id ?? w.leadAssistantId,
        assistantName: owner?.displayLabel ?? w.leadAssistantId,
        missionId: w.missionId,
        workerId: w.id,
        workspaceId: wsId,
        workspacePath: baseRoot ?? undefined,
        markdownBody: mdLines.join('\n'),
        updatedAt: w.updatedAt,
      });
    }
  }

  // 5. Delegation sessions (auto-sniffed files + URLs + mission report)
  for (const mission of missions) {
    const delegation = delegationByMission.get(mission.id);
    const owner = findAssistant(mission.leadAssistantId);
    const baseRoot = mission.workspacePath || owner?.workspacePath;
    const wsId = delegation?.targetWorkspaceId ?? resolveProjectWorkspaceId(baseRoot) ?? owner?.workspaceId;

    if (delegation?.sessionId) {
      const extracted = extractSessionPathsAndUrls(delegation.sessionId);

      for (const url of extracted.urls) {
        pushUnique(`url:${url}`, {
          id: `session-url:${mission.id}:${url}`,
          kind: 'web',
          title: previewTitle(basenameOfPath(url), mission.id, mission.title),
          subtitle: url,
          sourceLabel: `${owner?.displayLabel ?? mission.leadAssistantId} · 实时链接`,
          assistantId: owner?.id ?? mission.leadAssistantId,
          assistantName: owner?.displayLabel ?? mission.leadAssistantId,
          missionId: mission.id,
          workspaceId: wsId,
          workspacePath: baseRoot ?? undefined,
          url,
          updatedAt: delegation.updatedAt || mission.updatedAt,
        });
      }

      for (const rawFile of extracted.filePaths) {
        const fullPath = joinPath(baseRoot, rawFile);
        const kind = inferArtifactKindFromTarget(fullPath);
        pushUnique(`file:${fullPath}`, {
          id: `session-file:${mission.id}:${rawFile}`,
          kind,
          title: previewTitle(basenameOfPath(fullPath), mission.id, mission.title),
          subtitle: fullPath,
          sourceLabel: `${owner?.displayLabel ?? mission.leadAssistantId} · 会话产物`,
          assistantId: owner?.id ?? mission.leadAssistantId,
          assistantName: owner?.displayLabel ?? mission.leadAssistantId,
          missionId: mission.id,
          workspaceId: wsId,
          workspacePath: baseRoot ?? undefined,
          filePath: fullPath,
          updatedAt: delegation.updatedAt || mission.updatedAt,
        });
      }
    }

    const reportBody = missionReportBody(mission, delegation);
    if (reportBody) {
      const title = previewTitle(mission.title, mission.id, reportBody, delegation?.title, mission.summary);
      const mdLines = [
        `# ${title}`,
        '',
        `**负责助理**：${owner?.displayLabel ?? mission.leadAssistantId}`,
        mission.workspacePath ? `**目标目录**：\`${mission.workspacePath}\`` : '',
        '',
        '## 任务摘要与反馈',
        '',
        reportBody,
      ].filter(Boolean);

      pushUnique(`mission-report:${mission.id}`, {
        id: `mission-report:${mission.id}`,
        kind: 'report',
        title,
        subtitle: reportBody,
        sourceLabel: `${owner?.displayLabel ?? mission.leadAssistantId} · 任务简报`,
        assistantId: owner?.id ?? mission.leadAssistantId,
        assistantName: owner?.displayLabel ?? mission.leadAssistantId,
        missionId: mission.id,
        workspaceId: wsId,
        workspacePath: baseRoot ?? undefined,
        markdownBody: mdLines.join('\n'),
        updatedAt: mission.updatedAt,
      });
    }
  }

  return artifacts;
}

/**
 * Converts a SuperAgentArtifact into a Flint FlexiblePanel PanelContent descriptor
 * so we natively reuse CodeEditor, MarkdownEditor, ImageViewer, PdfViewer,
 * HtmlPreviewPanel, BrowserPanel, and GitDiffView without duplicating renderers.
 */
export function artifactToPanelContent(
  artifact: SuperAgentArtifact,
  approval?: ApprovalItem,
): PanelContent {
  if (artifact.kind === 'web' && artifact.url) {
    return {
      type: 'browser',
      title: artifact.title,
      data: {
        url: artifact.url,
        targetId: `sa-preview-${artifact.id}`,
      },
    };
  }

  if (artifact.kind === 'web' && artifact.filePath) {
    return {
      type: 'html-preview',
      title: artifact.title,
      data: {
        filePath: artifact.filePath,
        workspaceId: artifact.workspaceId ?? '',
      },
    };
  }

  if (artifact.kind === 'diff' && artifact.workspaceId && artifact.workspacePath) {
    return {
      type: 'git-diff',
      title: artifact.title,
      data: {
        workspaceId: artifact.workspaceId,
        repositoryPath: artifact.workspacePath,
        sourceCommit: approval?.mergeReview?.sourceOid,
        targetCommit: approval?.mergeReview?.targetRef,
        filePath: artifact.filePath,
      },
    };
  }

  if (artifact.kind === 'image' && artifact.filePath) {
    return {
      type: 'image-viewer',
      title: artifact.title,
      data: {
        filePath: artifact.filePath,
        ...(artifact.workspaceId ? { workspaceId: artifact.workspaceId } : {}),
      },
    };
  }

  if (artifact.kind === 'pdf' && artifact.filePath) {
    return {
      type: 'pdf-viewer',
      title: artifact.title,
      data: {
        filePath: artifact.filePath,
        ...(artifact.workspaceId ? { workspaceId: artifact.workspaceId } : {}),
      },
    };
  }

  if (artifact.kind === 'markdown' && artifact.filePath) {
    return {
      type: 'markdown-editor',
      title: artifact.title,
      data: {
        filePath: artifact.filePath,
        fileName: artifact.title,
        workspacePath: artifact.workspacePath,
        readOnly: true,
      },
    };
  }

  if (artifact.kind === 'code' && artifact.filePath) {
    return {
      type: 'code-editor',
      title: artifact.title,
      data: {
        filePath: artifact.filePath,
        fileName: artifact.title,
        workspacePath: artifact.workspacePath,
        readOnly: true,
        showMinimap: false,
      },
    };
  }

  return {
    type: 'markdown-viewer',
    title: artifact.title,
    data: artifact.markdownBody || `# ${artifact.title}\n\n${artifact.subtitle}`,
  };
}
