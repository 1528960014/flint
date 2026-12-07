import type {
  SparkDraft,
  SparkPermissionDiff,
} from '@/infrastructure/api/service-api/SparkAPI';

export type MiniAppCustomizationStage =
  | 'idle'
  | 'notice'
  | 'drafting'
  | 'preview'
  | 'permission-review'
  | 'applying';

export interface MiniAppCustomizationState {
  stage: MiniAppCustomizationStage;
  draft: SparkDraft | null;
  permissionDiff: SparkPermissionDiff | null;
  customizationSessionId: string | null;
  error: string | null;
}

export type MiniAppRunScope =
  | { kind: 'active'; appId: string }
  | { kind: 'draft'; appId: string; draftId: string };
