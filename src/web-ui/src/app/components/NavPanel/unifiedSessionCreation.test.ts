import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function source(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
}

describe('unified project session creation', () => {
  it('shows a pending new-session button instead of silently swallowing clicks', () => {
    const workspaceItem = source('./sections/workspaces/WorkspaceItem.tsx');
    expect(workspaceItem).not.toContain('creatingSessionRef');
    expect(workspaceItem).toContain('const [creatingSession, setCreatingSession] = useState(false);');
    const buttons = workspaceItem.split('data-testid="nav-workspace-new-session-btn"');
    expect(buttons).toHaveLength(3);
    for (const before of buttons.slice(0, 2)) {
      const button = before.slice(before.lastIndexOf('<button'));
      expect(button).toContain('disabled={creatingSession}');
      expect(button).toContain('aria-busy={creatingSession || undefined}');
      expect(button).toContain("showCreatingSessionIndicator ? ' is-pending' : ''");
    }
    for (const after of buttons.slice(1)) {
      expect(after.slice(0, after.indexOf('</button>'))).toContain('<Spinner size="xs" />');
    }
  });

  it('keeps New Session in workspace actions and the session scene as the only chat surface', () => {
    const mainNav = source('./MainNav.tsx');
    const workspaceBody = source('../../layout/WorkspaceBody.tsx');
    const appLayout = source('../../layout/AppLayout.tsx');
    const workspaceItem = source('./sections/workspaces/WorkspaceItem.tsx');
    const utilityRowIndex = mainNav.indexOf('data-openbitfun-part="utilityRow"');
    const sectionsIndex = mainNav.indexOf('data-testid="nav-sections"');
    const assistantsSectionIndex = mainNav.indexOf('data-openbitfun-section="assistants"');
    const assistantActionsStart = workspaceItem.indexOf('className="openbitfun-nav-panel__assistant-item-menu"');
    const assistantActionsEnd = workspaceItem.indexOf('{menuOpen && createOverlayPortal(', assistantActionsStart);
    const projectActionsStart = workspaceItem.indexOf('className="openbitfun-nav-panel__workspace-item-actions"');
    const projectActionsEnd = workspaceItem.indexOf('{menuOpen && createOverlayPortal(', projectActionsStart);
    const actionStrips = [
      { source: workspaceItem.slice(assistantActionsStart, assistantActionsEnd), middleAction: 'nav-assistant-history-btn' },
      { source: workspaceItem.slice(projectActionsStart, projectActionsEnd), middleAction: 'nav-workspace-project-resources-btn' },
    ];

    expect(utilityRowIndex).toBeGreaterThan(-1);
    expect(sectionsIndex).toBeGreaterThan(utilityRowIndex);
    // M7B sidebar IA: the unified sessions section split into assistants + projects.
    expect(assistantsSectionIndex).toBeGreaterThan(utilityRowIndex);
    expect(mainNav).not.toContain('data-testid="nav-new-session-btn"');
    // M8A: the standalone "+ New Session" row above the search pill is gone;
    // creation lives in the assistants/projects "+" actions.
    expect(mainNav).not.toContain('data-testid="nav-new-session-trigger"');
    expect(mainNav).toContain('data-testid="nav-search-trigger"');
    expect(workspaceItem.match(/data-testid="nav-workspace-new-session-btn"/g)).toHaveLength(2);
    for (const { source: actionStrip, middleAction } of actionStrips) {
      const newSessionIndex = actionStrip.indexOf('data-testid="nav-workspace-new-session-btn"');
      const middleActionIndex = actionStrip.indexOf(`data-testid="${middleAction}"`);
      const moreIndex = actionStrip.indexOf('data-testid="nav-workspace-menu-btn"');
      expect(moreIndex).toBeGreaterThan(-1);
      expect(middleActionIndex).toBeGreaterThan(moreIndex);
      expect(newSessionIndex).toBeGreaterThan(middleActionIndex);
    }
    // M3A removed the floating mini-chat dock; the workbench session scene is the only chat surface.
    expect(appLayout).not.toContain('FloatingMiniChat');
    expect(mainNav).not.toContain('nav-new-code-session-btn');
    expect(mainNav).not.toContain('nav-new-cowork-session-btn');
    expect(workspaceItem).not.toContain('data-testid="nav-workspace-menu-create-session"');
    expect(workspaceItem.match(/onClick=\{handleOpenFiles\}\s+data-testid="nav-workspace-menu-open-directory"/g)).toHaveLength(2);
  });

  it('projects projects and assistants through one grouped session region', () => {
    const mainNav = source('./MainNav.tsx');
    const footerActions = source('./components/PersistentFooterActions.tsx');
    const workspaceList = source('./sections/workspaces/WorkspaceListSection.tsx');
    const projection = source('./sessionNavigationProjection.ts');

    expect(mainNav).not.toContain('data-testid="nav-smart-members-btn"');
    expect(mainNav).not.toContain('data-testid="nav-long-term-tracking-btn"');
    const pinnedNav = source('./components/PinnedNavigationItems.tsx');
    expect(mainNav).toContain('<PinnedNavigationItems');
    expect(pinnedNav).toContain('data-testid="nav-todos-btn"');
    expect(footerActions).not.toContain('data-testid="nav-todos-btn"');
    expect(pinnedNav).toContain('data-openbitfun-part="todoEntry"');
    expect(source('../../navigation/sidebarContributions.ts')).toContain("'todos', 'surface.todos.open'");
    expect(mainNav).not.toContain("new Set(['sessions'])");
    // M7B sidebar IA: one session region split into assistants + projects sections.
    expect(mainNav).toContain('label={t(\'nav.items.assistants\')}');
    expect(mainNav).toContain('label={t(\'nav.items.projects\')}');
    expect(mainNav).toContain('<WorkspaceListSection variant="assistants" scrollRootRef={sectionsScrollRef} />');
    // One device-projected region; it is grouped by device when other hosts are online.
    expect(mainNav.match(/<DeviceWorkspaceSections\b[^>]*\/>/g) ?? []).toHaveLength(1);
    const deviceSections = source('./sections/devices/DeviceWorkspaceSections.tsx');
    const sessionLists = deviceSections.match(/<WorkspaceListSection\b[^>]*\/>/g) ?? [];
    expect(sessionLists.length).toBeGreaterThan(0);
    for (const list of sessionLists) expect(list).toMatch(/\svariant=\{variant\}/);
    expect(workspaceList).toContain('variant: SessionNavigationScope');
    expect(workspaceList).toContain("variant === 'all'");
    expect(workspaceList).toContain('openedWorkspacesList');
    expect(workspaceList).toContain('projectWorkspaceBackedSessionGroups');
    expect(projection).toContain("export type SessionNavigationScope = 'all' | 'assistants' | 'projects'");
    expect(projection).toContain("WorkspaceBackedSessionGroupKind = 'assistant' | 'project'");
  });

  it('keeps Home before customizable pins and retains External Import in More', () => {
    const mainNav = source('./MainNav.tsx');
    const footerActions = source('./components/PersistentFooterActions.tsx');
    const overviewIndex = mainNav.indexOf('data-testid="nav-personal-overview"');
    const taskBoardIndex = mainNav.indexOf('<PinnedNavigationItems');
    const assistantsIndex = mainNav.indexOf('data-openbitfun-section="assistants"');

    expect(overviewIndex).toBeGreaterThanOrEqual(0);
    expect(taskBoardIndex).toBeGreaterThan(overviewIndex);
    expect(mainNav).not.toContain('data-testid="nav-assistant-manager"');
    expect(mainNav).not.toContain('data-testid="agent-tab"');
    expect(assistantsIndex).toBeGreaterThan(taskBoardIndex);
    expect(mainNav).not.toContain('<MiniAppEntry');
    expect(mainNav).not.toContain('data-testid="skill-tab"');
    expect(mainNav).not.toContain('data-testid="agent-skill-entry"');
    // M7B promotes core products to first-class pins (Objective 3).
    expect(source('../../navigation/sidebarPreferences.ts')).toContain("'builtin.agents'");
    expect(source('../../navigation/sidebarPreferences.ts')).toContain("'builtin.miniapps'");
    expect(source('../../navigation/sidebarPreferences.ts')).toContain("'builtin.skills.installed'");
    expect(source('../../navigation/sidebarPreferences.ts')).toContain("'builtin.todos'");
    expect(mainNav).not.toContain('data-testid="nav-bottom-bar"');
    expect(mainNav).not.toContain('className="openbitfun-nav-panel__top-action-expand"');
    expect(mainNav).not.toContain('data-testid="ecosystem-compatibility-tab"');
    expect(footerActions).not.toContain('data-testid="ecosystem-compatibility-tab"');
    expect(footerActions).not.toContain("activateProductAction('surface.ecosystemCompatibility.open')");
    expect(footerActions).not.toContain("activateProductAction('settings.external-sources.open')");
  });

  it('keeps the settings gear and its utility menu independently of About', () => {
    const footerActions = source('./components/PersistentFooterActions.tsx');
    const floatingIndex = footerActions.indexOf('data-testid="nav-settings-floating-item"');
    const notificationIndex = footerActions.indexOf('<NotificationButton menuItem');
    const openSettingsIndex = footerActions.indexOf('data-testid="nav-settings-open-item"');
    const aboutIndex = footerActions.indexOf('data-testid="nav-settings-about-item"');

    expect(footerActions).toContain('data-testid="nav-footer-settings-item"');
    expect(footerActions).toContain('icon={<Icon name="gear" size="sm" aria-hidden="true" />}');
    expect(footerActions).toMatch(/className="openbitfun-nav-panel__footer-right">\s*<div className="openbitfun-nav-panel__footer-menu-wrap">/);
    expect(footerActions).toMatch(
      /leading=\{<Icon name=\{settingsModule\.icon\} size="sm" aria-hidden="true" \/>\}[\s\S]*?data-testid="nav-settings-open-item"/,
    );
    expect(footerActions).toContain('data-testid="nav-settings-menu"');
    expect(footerActions).not.toContain('UpdateMenuItems');
    expect(footerActions).not.toContain('UpdateDownloadIndicator');
    expect(footerActions).not.toContain('UpdateIndicator');
    expect(footerActions).not.toContain('openbitfun-update-indicator-anchor');
    expect(floatingIndex).toBeGreaterThan(-1);
    expect(notificationIndex).toBeGreaterThan(floatingIndex);
    expect(openSettingsIndex).toBeGreaterThan(notificationIndex);
    expect(aboutIndex).toBeGreaterThan(openSettingsIndex);
    expect(footerActions.slice(footerActions.indexOf('onClick={handleShowAbout}'), aboutIndex)).not.toContain('UpdateIndicator');
    expect(footerActions).not.toContain('GithubStarButton');
    expect(footerActions).not.toContain('nav-footer-github-star-btn');
    expect(footerActions).not.toContain('onMouseMove=');
    expect(footerActions).not.toContain('onFocusCapture=');
    expect(footerActions).not.toContain('data-testid="nav-footer-more-btn"');
  });

  it('keeps a single quiet add action per sidebar section header', () => {
    const mainNav = source('./MainNav.tsx');
    const groupingToggle = source('./components/WorkspaceSessionGroupingToggle.tsx');
    const filterMenu = source('./components/WorkspaceSessionFilterMenu.tsx');

    // M7B sidebar IA de-clutter: section headers carry exactly one quiet action.
    expect(mainNav.match(/data-testid="nav-assistant-add-btn"/g)).toHaveLength(1);
    expect(mainNav.match(/data-testid="nav-workspace-add-btn"/g)).toHaveLength(1);
    expect(mainNav).not.toContain('<WorkspaceSessionGroupingToggle />');
    expect(mainNav).not.toContain('<WorkspaceSessionFilterMenu />');
    expect(groupingToggle).toContain('data-testid="nav-workspace-session-view-toggle"');
    expect(groupingToggle).toContain('const ViewIcon = isAll ? List : ListTree');
    expect(groupingToggle).toContain('data-session-view-icon={grouping}');
    expect(groupingToggle).toContain('getNextWorkspaceSessionGrouping(grouping)');
    expect(groupingToggle).not.toContain('VIEW_OPTIONS');
    expect(groupingToggle).not.toContain('nav-session-view-all');
    expect(groupingToggle).not.toContain('nav-session-view-grouped');
    expect(filterMenu).toContain('data-testid="nav-session-filter-btn"');
    expect(filterMenu).toContain("type Submenu = 'ordering' | 'show'");
    expect(filterMenu).not.toContain("row('grouping'");
    expect(filterMenu).toContain("{row('status'");
    expect(filterMenu).toContain("{row('environment'");
    expect(filterMenu).toContain("{row('source'");
    expect(filterMenu).toContain("t('nav.sessions.viewMenu.collapseAll')");
    expect(filterMenu).toContain("t('nav.sessions.viewMenu.markAllRead')");
  });

  it('keeps global utilities outside the scroll root and docks one session filter header', () => {
    const mainNav = source('./MainNav.tsx');
    const navPanel = source('./NavPanel.tsx');
    const sectionHeader = source('./components/SectionHeader.tsx');
    const stickyHeader = source('./components/StickySectionHeader.tsx');
    const navStyles = source('./NavPanel.scss');
    const brandHeaderIndex = mainNav.indexOf('data-openbitfun-part="brandHeader"');
    const sectionsIndex = mainNav.indexOf('data-testid="nav-sections"');
    const contentIndex = navPanel.indexOf('data-openbitfun-part="content"');
    const persistentFooterIndex = navPanel.indexOf('<PersistentFooterActions />');

    expect(brandHeaderIndex).toBeGreaterThan(-1);
    expect(sectionsIndex).toBeGreaterThan(brandHeaderIndex);
    expect(contentIndex).toBeGreaterThan(-1);
    expect(persistentFooterIndex).toBeGreaterThan(contentIndex);
    expect(mainNav).toContain('<NavigationPanelBody className="openbitfun-nav-panel__sections" ref={sectionsScrollRef} scrollbarVisibility="hidden">');
    expect(mainNav).toContain('<StickySectionHeader scrollRootRef={sectionsScrollRef} contentRef={sessionContentRef}>');
    expect(mainNav).not.toContain('expandedSections');
    expect(mainNav).not.toContain('toggleSection');
    expect(mainNav).not.toContain('openbitfun-nav-panel__collapsible');
    expect(sectionHeader).not.toContain('openbitfun-nav-panel__section-header--interactive');
    expect(sectionHeader).not.toContain('aria-expanded');
    expect(stickyHeader).toContain('new IntersectionObserver');
    expect(stickyHeader).toContain('root: scrollRoot');
    expect(stickyHeader).toContain('{children}');
    expect(stickyHeader).toContain('data-testid="nav-sessions-sticky-header"');
    expect(stickyHeader).toContain('data-openbitfun-state={isStuck ? \'stuck\' : undefined}');
    expect(navStyles).toContain('&__sticky-section-header');
    expect(navStyles).toContain('position: sticky;');
    expect(navStyles).toContain('top: 0;');
  });

  it('projects the same session model as mixed groups or one flat list', () => {
    const workspaceList = source('./sections/workspaces/WorkspaceListSection.tsx');
    const projection = source('./sessionNavigationProjection.ts');
    const sessionsSection = source('./sections/sessions/SessionsSection.tsx');
    const archivedMetadata = source('./sections/sessions/useArchivedSessionMetadata.ts');

    expect(workspaceList).toContain("grouping === 'all'");
    expect(workspaceList).toContain('data-session-group-kind={group.kind}');
    expect(projection).toContain("workspace.workspaceKind === 'assistant'");
    expect(workspaceList).toContain('workspaceScopes={workspaceScopes}');
    expect(workspaceList).toContain('layout="flat"');
    expect(sessionsSection).toContain("'sessions_nav_all_grouping'");
    expect(sessionsSection).toContain('Promise.allSettled(workspaceScopes.map');
    expect(sessionsSection).toContain('matchesWorkspaceSessionView(');
    expect(sessionsSection).toContain('const archivedCatalog = useArchivedSessionMetadata({');
    expect(archivedMetadata).toContain('flowChatStore.loadArchivedSessionMetadata(');
    expect(sessionsSection).toContain("layout === 'flat' ? ' is-flat-workspace-view'");
    expect(sessionsSection).toContain("const isAggregateList = layout === 'flat'");
    expect(sessionsSection).toContain('const showAllWithoutLimit = isAggregateList && !limitFlatRows');
    // One toggle adds rows step by step; there is no separate load-more row.
    expect(sessionsSection).not.toContain('nav-session-list-load-more');
    expect(sessionsSection).toContain('!showAllWithoutLimit && expandToggleState.shouldRender');
    expect(sessionsSection).toContain('openbitfun-nav-panel__inline-item-workspace-name');
  });

  it('keeps workspace and floating menus free of Code/Cowork creation choices', () => {
    const workspaceItem = source('./sections/workspaces/WorkspaceItem.tsx');
    const sessionMenu = source('../../../flow_chat/components/session-menu/SessionMenu.tsx');

    expect(workspaceItem.match(/data-testid="nav-workspace-new-session-btn"/g)).toHaveLength(2);
    expect(workspaceItem).not.toContain('nav-workspace-menu-create-code-session');
    expect(workspaceItem).not.toContain('nav-workspace-menu-create-cowork-session');
    expect(workspaceItem).not.toContain('WorkspaceSessionSourceFilter');
    expect(sessionMenu).toContain("new CustomEvent('toolbar-create-session')");
    expect(sessionMenu).toContain("t('toolCards.toolbar.newSessionItem')");
    expect(sessionMenu).not.toContain("createSession('cowork')");
  });

  it('does not reintroduce Code/Cowork through project session titles or management icons', () => {
    const sessionsSection = source('./sections/sessions/SessionsSection.tsx');
    const batchModal = source('./sections/workspaces/WorkspaceSessionBatchModal.tsx');

    expect(sessionsSection).not.toContain("t('nav.sessions.newCoworkSession')");
    expect(sessionsSection).not.toContain("t('nav.sessions.newCodeSession')");
    expect(batchModal).toContain("type SessionPresentation = 'project' | 'assistant'");
    expect(batchModal).not.toContain("type SessionMode = 'code' | 'cowork' | 'claw'");
  });
});
