import React from 'react';
import { Icon, IconButton, OverflowText, Switch } from '@openbitfun/ui';
import { ArrowUpRight } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import type { SkillCategoryId } from '@/features/skill-presentation/skillCategories';
import { getInstalledRankTone } from '../installedRanking';
import type { SkillsDisplayMode } from '../skillsSceneStore';
import './SkillCard.scss';

interface SkillCardAction {
  icon: React.ReactNode;
  label: string;
  title?: string;
  loading?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

interface SkillCardToggle {
  enabled: boolean;
  disabled?: boolean;
  busy?: boolean;
  label: string;
  onToggle: (enabled: boolean) => void;
}

interface SkillCardProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children'> {
  name: string;
  subtitleSlug?: string;
  description?: string;
  category?: SkillCategoryId;
  rank?: number;
  sourceLabel?: string;
  usageBadge?: string;
  ariaLabel?: string;
  iconKind?: 'skill' | 'market';
  layout?: SkillsDisplayMode;
  level?: 'user' | 'project';
  shadowed?: boolean;
  builtin?: boolean;
  globallyDisabled?: boolean;
  action?: SkillCardAction;
  toggle?: SkillCardToggle;
  onTrySkill?: () => void;
  trying?: boolean;
  onOpenDetails: () => void;
}

const SkillCard: React.FC<SkillCardProps> = ({
  name,
  description,
  category,
  rank,
  usageBadge,
  ariaLabel,
  iconKind = 'skill',
  layout = 'grid',
  level,
  shadowed,
  builtin,
  globallyDisabled,
  action,
  toggle,
  onTrySkill,
  trying = false,
  onOpenDetails,
  className,
  ...rootProps
}) => {
  const { t } = useI18n('scenes/skills');
  const descText = description?.trim() || t('market.item.noDescription');
  const isFloatPinned = Boolean(action || (toggle && !toggle.enabled));

  return (
    <div
      {...rootProps}
      className={[
        'skills-card',
        layout === 'list' && 'skills-card--list',
        shadowed && 'is-shadowed',
        globallyDisabled && 'is-globally-disabled',
        className,
      ].filter(Boolean).join(' ')}
      role="listitem"
      data-openbitfun-reading-surface="self"
      data-openbitfun-component="skill-card"
      data-openbitfun-part="root"
      data-openbitfun-variant={iconKind}
      data-openbitfun-level={level}
      data-skill-category={category}
      data-openbitfun-state={[shadowed && 'shadowed', builtin && 'builtin'].filter(Boolean).join(' ') || undefined}
      data-overflow-trigger
    >
      <button
        type="button"
        className="skills-card__open"
        aria-label={ariaLabel ?? name}
        onClick={onOpenDetails}
        data-openbitfun-component="skill-card"
        data-openbitfun-part="open"
      />

      <div className="skills-card__body" data-openbitfun-component="skill-card" data-openbitfun-part="body">
        <div className="skills-card__title-row" data-openbitfun-component="skill-card" data-openbitfun-part="titleRow">
          {typeof rank === 'number' && rank > 0 ? (
            <span
              className={`skills-card__rank skills-card__rank--${getInstalledRankTone(rank)}`}
              data-testid="skill-card-rank"
            >
              #{rank}
            </span>
          ) : null}
          <span
            className="skills-card__name"
            data-testid="skill-list-item-title"
            data-openbitfun-component="skill-card"
            data-openbitfun-part="name"
          >
            <OverflowText behavior="marquee" title="">{name}</OverflowText>
          </span>
          {usageBadge ? (
            <span className="skills-card__usage-badge">{usageBadge}</span>
          ) : null}
          {globallyDisabled ? (
            <span className="skills-card__status-tag skills-card__status-tag--disabled">
              {t('shelf.disabledBadge')}
            </span>
          ) : null}
          {shadowed ? (
            <span className="skills-card__status-tag skills-card__status-tag--shadowed">
              {t('list.item.shadowed')}
            </span>
          ) : null}
        </div>

        <OverflowText
          as="p"
          lines={layout === 'list' ? 1 : 2}
          className="skills-card__desc"
          data-testid="skill-list-item-description"
          data-openbitfun-component="skill-card"
          data-openbitfun-part="description"
        >
          {descText}
        </OverflowText>
      </div>

      <div
        className={`skills-card__float-actions${isFloatPinned ? ' is-pinned' : ''}`}
        data-openbitfun-component="skill-card"
        data-openbitfun-part="actions"
        onClick={(event) => event.stopPropagation()}
      >
        {action ? (
          <IconButton
            size="xs"
            variant="quiet"
            onClick={(event) => {
              event.stopPropagation();
              action.onClick();
            }}
            aria-label={action.label}
            title={action.title ?? action.label}
            disabled={action.disabled}
            loading={action.loading}
            icon={action.icon}
            data-testid="skills-card-action"
            data-skill-action="download"
            data-openbitfun-component="skill-card"
            data-openbitfun-part="action"
          />
        ) : (
          <>
            {onTrySkill && !globallyDisabled ? (
              <button
                type="button"
                className="skills-card__float-btn skills-card__try-btn"
                disabled={trying}
                title={t('shelf.quickTry')}
                aria-label={t('shelf.quickTry')}
                onClick={(event) => {
                  event.stopPropagation();
                  onTrySkill();
                }}
                data-openbitfun-component="skill-card"
                data-openbitfun-part="action"
              >
                <Icon glyph={ArrowUpRight} size="2xs" />
              </button>
            ) : null}

            {toggle ? (
              <div className={`skills-card__toggle${!toggle.enabled ? ' is-pinned' : ''}`}>
                <Switch
                  checked={toggle.enabled}
                  disabled={toggle.disabled}
                  aria-busy={toggle.busy || undefined}
                  aria-label={toggle.label}
                  onChange={(event) => {
                    event.stopPropagation();
                    toggle.onToggle(event.target.checked);
                  }}
                />
              </div>
            ) : null}

            <button
              type="button"
              className="skills-card__float-btn"
              tabIndex={-1}
              title={t('list.item.detail')}
              aria-label={t('list.item.detail')}
              onClick={(event) => {
                event.stopPropagation();
                onOpenDetails();
              }}
              data-openbitfun-component="skill-card"
              data-openbitfun-part="action"
            >
              <Icon name="arrow-right" size="2xs" />
            </button>
          </>
        )}
      </div>
    </div>
  );
};

export default SkillCard;
