import { settingsCopy } from '../../pages/shared/settingsCopy';

/** Temporary tri-locale copy for Settings v2 Permissions & Security. */
export function permissionsCopy(language: string | undefined) {
  const s = (en: string, cn: string, tw: string) => settingsCopy(language, en, cn, tw);
  return {
    pageHint: s('Default approval mode, hooks safety, decision model and global rules', '默认审批策略、Hooks 安全开关、决策模型与全局规则', '預設核准策略、Hooks 安全開關、決策模型與全域規則'),
    policyGroup: s('Default approval policy', '默认审批策略', '預設核准策略'),
    detailGroup: s('Fine-grained rules & decision model', '精细规则与决策模型', '精細規則與決策模型'),
    unset: s('Not set', '未设置', '未設定'),
    unrecognized: s('Unrecognized preset', '无法识别的预设', '無法辨識的預設'),
    fallback: s('New sessions without a permission override default to asking for confirmation.', '新会话未单独指定权限模式时，默认需要确认。', '新工作階段未另行指定權限模式時，預設需要確認。'),
    projectHooks: s('Allow project-level hooks (global)', '允许运行项目级 Hooks（全局）', '允許執行專案層級 Hooks（全域）'),
    projectHooksDesc: s('Global switch affecting all workspaces. Disabled by default; enable only if you trust all repositories you open.', '全局开关，影响所有工作区。默认关闭；仅在信任所打开的仓库时启用。', '全域開關，影響所有工作區。預設關閉；僅在信任所開啟的儲存庫時啟用。'),
    projectHooksConfirmTitle: s('Enable global project-level hooks?', '全局启用项目级 Hooks？', '全域啟用專案層級 Hooks？'),
    projectHooksConfirmMsg: s('This is a global switch that affects ALL workspaces. Hooks defined inside any repository can run local shell commands automatically.', '此开关为全局设置，将影响所有工作区。任意仓库内的 Hooks 都可能自动执行本地命令，请确认风险。', '此開關為全域設定，將影響所有工作區。任意儲存庫內的 Hooks 都可能自動執行本機指令，請確認風險。'),
    hooksReadFailed: s('Could not read app.hooks. Writing is locked to avoid overwriting existing settings.', '无法读取 app.hooks，已锁定修改以免覆盖已有配置。', '無法讀取 app.hooks，已鎖定修改以免覆蓋既有設定。'),
    enable: s('Enable', '启用', '啟用'),
    decisionTitle: s('Auto-approval decision model', '自动审批决策模型', '自動核准決策模型'),
    decisionSummary: (kind: string) => kind === 'decision'
      ? s('External decision API', '独立决策模型接口', '獨立決策模型介面')
      : s('Configured chat model', '复用对话模型', '沿用對話模型'),
    rulesTitle: s('Global allow & deny rules', '全局允许与拒绝规则', '全域允許與拒絕規則'),
    rulesCount: (count: number) => s(`${count} rule(s)`, `${count} 条规则`, `${count} 條規則`),
    rulesSummary: s('Review and edit tool-level allow, ask and deny rules', '管理跨工作区的工具级允许、询问与拒绝规则', '管理跨工作區的工具層級允許、詢問與拒絕規則'),
    credentialWarn: s('Saving replaces the API key on the execution host. Only save keys on a host you trust.', '保存新值会替换执行主机上的 API Key。请只在可信主机上保存密钥。', '儲存新值會取代執行主機上的 API Key。請只在信任的主機上儲存金鑰。'),
    keyChecking: s('Checking API key status…', '正在查询 API Key 状态…', '正在查詢 API Key 狀態…'),
    keyConfigured: s('Configured', '已配置', '已設定'),
    keyMissing: s('Not configured', '未配置', '未設定'),
    keyError: s('Could not check API key status.', '无法查询 API Key 状态。', '無法查詢 API Key 狀態。'),
    keyPlaceholder: s('Enter API key', '输入 API Key', '輸入 API Key'),
    saveKey: s('Save key', '保存密钥', '儲存金鑰'),
    clearKey: s('Clear key', '清除密钥', '清除金鑰'),
    retry: s('Retry', '重试', '重試'),
    endpointHint: s('Enter or blur to save, Esc to undo', '回车或失焦保存，Esc 撤销', '按 Enter 或移開焦點儲存，Esc 復原'),
    saveFailed: s('Could not save setting', '保存失败', '儲存失敗'),
    saved: s('Saved', '已保存', '已儲存'),
  };
}
