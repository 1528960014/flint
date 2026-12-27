import React, { useState } from 'react';
import { Button, Select, type SelectOption } from '@openbitfun/ui';
import { Trash2, Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ConfigPageRow, ConfigPageSection } from '@/infrastructure/config/components/common';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import {
  characterPackService,
  useCharacterPacks,
} from '@/infrastructure/config/services/CharacterPackService';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { SceneGraphCharacter, type CharacterPackDescriptor } from '@/shared/character-engine';
import { notificationService } from '@/shared/notification-system';
import { settingsCopy } from '../shared/settingsCopy';
import './CharacterPacksSettingsSection.scss';

function normalizeSelect(value: string | number | (string | number)[]): string {
  if (Array.isArray(value)) return value[0] !== undefined ? String(value[0]) : '';
  return String(value ?? '');
}

const PREVIEW_INDICES = [0, 1, 2, 3];

export const CharacterPacksSettingsSection: React.FC = () => {
  const { i18n } = useTranslation('settings');
  const s = (en: string, cn: string, tw: string) => settingsCopy(i18n?.language, en, cn, tw);
  const { packs, assistantPackId, subagentPackId } = useCharacterPacks();
  const [importing, setImporting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const packOptions: SelectOption[] = packs.map((pack) => ({
    value: pack.id,
    label: `${pack.displayName} (${pack.characterCount})`,
  }));

  const handleImport = async () => {
    if (importing) return;
    setImporting(true);
    try {
      const imported = await characterPackService.pickAndImportPack();
      if (imported) {
        notificationService.success(
          s(
            `Imported character pack: ${imported.displayName} (${imported.characterCount} characters)`,
            `已导入角色体系：${imported.displayName}（${imported.characterCount} 个角色）`,
            `已匯入角色體系：${imported.displayName}（${imported.characterCount} 個角色）`,
          ),
        );
      }
    } catch (error) {
      notificationService.error(
        error instanceof Error ? error.message : s('Failed to import character pack', '导入角色包失败', '匯入角色包失敗'),
      );
    } finally {
      setImporting(false);
    }
  };

  const handleDelete = async (pack: CharacterPackDescriptor) => {
    if (deletingId) return;
    const confirmed = await confirmDanger(
      s('Remove character pack?', '移除角色体系？', '移除角色體系？'),
      s(
        `Remove "${pack.displayName}" from this device? Assistants using it will fall back to the default pack.`,
        `确定移除「${pack.displayName}」？使用该体系的助手将回退至默认体系。`,
        `確定移除「${pack.displayName}」？使用該體系的助理將回退至預設體系。`,
      ),
      { confirmText: s('Remove', '移除', '移除'), cancelText: s('Cancel', '取消', '取消') },
    );
    if (!confirmed) return;
    setDeletingId(pack.id);
    try {
      await characterPackService.deleteUserPack(pack);
      notificationService.success(
        s(`Removed character pack: ${pack.displayName}`, `已移除角色体系：${pack.displayName}`, `已移除角色體系：${pack.displayName}`),
      );
    } catch (error) {
      notificationService.error(
        error instanceof Error ? error.message : s('Failed to remove character pack', '移除角色包失败', '移除角色包失敗'),
      );
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <ConfigPageSection
      title={s('Character packs', '角色体系', '角色體系')}
      description={s(
        'Assistant avatars and subagent cards each select a character pack independently. Any character inside a pack can be reused.',
        '助手头像与子智能体卡片各自独立选择角色体系，体系内任意角色可自由选用并允许重复。',
        '助理頭像與子智慧體卡片各自獨立選擇角色體系，體系內任意角色可自由選用並允許重複。',
      )}
      extra={isDesktopRuntime() ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          leadingIcon={<Upload size={14} aria-hidden="true" />}
          loading={importing}
          disabled={importing}
          onClick={() => void handleImport()}
        >
          {s('Import pack (.zip)', '导入角色包 (.zip)', '匯入角色包 (.zip)')}
        </Button>
      ) : null}
    >
      <ConfigPageRow
        label={s('Default assistant pack', '助手默认角色体系', '助理預設角色體系')}
        description={s(
          'Used by new assistants or assistants without a custom avatar.',
          '新建或未单独指定头像的助手将默认使用此体系',
          '新建或未單獨指定頭像的助理將預設使用此體系',
        )}
      >
        <Select
          size="sm"
          value={assistantPackId}
          options={packOptions}
          onValueChange={(val) => {
            const next = normalizeSelect(val);
            if (next) void characterPackService.setAssistantPackId(next);
          }}
        />
      </ConfigPageRow>

      <ConfigPageRow
        label={s('Default subagent pack', '子智能体默认角色体系', '子智慧體預設角色體系')}
        description={s(
          'Used by subagent cards and flow-chat avatars (individual cards can still be customized).',
          '子智能体卡片与聊天流子智能体头像默认使用此体系（单张卡片仍可随时单独换角）',
          '子智慧體卡片與聊天流子智慧體頭像預設使用此體系（單張卡片仍可隨時單獨換角）',
        )}
      >
        <Select
          size="sm"
          value={subagentPackId}
          options={packOptions}
          onValueChange={(val) => {
            const next = normalizeSelect(val);
            if (next) void characterPackService.setSubagentPackId(next);
          }}
        />
      </ConfigPageRow>

      <div className="character-packs-settings__list" data-openbitfun-component="character-packs-settings" data-openbitfun-part="list" data-testid="character-packs-list">
        {packs.map((pack) => (
          <div key={pack.id} className="character-packs-settings__card" data-openbitfun-component="character-packs-settings" data-openbitfun-part="card">
            <div className="character-packs-settings__previews" data-openbitfun-component="character-packs-settings" data-openbitfun-part="previews" aria-hidden="true">
              {PREVIEW_INDICES.slice(0, Math.min(4, pack.characterCount)).map((idx) => (
                <span key={idx} className="character-packs-settings__preview-tile">
                  <SceneGraphCharacter
                    packId={pack.id}
                    characterIndex={idx}
                    state="idle"
                    animate={false}
                    size={28}
                    aria-hidden
                  />
                </span>
              ))}
            </div>
            <div className="character-packs-settings__meta" data-openbitfun-component="character-packs-settings" data-openbitfun-part="meta">
              <div className="character-packs-settings__title-row">
                <strong className="character-packs-settings__name">{pack.displayName}</strong>
                <span className="character-packs-settings__badge">
                  {pack.source === 'builtin' ? s('Built-in', '内置', '內建') : s('Imported', '已导入', '已匯入')}
                </span>
                <span className="character-packs-settings__count">
                  {s(`${pack.characterCount} chars`, `${pack.characterCount} 角色`, `${pack.characterCount} 角色`)}
                </span>
              </div>
              {pack.description ? (
                <p className="character-packs-settings__desc">{pack.description}</p>
              ) : null}
            </div>
            {pack.source === 'user' ? (
              <Button
                type="button"
                variant="quiet"
                size="sm"
                leadingIcon={<Trash2 size={13} aria-hidden="true" />}
                loading={deletingId === pack.id}
                disabled={deletingId !== null}
                onClick={() => void handleDelete(pack)}
              >
                {s('Remove', '移除', '移除')}
              </Button>
            ) : null}
          </div>
        ))}
      </div>
    </ConfigPageSection>
  );
};

export default CharacterPacksSettingsSection;
