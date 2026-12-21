/**
 * CollabPlaybookSection — Inspector card editing the room's shared playbook
 * (`collab_update_playbook`): repo guide paths (default `AGENTS-CN.md`) plus
 * shared-rules markdown. Saving broadcasts to the room so newly mounted
 * assistants cold-start with the same rules.
 */

import React, { useEffect, useState } from 'react';
import { BookOpenCheck, Save } from 'lucide-react';
import { Button, Input, Textarea } from '@openbitfun/ui';
import type { RoomPlaybook } from './types';

export type CollabPlaybookTranslate = (key: string, options?: Record<string, unknown>) => string;

export interface CollabPlaybookSectionProps {
  playbook: RoomPlaybook | null;
  saving: boolean;
  disabled?: boolean;
  t: CollabPlaybookTranslate;
  onSave: (repoGuidePaths: string[], sharedRulesMarkdown: string) => Promise<void>;
}

/** Join a path list into an editable one-line string. */
function joinPaths(paths: string[]): string {
  return paths.join(', ');
}

/** Split the editable path string back into a clean list. */
export function splitGuidePaths(input: string): string[] {
  return Array.from(
    new Set(
      input
        .split(/[,\n]+/)
        .map(p => p.trim())
        .filter(p => p.length > 0),
    ),
  );
}

export const CollabPlaybookSection: React.FC<CollabPlaybookSectionProps> = ({
  playbook,
  saving,
  disabled = false,
  t,
  onSave,
}) => {
  const [pathsInput, setPathsInput] = useState(() =>
    joinPaths(playbook?.repoGuidePaths ?? ['AGENTS-CN.md']),
  );
  const [rulesDraft, setRulesDraft] = useState(() => playbook?.sharedRulesMarkdown ?? '');
  const [savedFlash, setSavedFlash] = useState(false);

  // Re-sync local drafts when the room (and thus the playbook) changes.
  useEffect(() => {
    setPathsInput(joinPaths(playbook?.repoGuidePaths ?? ['AGENTS-CN.md']));
    setRulesDraft(playbook?.sharedRulesMarkdown ?? '');
  }, [playbook]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || disabled) return;
    await onSave(splitGuidePaths(pathsInput), rulesDraft);
    setSavedFlash(true);
    window.setTimeout(() => setSavedFlash(false), 1600);
  };

  return (
    <section className="collab-room__card collab-room__playbook" data-testid="collab-playbook-section">
      <h3 className="collab-room__card-title">
        <BookOpenCheck size={13} aria-hidden="true" />
        <span>{t('collabRoom.playbook.title')}</span>
      </h3>
      <p className="collab-room__playbook-hint">{t('collabRoom.playbook.hint')}</p>
      <form onSubmit={e => void handleSave(e)}>
        <div className="collab-room__field">
          <label className="collab-room__field-label">{t('collabRoom.playbook.pathsLabel')}</label>
          <Input
            value={pathsInput}
            onChange={e => setPathsInput(e.target.value)}
            placeholder={t('collabRoom.playbook.pathsPlaceholder')}
            aria-label={t('collabRoom.playbook.pathsLabel')}
            disabled={disabled}
            data-testid="collab-playbook-paths"
          />
        </div>
        <div className="collab-room__field">
          <label className="collab-room__field-label">{t('collabRoom.playbook.rulesLabel')}</label>
          <Textarea
            value={rulesDraft}
            onChange={e => setRulesDraft(e.target.value)}
            placeholder={t('collabRoom.playbook.rulesPlaceholder')}
            aria-label={t('collabRoom.playbook.rulesLabel')}
            disabled={disabled}
            rows={6}
            data-testid="collab-playbook-rules"
          />
        </div>
        <div className="collab-room__form-footer">
          <Button
            type="submit"
            size="sm"
            variant="primary"
            disabled={disabled || saving}
            data-testid="collab-playbook-save"
          >
            <Save size={12} aria-hidden="true" />
            <span>
              {savedFlash
                ? t('collabRoom.playbook.saved')
                : t('collabRoom.playbook.saveAction')}
            </span>
          </Button>
        </div>
      </form>
    </section>
  );
};

export default CollabPlaybookSection;
