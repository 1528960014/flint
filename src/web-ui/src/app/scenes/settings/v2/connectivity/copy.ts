import { settingsCopy } from '../../pages/shared/settingsCopy';

// Temporary locale table until these entries move into the settings namespace.
const strings = {
  proxyLoadFailed: ['Could not load proxy settings', '无法读取代理设置', '無法讀取代理設定'],
  proxyLoading: ['Loading proxy settings…', '正在读取代理设置…', '正在讀取代理設定…'],
  proxyUrl: [
    'HTTP, HTTPS, SOCKS5 or SOCKS5H. Enter or blur to save, Esc to undo.',
    '支持 HTTP、HTTPS、SOCKS5 和 SOCKS5H。回车或失焦保存，Esc 撤销。',
    '支援 HTTP、HTTPS、SOCKS5 和 SOCKS5H。按 Enter 或移開焦點儲存，Esc 復原。',
  ],
  proxyRequired: ['Enter a proxy URL before enabling it.', '请先填写代理地址再启用。', '請先填寫代理位址再啟用。'],
  proxyConflict: [
    'Proxy settings changed elsewhere. Refresh and try again.',
    '代理配置已在别处被修改，请刷新后重试。',
    '代理設定已在別處被修改，請重新整理後重試。',
  ],
  proxyAuth: ['Proxy credentials', '代理认证凭据', '代理驗證憑證'],
  configured: ['Configured', '已配置', '已設定'],
  notConfigured: ['Not configured', '未配置', '未設定'],
  configure: ['Set credentials', '配置凭据', '設定憑證'],
  edit: ['Edit credentials', '修改凭据', '修改憑證'],
  keepPassword: ['Leave blank to keep the saved password', '留空保留已保存的密码', '留空保留已儲存的密碼'],
  clearPassword: ['Remove saved password', '清除已保存的密码', '清除已儲存的密碼'],
  storage: [
    'Credentials are stored in the host configuration, not the system keychain.',
    '凭据保存在主机配置中，不使用系统凭据库。',
    '憑證儲存在主機設定中，不使用系統鑰匙圈。',
  ],
  weixin: ['Scan to connect or change assistants', '扫码连接或切换绑定助理', '掃碼連線或切換綁定助理'],
  mobile: ['Pair a phone over LAN or Relay', '通过局域网或中继配对手机', '透過區域網路或中繼配對手機'],
  ssh: ['Saved connections and port forwarding', '已保存的连接与端口转发', '已儲存的連線與連接埠轉發'],
  duplicate: ['This SSH endpoint is already saved.', '已保存此 SSH 连接。', '已儲存此 SSH 連線。'],
  invalidPort: ['Port must be an integer between 1 and 65535.', '端口必须是 1 到 65535 之间的整数。', '連接埠必須是 1 到 65535 之間的整數。'],
  forwardsFailed: ['Could not load port forwards', '无法读取端口转发', '無法讀取連接埠轉發'],
  active: ['Active connections', '活跃连接', '使用中連線'],
  relayFailed: ['Could not load Relay status', '无法读取中继状态', '無法讀取中繼狀態'],
  relayOnly: [
    'Only affects legacy Relay clients, not the mobile gateway.',
    '仅影响旧版 Relay 客户端，不影响手机网关。',
    '僅影響舊版 Relay 用戶端，不影響手機閘道。',
  ],
} as const;

export function connectivityCopy(language: string | undefined) {
  return (key: keyof typeof strings): string => {
    const [en, cn, tw] = strings[key];
    return settingsCopy(language, en, cn, tw);
  };
}
