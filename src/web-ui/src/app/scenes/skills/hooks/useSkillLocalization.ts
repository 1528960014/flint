import { useCallback, useRef, useState } from 'react';
import { configAPI } from '@/infrastructure/api';
import type { SkillInfo } from '@/infrastructure/config/types';
import {
  buildSkillSourceHash,
  isChineseLocale,
  isSkillCategoryId,
  normalizeSkillIdentity,
  resolveSkillPresentation,
  useSkillPresentationStore,
} from '@/features/skill-presentation';
import { createLogger } from '@/shared/utils/logger';

const log = createLogger('SkillsScene:useSkillLocalization');
const BATCH_SIZE = 10;

export interface SkillLocalizationProgress {
  completed: number;
  total: number;
}

export interface UseSkillLocalizationResult {
  translating: boolean;
  progress: SkillLocalizationProgress | null;
  error: string | null;
  localizeSkills: (skills: SkillInfo[], locale: string, options?: { force?: boolean }) => Promise<{
    localizedCount: number;
    cancelled: boolean;
    error?: string;
  }>;
  cancelLocalization: () => void;
}

export function useSkillLocalization(): UseSkillLocalizationResult {
  const [translating, setTranslating] = useState(false);
  const [progress, setProgress] = useState<SkillLocalizationProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelledRef = useRef(false);
  const activeRunIdRef = useRef(0);

  const cancelLocalization = useCallback(() => {
    cancelledRef.current = true;
  }, []);

  const localizeSkills = useCallback(
    async (skills: SkillInfo[], locale: string, options?: { force?: boolean }) => {
      if (!isChineseLocale(locale) || skills.length === 0) {
        return { localizedCount: 0, cancelled: false };
      }

      const storeState = useSkillPresentationStore.getState();
      const targets: Array<{
        identity: string;
        name: string;
        description: string;
        sourceHash: string;
      }> = [];
      const seenIdentities = new Set<string>();

      for (const skill of skills) {
        const resolved = resolveSkillPresentation(
          skill,
          locale,
          storeState.localizedByIdentity,
          storeState.usageByIdentity,
        );
        if (!resolved.identity || seenIdentities.has(resolved.identity)) {
          continue;
        }
        // Never overwrite user's own manual edits.
        if (resolved.localizationSource === 'user') {
          continue;
        }
        const shouldInclude = options?.force
          ? resolved.localizationSource !== 'builtin'
          : resolved.needsLocalization;
        if (!shouldInclude) {
          continue;
        }
        seenIdentities.add(resolved.identity);
        targets.push({
          identity: resolved.identity,
          name: skill.name,
          description: skill.description || '',
          sourceHash: buildSkillSourceHash(skill.name, skill.description),
        });
      }

      if (targets.length === 0) {
        return { localizedCount: 0, cancelled: false };
      }

      const runId = ++activeRunIdRef.current;
      cancelledRef.current = false;
      setTranslating(true);
      setError(null);
      setProgress({ completed: 0, total: targets.length });

      let localizedCount = 0;
      let lastError: string | undefined;

      try {
        for (let offset = 0; offset < targets.length; offset += BATCH_SIZE) {
          if (cancelledRef.current || activeRunIdRef.current !== runId) {
            return { localizedCount, cancelled: true };
          }
          const chunk = targets.slice(offset, offset + BATCH_SIZE);
          const hashByIdentity = new Map(chunk.map((item) => [item.identity, item.sourceHash]));

          try {
            const response = await configAPI.localizeSkillsMetadata({
              skills: chunk.map(({ identity, name, description }) => ({
                identity,
                name,
                description,
              })),
              targetLocale: locale,
            });

            if (cancelledRef.current || activeRunIdRef.current !== runId) {
              return { localizedCount, cancelled: true };
            }

            const validEntries = response.items
              .map((item) => {
                const identity = normalizeSkillIdentity(item.identity);
                const sourceHash = hashByIdentity.get(identity);
                if (!identity || !sourceHash) return null;
                return {
                  identity,
                  displayName: item.displayName,
                  summary: item.summary,
                  whenToUse: item.whenToUse,
                  examplePrompts: item.examplePrompts,
                  category: isSkillCategoryId(item.category) ? item.category : undefined,
                  locale: response.locale || locale,
                  sourceHash,
                };
              })
              .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

            if (validEntries.length > 0) {
              useSkillPresentationStore.getState().mergeAiLocalizations(validEntries);
              localizedCount += validEntries.length;
            }
          } catch (chunkErr) {
            const message = chunkErr instanceof Error ? chunkErr.message : String(chunkErr);
            log.warn('Skill localization batch failed', { offset, error: message });
            lastError = message;
            // If the very first batch fails (e.g. no model configured), abort early instead of spamming batches.
            if (offset === 0) {
              setError(message);
              return { localizedCount, cancelled: false, error: message };
            }
          }

          if (activeRunIdRef.current === runId) {
            setProgress({
              completed: Math.min(offset + chunk.length, targets.length),
              total: targets.length,
            });
          }
        }

        if (lastError && localizedCount === 0) {
          setError(lastError);
        }
        return { localizedCount, cancelled: false, error: lastError };
      } finally {
        if (activeRunIdRef.current === runId) {
          setTranslating(false);
          setProgress(null);
        }
      }
    },
    [],
  );

  return {
    translating,
    progress,
    error,
    localizeSkills,
    cancelLocalization,
  };
}
