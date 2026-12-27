import React, { useCallback, useEffect, useState } from 'react';
import { Button, LoadingState, StatusPill } from '@openbitfun/ui';
import {
  ArrowLeft,
  Check,
  Copy,
  Download,
  ExternalLink,
  Heart,
  Sparkles,
  Star,
  Terminal,
} from 'lucide-react';
import type {
  SkillLevel,
  SkillMarketDetail,
  SkillMarketItem,
} from '@/infrastructure/config/types';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { systemAPI } from '@/infrastructure/api';
import { useNotification } from '@/shared/notification-system';
import {
  formatStars,
  itemSourceLabel,
  relatedSkillToMarketItem,
  safeExternalUrl,
  safeGithubUrl,
} from '../marketHelpers';

interface SkillDetailPageViewProps {
  item: SkillMarketItem;
  detail: SkillMarketDetail | null;
  loading: boolean;
  error: boolean;
  installed: boolean;
  installing: boolean;
  favorited: boolean;
  hasWorkspace: boolean;
  isRemoteWorkspace: boolean;
  onBack: () => void;
  onToggleFavorite: (item: SkillMarketItem) => void;
  onInstall: (item: SkillMarketItem, level: SkillLevel) => void;
  onOpenRelated: (item: SkillMarketItem) => void;
  onSelectCategory?: (code: string) => void;
}

export const SkillDetailPageView: React.FC<SkillDetailPageViewProps> = ({
  item,
  detail,
  loading,
  error,
  installed,
  installing,
  favorited,
  hasWorkspace,
  isRemoteWorkspace,
  onBack,
  onToggleFavorite,
  onInstall,
  onOpenRelated,
  onSelectCategory,
}) => {
  const { t, formatNumber } = useI18n('scenes/skills');
  const notification = useNotification();
  const [copiedField, setCopiedField] = useState<'prompt' | 'cmd' | null>(null);

  useEffect(() => {
    setCopiedField(null);
  }, [item.installId]);

  const copyText = useCallback(async (text: string, field: 'prompt' | 'cmd') => {
    try {
      await systemAPI.setClipboard(text);
      setCopiedField(field);
      window.setTimeout(() => {
        setCopiedField((prev) => (prev === field ? null : prev));
      }, 1800);
    } catch (err) {
      notification.error(t('messages.copyPathFailed', { error: String(err) }));
    }
  }, [notification, t]);

  const title = detail?.displayName || item.name;
  const oneLiner = detail?.oneLiner || item.oneLiner || item.description;
  const summary = detail?.summaryZh || detail?.summaryEn || item.summaryZh || item.description;
  const guide = detail?.guide;
  const author = detail?.author || item.author;
  const repo = detail?.repo || item.repo;
  const stars = detail?.stars ?? item.stars ?? item.installs ?? 0;
  const globalRank = detail?.globalRank ?? item.globalRank;
  const primaryCatName = detail?.primaryCategoryName || item.primaryCategoryName;
  const primaryCatCode = detail?.primaryCategory || item.primaryCategory;
  const subCatName = detail?.subCategoryName || item.subCategoryName;
  const tags = detail?.useCaseTags?.length ? detail.useCaseTags : (item.useCaseTags ?? []);
  const installCmd = detail?.installCmd || item.installCmd;

  const rawDetailUrl = detail?.detailUrl || item.url;
  const validatedDetailUrl = safeExternalUrl(rawDetailUrl);
  const validatedGithubUrl = safeGithubUrl(detail?.githubUrl);

  return (
    <section
      className="skill-detail-page"
      data-testid="skill-detail-page"
      aria-label={title}
    >
      <div className="skill-detail-page__nav">
        <button
          type="button"
          className="skill-detail-page__back"
          onClick={onBack}
          data-testid="skill-detail-back-btn"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{t('market.store.back')}</span>
        </button>
        <div className="skill-detail-page__breadcrumb">
          <span>{t('market.store.breadcrumbMarket')}</span>
          {primaryCatName ? (
            <>
              <span aria-hidden="true">/</span>
              {primaryCatCode && onSelectCategory ? (
                <button
                  type="button"
                  className="skill-detail-page__crumb-btn"
                  onClick={() => onSelectCategory(primaryCatCode)}
                >
                  {primaryCatName}
                </button>
              ) : (
                <span>{primaryCatName}</span>
              )}
            </>
          ) : null}
          {subCatName ? (
            <>
              <span aria-hidden="true">/</span>
              <span>{subCatName}</span>
            </>
          ) : null}
          <span aria-hidden="true">/</span>
          <span className="is-current">{title}</span>
        </div>
      </div>

      <div className="skill-detail-page__layout">
        <div className="skill-detail-page__main">
          <header className="skill-detail-page__hero">
            <div className="skill-detail-page__title-row">
              <h2 className="skill-detail-page__title">{title}</h2>
              <div className="skill-detail-page__pills">
                {detail?.featured || item.featured ? (
                  <StatusPill tone="info">{t('market.store.featuredBadge')}</StatusPill>
                ) : null}
                {installed ? (
                  <StatusPill tone="success" leading={<Check size={11} aria-hidden="true" />}>
                    {t('market.store.installed')}
                  </StatusPill>
                ) : null}
              </div>
            </div>
            {oneLiner ? <p className="skill-detail-page__oneliner">{oneLiner}</p> : null}
            {summary && summary !== oneLiner ? (
              <p className="skill-detail-page__summary">{summary}</p>
            ) : null}
          </header>

          {loading ? (
            <div className="skill-detail-page__guide-state">
              <LoadingState size="sm">{t('market.store.detailLoading')}</LoadingState>
            </div>
          ) : error ? (
            <div className="skill-detail-page__guide-notice" role="status">
              {t('market.store.detailLoadFailed')}
            </div>
          ) : null}

          {guide?.whenToUse?.length ? (
            <div className="skill-detail-page__section">
              <h3 className="skill-detail-page__section-title">
                <Sparkles size={14} aria-hidden="true" />
                <span>{t('market.store.whenToUse')}</span>
              </h3>
              <ul className="skill-detail-page__list">
                {guide.whenToUse.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {guide?.highlights?.length ? (
            <div className="skill-detail-page__section">
              <h3 className="skill-detail-page__section-title">{t('market.store.highlights')}</h3>
              <ul className="skill-detail-page__list">
                {guide.highlights.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {guide?.quickStart?.length ? (
            <div className="skill-detail-page__section">
              <h3 className="skill-detail-page__section-title">{t('market.store.quickStart')}</h3>
              <ol className="skill-detail-page__steps">
                {guide.quickStart.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            </div>
          ) : null}

          {guide?.samplePrompt ? (
            <div className="skill-detail-page__section">
              <div className="skill-detail-page__code-head">
                <h3 className="skill-detail-page__section-title">{t('market.store.samplePrompt')}</h3>
                <Button
                  size="xs"
                  variant="outline"
                  leadingIcon={copiedField === 'prompt' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  onClick={() => void copyText(guide.samplePrompt ?? '', 'prompt')}
                >
                  {copiedField === 'prompt' ? t('market.store.copied') : t('market.store.copyPrompt')}
                </Button>
              </div>
              <pre className="skill-detail-page__code">{guide.samplePrompt}</pre>
            </div>
          ) : null}

          {installCmd ? (
            <div className="skill-detail-page__section">
              <div className="skill-detail-page__code-head">
                <h3 className="skill-detail-page__section-title">
                  <Terminal size={14} aria-hidden="true" />
                  <span>{t('market.store.cliCommand')}</span>
                </h3>
                <Button
                  size="xs"
                  variant="outline"
                  leadingIcon={copiedField === 'cmd' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  onClick={() => void copyText(installCmd, 'cmd')}
                >
                  {copiedField === 'cmd' ? t('market.store.copied') : t('market.store.copyCommand')}
                </Button>
              </div>
              <pre className="skill-detail-page__code is-mono">{installCmd}</pre>
            </div>
          ) : null}

          {detail?.relatedSkills?.length ? (
            <div className="skill-detail-page__section">
              <h3 className="skill-detail-page__section-title">{t('market.store.relatedTop')}</h3>
              <div className="skill-detail-page__related-grid">
                {detail.relatedSkills.map((rel) => {
                  const nextItem = relatedSkillToMarketItem(rel, item);
                  return (
                    <button
                      key={rel.slug}
                      type="button"
                      className="skill-detail-page__related-card"
                      disabled={!nextItem}
                      onClick={() => {
                        if (nextItem) onOpenRelated(nextItem);
                      }}
                    >
                      <div className="skill-detail-page__related-top">
                        <span className="skill-detail-page__related-name">{rel.displayName}</span>
                        {rel.stars ? (
                          <span className="skill-detail-page__related-stars">
                            <Star size={11} aria-hidden="true" />
                            {formatStars(rel.stars)}
                          </span>
                        ) : null}
                      </div>
                      {rel.oneLiner ? (
                        <p className="skill-detail-page__related-desc">{rel.oneLiner}</p>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>

        <aside className="skill-detail-page__aside">
          <div className="skill-detail-page__panel">
            <div className="skill-detail-page__actions">
              {!isRemoteWorkspace ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={installing || installed || !hasWorkspace}
                  loading={installing}
                  leadingIcon={installed ? <Check size={14} aria-hidden="true" /> : <Download size={14} aria-hidden="true" />}
                  onClick={() => onInstall(item, 'project')}
                  data-testid="skill-detail-install-project"
                >
                  {installed
                    ? t('market.store.installed')
                    : t('market.store.installToProject')}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant={isRemoteWorkspace ? 'primary' : 'outline'}
                disabled={installing || installed}
                loading={installing}
                onClick={() => onInstall(item, 'user')}
                data-testid="skill-detail-install-user"
              >
                {t('market.store.installToUser')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                leadingIcon={<Heart size={13} fill={favorited ? 'currentColor' : 'none'} aria-hidden="true" />}
                onClick={() => onToggleFavorite(item)}
              >
                {favorited ? t('market.store.favorited') : t('market.store.favorite')}
              </Button>
              {!hasWorkspace && !isRemoteWorkspace ? (
                <p className="skill-detail-page__hint">{t('market.store.noWorkspaceHint')}</p>
              ) : null}
            </div>

            <dl className="skill-detail-page__meta">
              <div>
                <dt>{t('list.columns.source')}</dt>
                <dd>{itemSourceLabel(item)}</dd>
              </div>
              {globalRank ? (
                <div>
                  <dt>{t('market.store.rankLabel')}</dt>
                  <dd>#{formatNumber(globalRank)}</dd>
                </div>
              ) : null}
              {stars > 0 ? (
                <div>
                  <dt>{t('market.store.starsLabel')}</dt>
                  <dd>{formatStars(stars)}</dd>
                </div>
              ) : null}
              {author ? (
                <div>
                  <dt>{t('market.store.authorLabel')}</dt>
                  <dd>{author}</dd>
                </div>
              ) : null}
              {repo ? (
                <div>
                  <dt>{t('market.store.repoLabel')}</dt>
                  <dd className="is-mono">{repo}</dd>
                </div>
              ) : null}
            </dl>

            {tags.length > 0 ? (
              <div className="skill-detail-page__tags">
                <div className="skill-detail-page__tags-label">{t('market.store.tagsLabel')}</div>
                <div className="skill-detail-page__tag-list">
                  {tags.map((tag) => (
                    <span key={tag} className="skill-detail-page__tag">#{tag}</span>
                  ))}
                </div>
              </div>
            ) : null}

            {validatedDetailUrl || validatedGithubUrl || rawDetailUrl ? (
              <div className="skill-detail-page__links">
                {validatedDetailUrl ? (
                  <a
                    href={validatedDetailUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="skill-detail-page__link"
                    data-testid="skills-detail-external-link"
                  >
                    <span>{t('market.store.webDetail')}</span>
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                ) : rawDetailUrl ? (
                  <span
                    className="skill-detail-page__link is-blocked"
                    data-testid="skills-detail-link-blocked"
                  >
                    {t('market.store.unsafeLinkBlocked')}
                  </span>
                ) : null}
                {validatedGithubUrl ? (
                  <a
                    href={validatedGithubUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="skill-detail-page__link"
                  >
                    <span>{t('market.store.githubSource')}</span>
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                ) : null}
              </div>
            ) : null}
          </div>
        </aside>
      </div>
    </section>
  );
};
