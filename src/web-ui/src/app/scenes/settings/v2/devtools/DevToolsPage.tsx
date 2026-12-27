import { Code2, FolderGit2, Terminal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { labels } from '../../catalog/labels';
import EditorSettingsPage from '../../pages/development/EditorSettingsPage';
import TerminalSettingsPage from '../../pages/development/TerminalSettingsPage';
import { settingsCopy } from '../../pages/shared/settingsCopy';
import { useSettingsStore } from '../../settingsStore';
import type { SettingsPageProps } from '../../settingsTypes';
import { openHome, useRoute } from '../navigation';
import { SettingsDrillRow, SettingsPageHeader, SettingsRowGroup, SettingsSubPage } from '../primitives';
import WorkspaceSettingsEntry from '../workspace/WorkspaceSettingsEntry';

const DEVTOOLS_TRIGGERS: Readonly<Record<string, string>> = {
  editor: 'devtools.editor',
  terminal: 'devtools.terminal',
  workspace: 'devtools.workspace',
};

/** Developer Tools v2: clean hub with drill-in sub-pages for Editor, Terminal and Workspace. */
export default function DevToolsPage(props: SettingsPageProps) {
  const { i18n } = useTranslation('settings');
  const navLabels = labels(i18n?.language);
  const route = useRoute();
  const s = (en: string, cn: string, tw: string) => settingsCopy(i18n?.language, en, cn, tw);
  const editorTitle = s('Editor', '编辑器', '編輯器');
  const terminalTitle = s('Terminal', '终端', '終端機');
  const workspaceTitle = s('Workspace & Git', '工作区与 Git', '工作區與 Git');
  const activeSubPage = route.subPage && route.subPage in DEVTOOLS_TRIGGERS ? route.subPage : undefined;

  if (activeSubPage === 'editor') {
    return (
      <SettingsSubPage parent={navLabels.devtools} onBack={() => openHome('devtools', 'devtools.editor')}>
        <div className="sv-sheet" data-settings-v2-subpage="editor" data-openbitfun-scene="settings" data-openbitfun-part="content">
          <SettingsPageHeader title={editorTitle} />
          <div className="sv-embedded">
            <EditorSettingsPage embedded />
          </div>
        </div>
      </SettingsSubPage>
    );
  }

  if (activeSubPage === 'terminal') {
    return (
      <SettingsSubPage parent={navLabels.devtools} onBack={() => openHome('devtools', 'devtools.terminal')}>
        <div className="sv-sheet" data-settings-v2-subpage="terminal" data-openbitfun-scene="settings" data-openbitfun-part="content">
          <SettingsPageHeader title={terminalTitle} />
          <div className="sv-embedded">
            <TerminalSettingsPage embedded />
          </div>
        </div>
      </SettingsSubPage>
    );
  }

  if (activeSubPage === 'workspace') {
    return (
      <SettingsSubPage parent={navLabels.devtools} onBack={() => openHome('devtools', 'devtools.workspace')}>
        <WorkspaceSettingsEntry {...props} />
      </SettingsSubPage>
    );
  }

  return (
    <div className="sv-sheet" data-settings-v2-page="devtools" data-testid="devtools-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={navLabels.devtools} />
      <SettingsRowGroup>
        <SettingsDrillRow
          id="devtools.editor"
          title={editorTitle}
          summary={s('Font, wrap, minimap and editor behavior', '字体、换行、缩略图与编辑行为', '字型、換行、縮圖與編輯行為')}
          icon={<Code2 size={16} aria-hidden="true" />}
          onClick={() => useSettingsStore.getState().openDestination(
            { pageId: 'development.editor' },
            getInteractionMotion(),
            { subPage: 'editor', rowId: 'devtools.editor' },
          )}
        />
        <SettingsDrillRow
          id="devtools.terminal"
          title={terminalTitle}
          summary={s('Default shell, cursor, font and scrollback buffer', '默认 Shell、光标、字体与回滚缓冲', '預設 Shell、游標、字型與捲動緩衝')}
          icon={<Terminal size={16} aria-hidden="true" />}
          onClick={() => useSettingsStore.getState().openDestination(
            { pageId: 'development.terminal' },
            getInteractionMotion(),
            { subPage: 'terminal', rowId: 'devtools.terminal' },
          )}
        />
        <SettingsDrillRow
          id="devtools.workspace"
          title={workspaceTitle}
          summary={s('Project rules, Git worktrees and workspace search', '项目规则、Git 工作树与工作区搜索', '專案規則、Git 工作樹與工作區搜尋')}
          icon={<FolderGit2 size={16} aria-hidden="true" />}
          onClick={() => useSettingsStore.getState().openDestination(
            { pageId: 'development.workspace' },
            getInteractionMotion(),
            { subPage: 'workspace', rowId: 'devtools.workspace' },
          )}
        />
      </SettingsRowGroup>
    </div>
  );
}
