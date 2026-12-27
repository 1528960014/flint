import { settingsCopy } from '../../pages/shared/settingsCopy';

/** Tri-locale copy dictionary for the redesigned Settings v2 Data & Storage page. */
export function storageCopy(language: string | undefined) {
  const s = (en: string, cn: string, tw: string) => settingsCopy(language, en, cn, tw);
  return {
    manageGroup: s('Storage & data', '存储与数据管理', '儲存與資料管理'),
    snapshotsTitle: s('File snapshots & cleanup', '文件快照与清理', '檔案快照與清理'),
    snapshotsDesc: s('Manage workspace file snapshots and clean up expired copies.', '管理工作区文件快照与过期清理。', '管理工作區檔案快照與過期清理。'),
    snapshotsUsed: (used: string) => s(`Using ${used} · manage & clean up expired copies`, `当前占用 ${used} · 管理与清理过期快照`, `目前佔用 ${used} · 管理與清理過期快照`),
    usageTitle: s('Usage statistics', '用量统计', '用量統計'),
    usageDesc: s('View your 6-month daily token heatmap and usage trends.', '查看近半年每日 Token 活跃热力图与使用趋势。', '查看近半年每日 Token 活躍熱力圖與使用趨勢。'),
    archivedTitle: s('Archived sessions', '已归档会话', '已封存工作階段'),
    archivedDesc: s('Browse, restore, or permanently delete archived sessions.', '浏览、恢复或彻底删除已归档的历史会话。', '瀏覽、還原或永久刪除已封存的歷史工作階段。'),

    healthGroup: s('Configuration health & backup', '配置健康与备份', '設定健康與備份'),
    checkTitle: s('Disk & runtime validation', '磁盘文件与运行态校验', '磁碟檔案與執行狀態驗證'),
    checkDesc: s('Read-only check separating disk JSON parse from in-memory schema.', '只读检查，区分磁盘 JSON 可解析性与运行态结构校验。', '唯讀檢查，區分磁碟 JSON 可解析性與執行狀態結構驗證。'),
    checkBtn: s('Check now', '立即校验', '立即驗證'),
    issuesTitle: s('Issues', '诊断项', '診斷項'),
    diskLabel: (status: string) => s(`Disk: ${status}`, `磁盘：${status}`, `磁碟：${status}`),
    runtimeLabel: (status: string) => s(`Runtime: ${status}`, `运行态：${status}`, `執行狀態：${status}`),
    statusOk: s('OK', '正常', '正常'),
    statusErr: s('Error', '异常', '異常'),
    statusUnknown: s('Unknown', '未知', '未知'),

    backupTitle: s('Backup & migration', '配置备份与迁移', '設定備份與遷移'),
    backupDesc: s('Export or import global settings JSON (contains plaintext API keys).', '导出或导入全局设置 JSON（含明文 API Key，请妥善保管）。', '匯出或匯入全域設定 JSON（含明文 API Key，請妥善保管）。'),
    exportBtn: s('Export JSON', '导出 JSON', '匯出 JSON'),
    importBtn: s('Import file', '导入文件', '匯入檔案'),
    extImportTitle: s('External configuration import', '从外部工具导入', '從外部工具匯入'),
    extImportDesc: s('Import a supported JSON backup file into global settings (with rollback backup).', '选择备份 JSON 文件并合并导入到全局设置（导入前自动生成可回滚备份）。', '選擇備份 JSON 檔案並合併匯入至全域設定（匯入前自動建立可還原備份）。'),
    extImportBtn: s('Choose JSON file', '选择 JSON 文件', '選擇 JSON 檔案'),
    exportWarn: s('Exported Flint config backup (contains plaintext API keys — do not share publicly).', '已导出 Flint 配置备份（包含明文 API Key / 凭证，请勿公开分享）。', '已匯出 Flint 設定備份（包含明文 API Key / 憑證，請勿公開分享）。'),
    exportFailed: s('Failed to export configuration.', '导出配置失败。', '匯出設定失敗。'),
    importConfirmTitle: s('Import configuration backup?', '确认导入配置备份？', '確認匯入設定備份？'),
    importConfirmMsg: (name: string) => s(`Importing "${name}" will merge over current global settings (a rollback backup is created first).`, `导入「${name}」将合并覆盖当前全局设置（系统会先生成可回滚备份）。确认继续？`, `匯入「${name}」將合併覆寫目前全域設定（系統會先建立可還原備份）。確認繼續？`),
    importOk: s('Configuration imported and applied.', '配置已导入并生效。', '設定已匯入並生效。'),
    importFailed: s('Failed to import backup. Please check the JSON file.', '导入配置失败，请检查 JSON 格式。', '匯入設定失敗，請檢查 JSON 格式。'),

    resetTitle: s('Reset all settings', '重置全部设置', '重設全部設定'),
    resetDesc: s('Creates a verified backup before restoring factory defaults.', '恢复出厂默认值前强制生成并校验备份回执。', '恢復原廠預設值前強制建立並驗證備份回執。'),
    resetBtn: s('Reset all', '重置全部', '重設全部'),
    resetConfirmTitle: s('Reset all Flint settings?', '重置所有 Flint 设置？', '重設所有 Flint 設定？'),
    resetConfirmMsg: s('Global settings will be restored to defaults after creating a verified backup.', '将先生成可验证备份，再将全部全局配置恢复为默认值。', '將先建立可驗證備份，再將全部全域設定恢復為預設值。'),
    resetReceiptMissing: s('Backup receipt missing; reset aborted.', '未收到有效备份回执，已中止重置。', '未收到有效備份回執，已中止重設。'),
    resetOk: (path: string) => s(`Settings reset. Backup saved to ${path}`, `已重置设置，备份已保存至 ${path}`, `已重設設定，備份已儲存至 ${path}`),
    resetFailed: (detail: string) => s(`Safe reset failed: ${detail}`, `安全重置失败：${detail}`, `安全重設失敗：${detail}`),

    dirsGroup: s('Local data directories', '本机数据目录', '本機資料目錄'),
    memoryDirTitle: s('Memory & config directory', '记忆与配置数据目录', '記憶與設定資料目錄'),
    logDirTitle: s('Runtime & session logs', '运行与会话日志目录', '執行與工作階段日誌目錄'),
    pathLoading: s('Loading path…', '读取路径中…', '讀取路徑中…'),
    pathUnavailable: s('Unavailable', '暂不可用', '暫不可用'),
    openFolder: s('Open folder', '打开目录', '開啟目錄'),
    openFolderFailed: s('Failed to open directory.', '打开目录失败。', '開啟目錄失敗。'),
  };
}
