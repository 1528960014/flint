import { settingsCopy } from '../../pages/shared/settingsCopy';

/** Tri-locale copy for the standalone Workspace Settings dialog and Wave 4 pages. */
export function workspaceCopy(language: string | undefined) {
  const s = (en: string, cn: string, tw: string) => settingsCopy(language, en, cn, tw);
  return {
    title: s('Workspace settings', '工作区设置', '工作區設定'),
    noWorkspaceTitle: s('No active workspace', '当前无活动工作区', '目前無使用中工作區'),
    noWorkspaceDesc: s('Open a folder or project workspace first to edit per-workspace encoding, Git, Worktree, MCP and Hooks settings.', '请先打开一个项目工作区，再配置工作区级编码、Git、Worktree、MCP 与 Hooks。', '請先開啟一個專案工作區，再設定工作區層級編碼、Git、Worktree、MCP 與 Hooks。'),
    openDialog: s('Open workspace settings', '打开工作区设置弹窗', '開啟工作區設定視窗'),
    tabGeneral: s('General', '常规', '一般'),
    tabGit: s('Git & Worktree', 'Git 与 Worktree', 'Git 與 Worktree'),
    tabMcp: s('Project MCP', '项目 MCP', '專案 MCP'),
    tabHooks: s('Project Hooks', '项目 Hooks', '專案 Hooks'),
    mcpHint: s('Per-project MCP servers live in .flint/mcp.json (or .mcp.json) inside the workspace root.', '项目级 MCP 覆盖存储在工作区根目录 .flint/mcp.json（或 .mcp.json）。', '專案層級 MCP 覆寫儲存在工作區根目錄 .flint/mcp.json（或 .mcp.json）。'),
    mcpWorkspacePath: s('Workspace root', '当前工作区路径', '目前工作區路徑'),
    mcpNoPath: s('Unavailable', '暂不可用', '暫不可用'),
    mcpInheritTitle: s('Inheritance & override rules', '继承与覆盖规则', '繼承與覆寫規則'),
    mcpInheritDesc: s('This workspace inherits enabled global MCP servers. Entries defined in .flint/mcp.json or .mcp.json apply only to this project and override same-named global servers.', '当前工作区默认继承已启用的全局 MCP 服务；工作区根目录的 .flint/mcp.json 或 .mcp.json 仅对本项目生效，并覆盖同名全局配置。', '目前工作區預設繼承已啟用的全域 MCP 服務；工作區根目錄的 .flint/mcp.json 或 .mcp.json 僅對本專案生效，並覆寫同名全域設定。'),
    openGlobalMcp: s('Open global MCP manager', '打开全局 MCP 管理', '開啟全域 MCP 管理'),
    projectHooks: s('Project-level hooks (global)', '项目级 Hooks（全局开关）', '專案層級 Hooks（全域開關）'),
    projectHooksDesc: s(
      'This is a global setting that applies to all workspaces, not just this repository. Manage it in Permissions & Security.',
      '项目级 Hooks 为全局开关，影响所有工作区，而非仅限当前仓库。请前往「权限与安全」统一管理。',
      '專案層級 Hooks 為全域開關，影響所有工作區，而非僅限目前儲存庫。請前往「權限與安全」統一管理。',
    ),
    openGlobalPermissions: s('Open Permissions & Security', '前往权限与安全', '前往權限與安全'),
    hooksStatusEnabled: s('Globally enabled', '全局已启用', '全域已啟用'),
    hooksStatusDisabled: s('Globally disabled', '全局已关闭', '全域已關閉'),
    hooksStatusLoading: s('Checking…', '读取中…', '讀取中…'),
    hooksStatusUnavailable: s('Unavailable', '读取失败', '讀取失敗'),
    close: s('Close', '关闭', '關閉'),
  };
}
