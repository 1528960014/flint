import { useState } from 'react';
import { Button, IconButton, Input, StatusPill } from '@openbitfun/ui';
import { Sparkles, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import { SettingsPageHeader, SettingsRowGroup } from '../primitives';
import { mediaCopy } from './copy';
import type { VocabFeedback, VoiceSettingsController } from './useVoiceSettings';

interface Props {
  voice: VoiceSettingsController;
}

/** Sub-page: personal STT vocabulary CRUD and one-click workspace hotword extraction. */
export function VoiceVocabularySubPage({ voice }: Props) {
  const { i18n } = useTranslation('settings');
  const copy = mediaCopy(i18n?.language);
  const { vocabTerms, vocabState, refreshVocabulary, scanningWorkspace, isWorkspaceRemote, addVocab, removeVocab, scanWorkspaceTerms } = voice;
  const [term, setTerm] = useState('');
  const [aliases, setAliases] = useState('');
  const [feedback, setFeedback] = useState<VocabFeedback | null>(null);

  const handleAdd = async () => {
    const trimmed = term.trim();
    if (!trimmed) return;
    try {
      const res = await addVocab(trimmed, aliases);
      if (!res) return;
      setTerm('');
      setAliases('');
      setFeedback({
        tone: 'ok',
        text: res.added > 0 ? copy.vocabAdded(res.term) : copy.vocabMerged(res.term),
      });
    } catch {
      setFeedback({ tone: 'err', text: copy.vocabAddFailed });
    }
  };

  const handleScan = async () => {
    try {
      const res = await scanWorkspaceTerms();
      if (res.kind === 'no-ws') setFeedback({ tone: 'muted', text: copy.vocabNoWorkspace });
      else if (res.kind === 'remote-ws') setFeedback({ tone: 'muted', text: 'Remote workspaces are not supported for local vocabulary scanning.' });
      else if (res.kind === 'empty') setFeedback({ tone: 'muted', text: copy.vocabNoNewTerms });
      else if (res.kind === 'all-present') setFeedback({ tone: 'muted', text: copy.vocabAllPresent });
      else setFeedback({ tone: 'ok', text: copy.vocabImported(res.count) });
    } catch {
      setFeedback({ tone: 'err', text: copy.vocabScanFailed });
    }
  };

  return (
    <div className="sv-sheet" data-settings-v2-subpage="voice-vocabulary" data-testid="voice-vocabulary-subpage"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader
        title={copy.vocabulary}
        description={copy.vocabularyDesc}
        actions={
          <Button
            size="sm"
            variant="primary"
            leadingIcon={<Sparkles size={14} aria-hidden="true" />}
            loading={scanningWorkspace}
            disabled={scanningWorkspace || isWorkspaceRemote}
            title={isWorkspaceRemote ? 'Remote workspaces are not supported for local vocabulary scanning.' : undefined}
            onClick={() => void handleScan()}
          >
            {scanningWorkspace ? copy.vocabScanning : copy.vocabScan}
          </Button>
        }
      />

      <SettingsRowGroup
        title={copy.vocabAddGroup}
        note={feedback ? (
          <span className={`sv-voice-status sv-voice-status--${feedback.tone}`} role={feedback.tone === 'err' ? 'alert' : 'status'}>
            {feedback.text}
          </span>
        ) : undefined}
      >
        <div className="sv-voice-vocab-add">
          <Input
            data-settings-draft="true"
            size="sm"
            value={term}
            aria-label={copy.vocabTermPlaceholder}
            placeholder={copy.vocabTermPlaceholder}
            onChange={e => setTerm(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                e.preventDefault();
                void handleAdd();
              }
            }}
          />
          <Input
            data-settings-draft="true"
            size="sm"
            value={aliases}
            aria-label={copy.vocabAliasPlaceholder}
            placeholder={copy.vocabAliasPlaceholder}
            onChange={e => setAliases(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                e.preventDefault();
                void handleAdd();
              }
            }}
          />
          <Button size="sm" variant="outline" disabled={!term.trim()} onClick={() => void handleAdd()}>
            {copy.vocabAddBtn}
          </Button>
        </div>
      </SettingsRowGroup>

      <SettingsRowGroup title={copy.vocabListGroup} count={vocabTerms.length}>
        {vocabState === 'loading' && vocabTerms.length === 0 ? (
          <div style={{ padding: '12px 16px' }}><ConfigLoadingState label={copy.vocabLoading} rows={2} /></div>
        ) : vocabState === 'error' ? (
          <div style={{ padding: '12px 16px' }} role="alert">
            <ConfigRetryState message={copy.vocabLoadFailed} retryLabel={copy.retry} onRetry={() => void refreshVocabulary()} />
          </div>
        ) : vocabTerms.length === 0 ? (
          <div className="sv-voice-empty">
            <strong>{copy.vocabEmptyTitle}</strong>
            <span>{copy.vocabEmptyDesc}</span>
          </div>
        ) : (
          <div className="sv-voice-list" data-testid="voice-vocab-list">
            {vocabTerms.map(entry => (
              <div key={entry.term} className="sv-voice-vocab-row">
                <div className="sv-voice-vocab-row__meta">
                  <code>{entry.term}</code>
                  {entry.aliases.length > 0 && <span>← {entry.aliases.join(' / ')}</span>}
                  {entry.source && (
                    <StatusPill tone="neutral">
                      {entry.source === 'workspace' ? copy.vocabSourceWorkspace : copy.vocabSourceManual}
                    </StatusPill>
                  )}
                </div>
                <IconButton
                  size="sm"
                  variant="quiet"
                  aria-label={copy.vocabRemoveAria(entry.term)}
                  icon={<X size={14} aria-hidden="true" />}
                  onClick={() => {
                    void removeVocab(entry.term).catch(() => {
                      setFeedback({ tone: 'err', text: copy.vocabRemoveFailed });
                    });
                  }}
                />
              </div>
            ))}
          </div>
        )}
      </SettingsRowGroup>
    </div>
  );
}
