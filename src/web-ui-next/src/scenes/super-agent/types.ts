import type { ContentRef } from '@/domains/contracts/layout';
import type { MissionStatus } from '@/domains/stores/orchestrationStore';

export interface SuperAgentSceneProps {
  sessionId: string | null;
  workspaceId?: string | null;
  workspacePath?: string | null;
  onOpenPreview?: (contentRef: ContentRef) => void;
  className?: string;
}

export type MissionFilter = 'all' | 'active' | 'completed';

export interface DagNodeLayout {
  id: string;
  title: string;
  subtitle: string;
  status: MissionStatus | 'draft';
  kind: 'solo' | 'squad' | 'draft';
  layer: number;
  row: number;
  x: number;
  y: number;
  width: number;
  height: number;
  dependencyCount: number;
  artifactCount: number;
}

export interface DagEdgeLayout {
  id: string;
  fromId: string;
  toId: string;
  pathD: string;
  active: boolean;
}

export interface DagGraphLayout {
  nodes: DagNodeLayout[];
  edges: DagEdgeLayout[];
  width: number;
  height: number;
  layerCount: number;
}
