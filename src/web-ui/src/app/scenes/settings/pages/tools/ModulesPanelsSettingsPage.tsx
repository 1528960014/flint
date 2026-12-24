import { useId, useMemo, useState } from 'react';
import { Button, DialogBody, DialogClose, DialogHeader, DialogTitle, Icon, Sheet, Switch, Textarea } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { FlintPluginStorage } from '@/core/modules/pluginStorage';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { useSceneStore } from '@/app/stores/sceneStore';
import { ConfigPageSection } from '@/infrastructure/config/components/common';
import { SkillMarketSettings } from '@/infrastructure/config/components/SkillMarketSettings';
import { useNotification } from '@/shared/notification-system';
import { CHECKLIST_MODULE_ID, moduleRegistry, pluginSceneId, type FlintPluginModule } from '@/app/scenes/modules';
import { useFlintModules } from '@/app/scenes/useFlintModules';
import { installLocalPlugin, localPluginCatalogReadable } from '@/app/scenes/extensions/localPlugins';
import PluginPanel from '@/app/scenes/extensions/PluginPanel';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';
import { SettingsPage } from '../shared/SettingsPage';
import './ModulesPanelsSettingsPage.scss';

function DrawerPluginPanel({ plugin }: { plugin: Readonly<FlintPluginModule> }) {
  const storage = useMemo(() => new FlintPluginStorage(plugin.id), [plugin.id]);
  return <PluginPanel plugin={plugin} storage={storage} />;
}

export function ModulesPanelsSection() {
  const { t } = useI18n('common');
  const { t: tSettings } = useTranslation('settings');
  const modulesAnchor = useSettingsSectionAnchor('modules');
  const notification = useNotification();
  const modules = useFlintModules();
  const [drawer, setDrawer] = useState<string>();
  const [source, setSource] = useState('');
  const [error, setError] = useState('');
  const importId = useId();

  const optionalModules = useMemo(
    () => modules.filter(({ definition }) => (
      !definition.required && definition.id !== CHECKLIST_MODULE_ID
    )),
    [modules],
  );

  const drawerEntry = optionalModules.find(entry => entry.enabled && entry.definition.id === drawer);
  const placementLabel = {
    rail: t('modules.rail'),
    'workbench-tab': t('modules.workbenchTab'),
    drawer: t('modules.drawer'),
  };

  return (
    <>
      <div
        id={modulesAnchor}
        className="flint-modules-settings"
        data-openbitfun-component="modules-panels-settings"
        data-openbitfun-part="root"
        data-testid="settings-modules-panels-page"
      >
        {error && <p className="flint-modules-settings__error" role="alert">{error}</p>}

        <ConfigPageSection
          title={tSettings('modulesExtra.skillMarketTitle', { defaultValue: 'Skill 市场源' })}
          description={tSettings('modulesExtra.skillMarketDesc', { defaultValue: '统一管理技能市场索引与私有仓库访问令牌' })}
        >
          <SkillMarketSettings onSaved={() => notification.success(tSettings('modulesExtra.skillMarketSaved', { defaultValue: 'Skill 市场源已保存' }))} />
        </ConfigPageSection>

        <section className="flint-modules-settings__section">
          <div className="flint-modules-settings__section-header">
            <h2>{t('modules.optionalModulesTitle')}</h2>
            <p>{t('modules.optionalModulesDescription')}</p>
          </div>
          {optionalModules.length === 0 ? (
            <div className="flint-modules-settings__empty" data-testid="settings-modules-empty">
              {t('modules.noOptionalModules')}
            </div>
          ) : (
            <ul className="flint-modules-settings__list">
              {optionalModules.map(({ definition, enabled }) => {
                const name = definition.labelKey ? t(definition.labelKey) : definition.label;
                return (
                  <li key={definition.id} className="flint-modules-settings__item" data-testid={`settings-module-item-${definition.id}`}>
                    <span className="flint-modules-settings__item-icon" aria-hidden="true">
                      <Icon name={definition.icon} size="md" />
                    </span>
                    <div className="flint-modules-settings__item-meta">
                      <strong>{name}</strong>
                      <span>{placementLabel[definition.placement]}</span>
                    </div>
                    <div className="flint-modules-settings__item-actions">
                      {definition.kind === 'plugin' && enabled && (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            if (definition.placement === 'drawer') {
                              setDrawer(definition.id);
                            } else {
                              useSceneStore.getState().openScene(pluginSceneId(definition.id));
                            }
                          }}
                        >
                          {definition.placement === 'drawer' ? t('modules.openDrawer') : t('modules.openWorkbench')}
                        </Button>
                      )}
                      <Switch
                        aria-label={t('modules.enable', { name })}
                        checked={enabled}
                        onCheckedChange={next => {
                          if (moduleRegistry.setEnabled(definition.id, next) !== 'ok') {
                            setError(t('modules.storageError'));
                          } else {
                            setError('');
                          }
                          if (!next && drawer === definition.id) setDrawer(undefined);
                        }}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="flint-modules-settings__section">
          <div className="flint-modules-settings__section-header">
            <h2>{t('modules.importTitle')}</h2>
            <p>{t('modules.importDescription')}</p>
          </div>
          {!localPluginCatalogReadable && (
            <p className="flint-modules-settings__error" role="alert">{t('modules.importStorage')}</p>
          )}
          <form
            className="flint-modules-settings__import-form"
            onSubmit={event => {
              event.preventDefault();
              const result = installLocalPlugin(source);
              if (result === 'ok') {
                setSource('');
                setError('');
              } else {
                const messages = {
                  invalid: t('modules.importInvalid'),
                  duplicate: t('modules.importDuplicate'),
                  limit: t('modules.importLimit'),
                  storage: t('modules.importStorage'),
                };
                setError(messages[result]);
              }
            }}
          >
            <label htmlFor={importId} className="flint-modules-settings__label">
              {t('modules.importJson')}
            </label>
            <Textarea
              id={importId}
              rows={5}
              maxLength={65_536}
              value={source}
              onChange={event => setSource(event.currentTarget.value)}
            />
            <div className="flint-modules-settings__import-actions">
              <Button
                type="submit"
                size="sm"
                variant="primary"
                disabled={!source.trim() || !localPluginCatalogReadable}
                data-testid="settings-modules-import-btn"
              >
                {t('modules.importAction')}
              </Button>
            </div>
          </form>
        </section>
      </div>

      {drawerEntry?.definition.kind === 'plugin' && (
        <Sheet
          open
          placement="right"
          size="md"
          portalTarget={getAppearanceOverlayHost()}
          onOpenChange={() => setDrawer(undefined)}
        >
          <DialogHeader>
            <DialogTitle>{drawerEntry.definition.labelKey ? t(drawerEntry.definition.labelKey) : drawerEntry.definition.label}</DialogTitle>
            <DialogClose aria-label={t('modules.close')} />
          </DialogHeader>
          <DialogBody>
            <DrawerPluginPanel key={drawerEntry.definition.id} plugin={drawerEntry.definition} />
          </DialogBody>
        </Sheet>
      )}
    </>
  );
}

export default function ModulesPanelsSettingsPage() {
  return (
    <SettingsPage pageId="tools.mcp">
      <ModulesPanelsSection />
    </SettingsPage>
  );
}
