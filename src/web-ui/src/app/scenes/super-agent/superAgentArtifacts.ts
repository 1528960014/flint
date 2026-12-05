import type { PanelContent } from '@/app/components/panels/base/types';
import type {
  ApprovalItem,
  DelegationRecord,
  MissionRecord,
  SuperAgentOverview,
} from '@/core/super-agent';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { matchesAssistantId, type AssistantViewItem } from './superAgentViewModel';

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

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
const HTML_EXT_RE = /\.(html?|htm)$/i;
const MARKDOWN_EXT_RE = /\.(md|mdx|markdown)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const URL_RE = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})(?::\d{2,5})?(?:\/[^\s`'"<>()]*)*\b/g;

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

function extractSessionPathsAndUrls(sessionId: string): { filePaths: string[]; urls: string[] } {
  const filePaths: string[] = [];
  const urls: string[] = [];
  const seenFiles = new Set<string>();
  const seenUrls = new Set<string>();

  const session = flowChatStore.getState().sessions.get(sessionId);
  if (!session || !Array.isArray(session.dialogTurns)) {
    return { filePaths, urls };
  }

  const recentTurns = session.dialogTurns.slice(-8);
  for (const turn of recentTurns) {
    const rounds = Array.isArray(turn.modelRounds) ? turn.modelRounds : [];
    for (const round of rounds) {
      const items = Array.isArray(round.items) ? round.items : [];
      for (const item of items) {
        if (item.type === 'tool') {
          const toolName = (item.toolName || '').toLowerCase();
          const input = item.toolCall?.input;
          if (
            input
            && typeof input === 'object'
            && (toolName.includes('write') || toolName.includes('edit') || toolName.includes('create') || toolName.includes('patch') || toolName.includes('file'))
          ) {
            const candidate =
              input.file_path ?? input.filePath ?? input.path ?? input.Path ?? input.target_file;
            if (typeof candidate === 'string' && candidate.trim() && !seenFiles.has(candidate.trim())) {
              seenFiles.add(candidate.trim());
              filePaths.push(candidate.trim());
            }
          }
          const resultStr =
            typeof item.toolResult?.resultForAssistant === 'string'
              ? item.toolResult.resultForAssistant
              : typeof item.toolResult?.result === 'string'
                ? item.toolResult.result
                : '';
          if (resultStr) {
            const matches = resultStr.match(URL_RE) ?? [];
            for (const u of matches) {
              const clean = u.replace(/[.,;:!?)]+$/, '');
              if (!seenUrls.has(clean)) {
                seenUrls.add(clean);
                urls.push(clean);
              }
            }
          }
        } else if (item.type === 'text' && typeof item.content === 'string') {
          const matches = item.content.match(URL_RE) ?? [];
          for (const u of matches) {
            const clean = u.replace(/[.,;:!?)]+$/, '');
            if (!seenUrls.has(clean)) {
              seenUrls.add(clean);
              urls.push(clean);
            }
          }
        }
      }
    }
  }

  return { filePaths: filePaths.slice(-10), urls: urls.slice(-6) };
}

export interface CollectArtifactsParams {
  overview: SuperAgentOverview | null;
  assistants: AssistantViewItem[];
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

  const findAssistant = (candidateId?: string | null) =>
    assistants.find((a) => matchesAssistantId(candidateId, a));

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
    pushUnique(`pin:${pin.target}`, {
      id: pin.id,
      kind: pin.kind,
      title: pin.title,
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
      const targetUrl = art.url?.trim() || undefined;
      const targetPath = art.path?.trim() ? joinPath(baseRoot, art.path.trim()) : undefined;
      const dedup = targetUrl
        ? `url:${targetUrl}`
        : targetPath
          ? `file:${targetPath}`
          : `mission-art:${mission.id}:${art.id}`;
      pushUnique(dedup, {
        id: `mission-artifact:${mission.id}:${art.id}`,
        kind: art.kind,
        title: art.title || basenameOfPath(targetUrl || targetPath || mission.title),
        subtitle: art.summary || targetUrl || targetPath || mission.title,
        sourceLabel: `${owner?.displayLabel ?? mission.leadAssistantId} · 交付产物`,
        assistantId: owner?.id ?? mission.leadAssistantId,
        assistantName: owner?.displayLabel ?? mission.leadAssistantId,
        missionId: mission.id,
        workspaceId: wsId,
        workspacePath: baseRoot ?? undefined,
        filePath: targetPath,
        url: targetUrl,
        markdownBody: art.summary ? `# ${art.title}\n\n${art.summary}` : undefined,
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

    const mdLines = [
      `# ${apr.title}`,
      '',
      apr.summary || '等待确认。',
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
      title: apr.title,
      subtitle: apr.diffStats || apr.branch || apr.summary || '待拍板交付',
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
        title: basenameOfPath(fullPath),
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

    if (w.handoff?.summary) {
      const mdLines = [
        `# ${w.title || w.roleName}`,
        '',
        w.handoff.summary,
        '',
        w.handoff.diffStats ? `**变更统计**：\`${w.handoff.diffStats}\`` : '',
        files.length > 0 ? `\n## 改动文件\n${files.map((f) => `- \`${f}\``).join('\n')}` : '',
        w.handoff.pitfalls.length > 0
          ? `\n## 注意事项\n${w.handoff.pitfalls.map((p) => `- ${p}`).join('\n')}`
          : '',
      ].filter(Boolean);

      pushUnique(`worker-report:${w.id}`, {
        id: `worker-report:${w.id}`,
        kind: 'report',
        title: `${w.title || w.roleName} · 交付报告`,
        subtitle: w.handoff.summary,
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
          title: basenameOfPath(url),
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
          title: basenameOfPath(fullPath),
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

    const reportBody = delegation?.lastReport?.trim() || mission.summary?.trim();
    if (reportBody) {
      const mdLines = [
        `# ${mission.title}`,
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
        title: mission.title,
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
      },
    };
  }

  if (artifact.kind === 'pdf' && artifact.filePath) {
    return {
      type: 'pdf-viewer',
      title: artifact.title,
      data: {
        filePath: artifact.filePath,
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
