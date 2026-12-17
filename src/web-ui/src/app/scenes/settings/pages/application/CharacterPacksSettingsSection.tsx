import React, { useState } from 'react';
import { Button, Select, type SelectOption } from '@openbitfun/ui';
import { Trash2, Upload } from 'lucide-react';
import { ConfigPageRow, ConfigPageSection } from '@/infrastructure/config/components/common';
import {
  characterPackService,
  useCharacterPacks,
} from '@/infrastructure/config/services/CharacterPackService';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { SceneGraphCharacter, type CharacterPackDescriptor } from '@/shared/character-engine';
import { notificationService } from '@/shared/notification-system';
import './CharacterPacksSettingsSection.scss';

function normalizeSelect(value: string | number | (string | number)[]): string {
  if (Array.isArray(value)) return value[0] !== undefined ? String(value[0]) : '';
  return String(value ?? '');
}

const PREVIEW_INDICES = [0, 1, 2, 3];

export const CharacterPacksSettingsSection: React.FC = () => {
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
        notificationService.success(`已导入角色体系：${imported.displayName}（${imported.characterCount} 个角色）`);
      }
    } catch (error) {
      notificationService.error(error instanceof Error ? error.message : '导入角色包失败');
    } finally {
      setImporting(false);
    }
  };

  const handleDelete = async (pack: CharacterPackDescriptor) => {
    if (deletingId) return;
    setDeletingId(pack.id);
    try {
      await characterPackService.deleteUserPack(pack);
      notificationService.success(`已移除角色体系：${pack.displayName}`);
    } catch (error) {
      notificationService.error(error instanceof Error ? error.message : '移除角色包失败');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <ConfigPageSection
      title="角色体系"
      description="助手头像与子智能体卡片各自独立选择角色体系，体系内任意角色可自由选用并允许重复。"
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
          导入角色包 (.zip)
        </Button>
      ) : null}
    >
      <ConfigPageRow
        label="助手默认角色体系"
        description="新建或未单独指定头像的助手将默认使用此体系"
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
        label="子智能体默认角色体系"
        description="子智能体卡片与聊天流子智能体头像默认使用此体系（单张卡片仍可随时单独换角）"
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
                  {pack.source === 'builtin' ? '内置' : '已导入'}
                </span>
                <span className="character-packs-settings__count">{pack.characterCount} 角色</span>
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
                移除
              </Button>
            ) : null}
          </div>
        ))}
      </div>
    </ConfigPageSection>
  );
};

export default CharacterPacksSettingsSection;
