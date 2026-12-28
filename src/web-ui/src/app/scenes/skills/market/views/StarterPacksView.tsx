import React, { useEffect, useMemo, useState } from 'react';
import { Button, Empty, StatusPill } from '@openbitfun/ui';
import { Check, Download, Package, Star } from 'lucide-react';
import { isSkillMarketItemInstalled } from '@/infrastructure/config/skillMarketInstallation';
import type {
  SkillMarketCollection,
  SkillMarketItem,
} from '@/infrastructure/config/types';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import {
  baseInstallIdOf,
  collectionSkillToMarketItem,
  formatStars,
  itemSourceLabel,
  type PackItemStatus,
} from '../marketHelpers';

interface StarterPacksViewProps {
  collections: SkillMarketCollection[];
  activePackId: string;
  onSelectPack: (id: string) => void;
  installedMarketIds: Set<string>;
  skillHubAnchor: SkillMarketItem | null;
  batchInstalling: boolean;
  packStatuses: Record<string, PackItemStatus>;
  batchNotice: string;
  canInstallProject: boolean;
  onOpenSettings?: () => void;
  onInstallSelection: (collection: SkillMarketCollection, slugs: string[]) => void;
  onOpenDetail: (item: SkillMarketItem) => void;
}

export const StarterPacksView: React.FC<StarterPacksViewProps> = ({
  collections,
  activePackId,
  onSelectPack,
  installedMarketIds,
  skillHubAnchor,
  batchInstalling,
  packStatuses,
  batchNotice,
  canInstallProject,
  onOpenSettings,
  onInstallSelection,
  onOpenDetail,
}) => {
  const { t } = useI18n('scenes/skills');
  const [selectedSlugs, setSelectedSlugs] = useState<string[]>([]);

  const activePack = useMemo(
    () => collections.find((c) => c.id === activePackId) ?? collections[0] ?? null,
    [activePackId, collections],
  );

  const prefix = skillHubAnchor ? baseInstallIdOf(skillHubAnchor) : null;
  const sourceLabel = skillHubAnchor ? itemSourceLabel(skillHubAnchor) : 'SkillHub';

  const toItem = (skill: SkillMarketCollection['skills'][number]): SkillMarketItem => (
    collectionSkillToMarketItem(skill, prefix ?? 'skillhub:https://skillhub.tencent.com#', sourceLabel, skillHubAnchor?.sourceId)
  );

  // 切换合集时默认勾选所有未安装的技能
  useEffect(() => {
    if (!activePack) {
      setSelectedSlugs([]);
      return;
    }
    const uninstalled = activePack.skills
      .filter((s) => !isSkillMarketItemInstalled(toItem(s), installedMarketIds))
      .map((s) => s.slug);
    setSelectedSlugs(uninstalled);
    // 仅在切换合集时重置勾选，避免单条安装过程中打乱用户选择
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePack?.id]);

  if (collections.length === 0) {
    return (
      <Empty
        className="skill-store__state"
        description={t('market.store.packsEmpty')}
        data-testid="skill-store-packs-empty"
        actions={onOpenSettings ? (
          <Button
            size="sm"
            variant="outline"
            onClick={onOpenSettings}
            data-testid="skill-store-packs-settings-btn"
          >
            {t('market.store.openSourceSettings')}
          </Button>
        ) : undefined}
      />
    );
  }

  const uninstalledInPack = activePack
    ? activePack.skills.filter((s) => !isSkillMarketItemInstalled(toItem(s), installedMarketIds))
    : [];
  const selectedCount = selectedSlugs.filter((slug) => uninstalledInPack.some((s) => s.slug === slug)).length;

  const toggleSlug = (slug: string) => {
    setSelectedSlugs((prev) => (
      prev.includes(slug) ? prev.filter((item) => item !== slug) : [...prev, slug]
    ));
  };

  return (
    <div className="skill-store__packs" data-testid="skill-store-packs">
      <div className="skill-store__packs-tabs">
        {collections.map((col) => {
          const active = col.id === activePack?.id;
          const installedCount = col.skills.filter((s) => isSkillMarketItemInstalled(toItem(s), installedMarketIds)).length;
          return (
            <button
              key={col.id}
              type="button"
              className={`skill-store__pack-tab${active ? ' is-active' : ''}`}
              aria-pressed={active}
              data-testid={`skill-store-pack-tab-${col.id}`}
              onClick={() => onSelectPack(col.id)}
            >
              <Package size={14} aria-hidden="true" />
              <span className="skill-store__pack-tab-name">{col.name}</span>
              <span className="skill-store__pack-tab-meta">
                {installedCount}/{col.skills.length}
              </span>
            </button>
          );
        })}
      </div>

      {activePack ? (
        <div className="skill-store__pack-workbench">
          <div className="skill-store__pack-header">
            <div>
              <div className="skill-store__pack-title-row">
                <h2 className="skill-store__view-title">{activePack.name}</h2>
                {activePack.badge ? (
                  <StatusPill tone="info">{activePack.badge}</StatusPill>
                ) : null}
              </div>
              {activePack.desc ? <p className="skill-store__view-subtitle">{activePack.desc}</p> : null}
            </div>

            <div className="skill-store__pack-controls">
              <Button
                size="xs"
                variant="outline"
                disabled={batchInstalling || uninstalledInPack.length === 0}
                onClick={() => setSelectedSlugs(uninstalledInPack.map((s) => s.slug))}
              >
                {t('market.store.packSelectAll')}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={batchInstalling || selectedSlugs.length === 0}
                onClick={() => setSelectedSlugs([])}
              >
                {t('market.store.packClearSelection')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                loading={batchInstalling}
                disabled={batchInstalling || selectedCount === 0 || !canInstallProject}
                leadingIcon={uninstalledInPack.length === 0 ? <Check size={13} aria-hidden="true" /> : <Download size={13} aria-hidden="true" />}
                data-testid="skill-store-pack-install-btn"
                onClick={() => onInstallSelection(activePack, selectedSlugs)}
              >
                {batchInstalling
                  ? t('market.store.packBatchInstalling')
                  : uninstalledInPack.length === 0
                    ? t('market.store.packAllInstalled')
                    : t('market.store.packInstallSelected', { count: selectedCount })}
              </Button>
            </div>
          </div>

          {batchNotice ? (
            <div className="skill-store__pack-notice" role="status" data-testid="skill-store-pack-notice">
              {batchNotice}
            </div>
          ) : null}

          <ul className="skill-store__pack-list">
            {activePack.skills.map((skill) => {
              const marketItem = toItem(skill);
              const installed = isSkillMarketItemInstalled(marketItem, installedMarketIds);
              const status = packStatuses[marketItem.installId] ?? (installed ? 'done' : 'idle');
              const checked = !installed && selectedSlugs.includes(skill.slug);

              return (
                <li
                  key={skill.slug}
                  className={`skill-store__pack-row${installed ? ' is-installed' : ''}`}
                >
                  <label className="skill-store__pack-check">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={installed || batchInstalling}
                      data-testid={`skill-store-pack-check-${skill.slug}`}
                      onChange={() => toggleSlug(skill.slug)}
                    />
                  </label>

                  <button
                    type="button"
                    className="skill-store__pack-info"
                    onClick={() => onOpenDetail(marketItem)}
                  >
                    <div className="skill-store__pack-row-top">
                      <span className="skill-store__pack-skill-name">{skill.displayName}</span>
                      {skill.stars ? (
                        <span className="skill-store__leader-stars">
                          <Star size={11} aria-hidden="true" />
                          {formatStars(skill.stars)}
                        </span>
                      ) : null}
                    </div>
                    <p className="skill-store__pack-skill-desc">
                      {skill.oneLiner || skill.summaryZh || t('market.item.noDescription')}
                    </p>
                  </button>

                  <div className="skill-store__pack-status">
                    {installed || status === 'done' ? (
                      <StatusPill tone="success" leading={<Check size={11} aria-hidden="true" />}>
                        {t('market.store.packItemDone')}
                      </StatusPill>
                    ) : status === 'installing' ? (
                      <StatusPill tone="info">{t('market.store.packItemInstalling')}</StatusPill>
                    ) : status === 'failed' ? (
                      <StatusPill tone="danger">{t('market.store.packItemFailed')}</StatusPill>
                    ) : (
                      <StatusPill tone="neutral">{t('market.store.packItemIdle')}</StatusPill>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
};
