/**
 * Curated skeuomorphic Spark icon pack (Smartisan / CraftEcho merged & deduplicated).
 * Assets are served statically from `public/spark-icons/skeuo/<id>.webp` (128x128 WebP).
 */

export const SPARK_SKEUO_ICON_PREFIX = 'skeuo:' as const;

export type SparkSkeuoCategoryId =
  | 'utilities'
  | 'productivity'
  | 'dev_ai'
  | 'creative'
  | 'games'
  | 'video'
  | 'music'
  | 'web_social'
  | 'cloud_net';

export interface SparkSkeuoCategory {
  readonly id: SparkSkeuoCategoryId;
  readonly labelZh: string;
  readonly labelEn: string;
}

export interface SparkSkeuoIconEntry {
  readonly id: string;
  readonly label: string;
  readonly category: SparkSkeuoCategoryId;
  readonly keywords: string;
}

export const SPARK_SKEUO_CATEGORIES: readonly SparkSkeuoCategory[] = [
  {
    "id": "utilities",
    "labelZh": "通用器物与工具",
    "labelEn": "Utilities & Tools"
  },
  {
    "id": "productivity",
    "labelZh": "效率办公与笔记",
    "labelEn": "Productivity & Notes"
  },
  {
    "id": "dev_ai",
    "labelZh": "AI、开发与极客",
    "labelEn": "AI & Developer"
  },
  {
    "id": "creative",
    "labelZh": "影像设计与创作",
    "labelEn": "Photo & Design"
  },
  {
    "id": "games",
    "labelZh": "棋牌桌游与小游戏",
    "labelEn": "Board & Games"
  },
  {
    "id": "video",
    "labelZh": "视频与直播平台",
    "labelEn": "Video & Streaming"
  },
  {
    "id": "music",
    "labelZh": "音乐播客与电台",
    "labelEn": "Music & Podcast"
  },
  {
    "id": "web_social",
    "labelZh": "常用网站与社区阅读",
    "labelEn": "Web & Reading"
  },
  {
    "id": "cloud_net",
    "labelZh": "云盘传输与NAS",
    "labelEn": "Cloud & Transfer"
  }
] as const;

export const SPARK_SKEUO_ICONS: readonly SparkSkeuoIconEntry[] = [
  {
    "id": "clock",
    "label": "时钟",
    "category": "utilities",
    "keywords": "time alarm watch"
  },
  {
    "id": "clock_smartisan",
    "label": "时钟 (锤子原版)",
    "category": "utilities",
    "keywords": "time alarm"
  },
  {
    "id": "clock_alt",
    "label": "时钟 (经典表盘)",
    "category": "utilities",
    "keywords": "time timer"
  },
  {
    "id": "alarm_clock",
    "label": "闹钟",
    "category": "utilities",
    "keywords": "clock timer wake"
  },
  {
    "id": "calendar",
    "label": "日历",
    "category": "utilities",
    "keywords": "date schedule"
  },
  {
    "id": "calendar_smartisan",
    "label": "日历 (锤子原版)",
    "category": "utilities",
    "keywords": "date"
  },
  {
    "id": "calendar_google",
    "label": "日历 (Google)",
    "category": "utilities",
    "keywords": "date"
  },
  {
    "id": "perpetual_calendar",
    "label": "万年历",
    "category": "utilities",
    "keywords": "calendar lunar"
  },
  {
    "id": "countdown_days",
    "label": "倒数日",
    "category": "utilities",
    "keywords": "days matter countdown"
  },
  {
    "id": "life_clock",
    "label": "生辰",
    "category": "utilities",
    "keywords": "time life"
  },
  {
    "id": "sun_moon",
    "label": "日升月落",
    "category": "utilities",
    "keywords": "sunrise sunset astronomy"
  },
  {
    "id": "calculator",
    "label": "计算器",
    "category": "utilities",
    "keywords": "calc math compute"
  },
  {
    "id": "calculator_alt",
    "label": "计算器 (样式2)",
    "category": "utilities",
    "keywords": "calc math"
  },
  {
    "id": "calculator_smartisan",
    "label": "计算器 (锤子原版)",
    "category": "utilities",
    "keywords": "calc math"
  },
  {
    "id": "handwrite_calc",
    "label": "手写计算器",
    "category": "utilities",
    "keywords": "calc math formula"
  },
  {
    "id": "super_calc",
    "label": "超级计算器",
    "category": "utilities",
    "keywords": "calc scientific"
  },
  {
    "id": "all_calc",
    "label": "全能计算器",
    "category": "utilities",
    "keywords": "calc unit"
  },
  {
    "id": "scientific_calc",
    "label": "科学计算器",
    "category": "utilities",
    "keywords": "calc math"
  },
  {
    "id": "weather",
    "label": "天气",
    "category": "utilities",
    "keywords": "forecast sun cloud"
  },
  {
    "id": "weather_smartisan",
    "label": "天气 (锤子原版)",
    "category": "utilities",
    "keywords": "forecast"
  },
  {
    "id": "caiyun_weather",
    "label": "彩云天气",
    "category": "utilities",
    "keywords": "weather rain"
  },
  {
    "id": "moji_weather",
    "label": "墨迹天气",
    "category": "utilities",
    "keywords": "weather"
  },
  {
    "id": "geometric_weather",
    "label": "几何天气",
    "category": "utilities",
    "keywords": "weather"
  },
  {
    "id": "pure_weather",
    "label": "Pure天气",
    "category": "utilities",
    "keywords": "weather"
  },
  {
    "id": "compass",
    "label": "指南针",
    "category": "utilities",
    "keywords": "direction north"
  },
  {
    "id": "compass_smartisan",
    "label": "指南针 (锤子原版)",
    "category": "utilities",
    "keywords": "direction"
  },
  {
    "id": "flashlight",
    "label": "手电筒",
    "category": "utilities",
    "keywords": "torch light"
  },
  {
    "id": "magnifier",
    "label": "放大镜",
    "category": "utilities",
    "keywords": "zoom inspect search"
  },
  {
    "id": "ruler",
    "label": "尺子",
    "category": "utilities",
    "keywords": "measure ar"
  },
  {
    "id": "settings",
    "label": "设置",
    "category": "utilities",
    "keywords": "gear config prefs"
  },
  {
    "id": "file_manager",
    "label": "文件管理",
    "category": "utilities",
    "keywords": "folder files"
  },
  {
    "id": "files",
    "label": "Files 文件",
    "category": "utilities",
    "keywords": "folder storage"
  },
  {
    "id": "file_explorer",
    "label": "文件浏览器",
    "category": "utilities",
    "keywords": "folder"
  },
  {
    "id": "es_explorer",
    "label": "ES文件浏览器",
    "category": "utilities",
    "keywords": "folder"
  },
  {
    "id": "re_explorer",
    "label": "RE文件管理器",
    "category": "utilities",
    "keywords": "root folder"
  },
  {
    "id": "documents_folder",
    "label": "文件夹",
    "category": "utilities",
    "keywords": "folder docs"
  },
  {
    "id": "secure_folder",
    "label": "安全文件夹",
    "category": "utilities",
    "keywords": "vault lock folder"
  },
  {
    "id": "zarchiver",
    "label": "压缩包 ZArchiver",
    "category": "utilities",
    "keywords": "zip archive"
  },
  {
    "id": "unzip",
    "label": "解压缩",
    "category": "utilities",
    "keywords": "zip archive"
  },
  {
    "id": "zip_master",
    "label": "压缩大师",
    "category": "utilities",
    "keywords": "zip archive"
  },
  {
    "id": "scan_qr",
    "label": "扫一扫",
    "category": "utilities",
    "keywords": "qr barcode scan"
  },
  {
    "id": "qr_scanner",
    "label": "二维码扫描",
    "category": "utilities",
    "keywords": "qr barcode"
  },
  {
    "id": "camscanner",
    "label": "扫描全能王",
    "category": "utilities",
    "keywords": "scan ocr document"
  },
  {
    "id": "baimiao_ocr",
    "label": "白描 OCR",
    "category": "utilities",
    "keywords": "ocr scan text"
  },
  {
    "id": "voice_recorder",
    "label": "录音",
    "category": "utilities",
    "keywords": "mic audio record"
  },
  {
    "id": "recorder_wave",
    "label": "Recorder 录音",
    "category": "utilities",
    "keywords": "mic audio"
  },
  {
    "id": "screen_record",
    "label": "录屏",
    "category": "utilities",
    "keywords": "screen capture video"
  },
  {
    "id": "xrecorder",
    "label": "屏幕录制",
    "category": "utilities",
    "keywords": "screen capture"
  },
  {
    "id": "translate",
    "label": "翻译",
    "category": "utilities",
    "keywords": "language dict"
  },
  {
    "id": "google_translate",
    "label": "Google 翻译",
    "category": "utilities",
    "keywords": "language"
  },
  {
    "id": "ms_translate",
    "label": "微软翻译",
    "category": "utilities",
    "keywords": "language"
  },
  {
    "id": "youdao_translate",
    "label": "有道翻译官",
    "category": "utilities",
    "keywords": "language"
  },
  {
    "id": "youdao_dict",
    "label": "有道词典",
    "category": "utilities",
    "keywords": "dictionary english"
  },
  {
    "id": "eudic",
    "label": "欧路词典",
    "category": "utilities",
    "keywords": "dictionary"
  },
  {
    "id": "oxford_dict",
    "label": "牛津词典",
    "category": "utilities",
    "keywords": "dictionary"
  },
  {
    "id": "bing_dict",
    "label": "必应词典",
    "category": "utilities",
    "keywords": "dictionary"
  },
  {
    "id": "dictionary",
    "label": "字典",
    "category": "utilities",
    "keywords": "book words"
  },
  {
    "id": "xinhua_dict",
    "label": "新华字典",
    "category": "utilities",
    "keywords": "chinese dictionary"
  },
  {
    "id": "find_radar",
    "label": "查找",
    "category": "utilities",
    "keywords": "locate radar"
  },
  {
    "id": "woodbox_tools",
    "label": "一个木函工具箱",
    "category": "utilities",
    "keywords": "toolbox utilities"
  },
  {
    "id": "toolbox",
    "label": "工具箱",
    "category": "utilities",
    "keywords": "wrench utilities"
  },
  {
    "id": "pocket_tools",
    "label": "便携工具箱",
    "category": "utilities",
    "keywords": "toolbox"
  },
  {
    "id": "downloads",
    "label": "下载",
    "category": "utilities",
    "keywords": "download arrow"
  },
  {
    "id": "downloader_1dm",
    "label": "1DM 下载器",
    "category": "utilities",
    "keywords": "download"
  },
  {
    "id": "downloader_adm",
    "label": "ADM 下载器",
    "category": "utilities",
    "keywords": "download"
  },
  {
    "id": "xunlei",
    "label": "迅雷",
    "category": "utilities",
    "keywords": "download thunder"
  },
  {
    "id": "wallet",
    "label": "钱包",
    "category": "utilities",
    "keywords": "money finance coin cost"
  },
  {
    "id": "wallet_smartisan",
    "label": "钱包 (锤子原版)",
    "category": "utilities",
    "keywords": "money finance"
  },
  {
    "id": "qianji_ledger",
    "label": "钱迹记账",
    "category": "utilities",
    "keywords": "money budget cost"
  },
  {
    "id": "shark_ledger",
    "label": "鲨鱼记账",
    "category": "utilities",
    "keywords": "money budget"
  },
  {
    "id": "yimu_ledger",
    "label": "一木记账",
    "category": "utilities",
    "keywords": "money budget"
  },
  {
    "id": "light_ledger",
    "label": "轻账本",
    "category": "utilities",
    "keywords": "money ledger"
  },
  {
    "id": "authenticator",
    "label": "身份验证器 2FA",
    "category": "utilities",
    "keywords": "2fa otp security"
  },
  {
    "id": "auth_key",
    "label": "验证器钥匙",
    "category": "utilities",
    "keywords": "2fa key security"
  },
  {
    "id": "password_vault",
    "label": "密码库",
    "category": "utilities",
    "keywords": "password key lock"
  },
  {
    "id": "account_book",
    "label": "账号本子",
    "category": "utilities",
    "keywords": "password vault"
  },
  {
    "id": "lock",
    "label": "安全锁",
    "category": "utilities",
    "keywords": "security privacy"
  },
  {
    "id": "shield",
    "label": "安全盾牌",
    "category": "utilities",
    "keywords": "security guard"
  },
  {
    "id": "adguard",
    "label": "AdGuard 拦截",
    "category": "utilities",
    "keywords": "shield block"
  },
  {
    "id": "wooden_fish",
    "label": "木鱼",
    "category": "utilities",
    "keywords": "zen relax"
  },
  {
    "id": "white_noise",
    "label": "白噪音助眠",
    "category": "utilities",
    "keywords": "sleep sound"
  },
  {
    "id": "sleep_tracker",
    "label": "睡眠监测",
    "category": "utilities",
    "keywords": "sleep moon"
  },
  {
    "id": "relax",
    "label": "放松冥想",
    "category": "utilities",
    "keywords": "zen calm"
  },
  {
    "id": "health",
    "label": "健康",
    "category": "utilities",
    "keywords": "heart fitness"
  },
  {
    "id": "pedometer",
    "label": "计步器",
    "category": "utilities",
    "keywords": "steps fitness"
  },
  {
    "id": "running",
    "label": "跑步",
    "category": "utilities",
    "keywords": "sport fitness"
  },
  {
    "id": "phone",
    "label": "电话",
    "category": "utilities",
    "keywords": "dialer call"
  },
  {
    "id": "phonebook",
    "label": "电话本",
    "category": "utilities",
    "keywords": "contacts"
  },
  {
    "id": "contacts",
    "label": "联系人",
    "category": "utilities",
    "keywords": "people addressbook"
  },
  {
    "id": "messages",
    "label": "短信/信息",
    "category": "utilities",
    "keywords": "sms chat"
  },
  {
    "id": "mail",
    "label": "邮件",
    "category": "utilities",
    "keywords": "email inbox"
  },
  {
    "id": "mail_smartisan",
    "label": "邮件 (锤子原版)",
    "category": "utilities",
    "keywords": "email"
  },
  {
    "id": "gmail",
    "label": "Gmail",
    "category": "utilities",
    "keywords": "email google"
  },
  {
    "id": "outlook",
    "label": "Outlook",
    "category": "utilities",
    "keywords": "email microsoft"
  },
  {
    "id": "qq_mail",
    "label": "QQ邮箱",
    "category": "utilities",
    "keywords": "email"
  },
  {
    "id": "netease_mail",
    "label": "网易邮箱",
    "category": "utilities",
    "keywords": "email"
  },
  {
    "id": "fairemail",
    "label": "FairEmail",
    "category": "utilities",
    "keywords": "email"
  },
  {
    "id": "zoho_mail",
    "label": "Zoho Mail",
    "category": "utilities",
    "keywords": "email"
  },
  {
    "id": "browser",
    "label": "浏览器",
    "category": "utilities",
    "keywords": "web globe internet"
  },
  {
    "id": "browser_smartisan",
    "label": "浏览器 (锤子原版)",
    "category": "utilities",
    "keywords": "web globe"
  },
  {
    "id": "chrome",
    "label": "Chrome",
    "category": "utilities",
    "keywords": "browser web"
  },
  {
    "id": "edge",
    "label": "Edge",
    "category": "utilities",
    "keywords": "browser web"
  },
  {
    "id": "firefox",
    "label": "Firefox",
    "category": "utilities",
    "keywords": "browser web"
  },
  {
    "id": "opera",
    "label": "Opera",
    "category": "utilities",
    "keywords": "browser web"
  },
  {
    "id": "via_browser",
    "label": "Via 浏览器",
    "category": "utilities",
    "keywords": "browser web"
  },
  {
    "id": "quark",
    "label": "夸克",
    "category": "utilities",
    "keywords": "browser web"
  },
  {
    "id": "alook",
    "label": "Alook",
    "category": "utilities",
    "keywords": "browser web"
  },
  {
    "id": "x_browser",
    "label": "X浏览器",
    "category": "utilities",
    "keywords": "browser web"
  },
  {
    "id": "amap",
    "label": "高德地图",
    "category": "utilities",
    "keywords": "map navigation"
  },
  {
    "id": "baidu_maps",
    "label": "百度地图",
    "category": "utilities",
    "keywords": "map navigation"
  },
  {
    "id": "google_maps",
    "label": "Google 地图",
    "category": "utilities",
    "keywords": "map navigation"
  },
  {
    "id": "google_earth",
    "label": "Google 地球",
    "category": "utilities",
    "keywords": "globe earth 3d"
  },
  {
    "id": "star_chart",
    "label": "星图",
    "category": "utilities",
    "keywords": "astronomy space"
  },
  {
    "id": "desk_lamp",
    "label": "台灯",
    "category": "utilities",
    "keywords": "light lamp"
  },
  {
    "id": "printer",
    "label": "打印机",
    "category": "utilities",
    "keywords": "print paper"
  },
  {
    "id": "printer_share",
    "label": "打印共享",
    "category": "utilities",
    "keywords": "print"
  },
  {
    "id": "keyboard",
    "label": "键盘",
    "category": "utilities",
    "keywords": "input typing"
  },
  {
    "id": "battery",
    "label": "电池监控",
    "category": "utilities",
    "keywords": "power energy"
  },
  {
    "id": "guide_book",
    "label": "使用手册/指南",
    "category": "utilities",
    "keywords": "manual help tutorial"
  },
  {
    "id": "smartisan",
    "label": "锤子 Smartisan",
    "category": "utilities",
    "keywords": "hammer craft"
  },
  {
    "id": "notes",
    "label": "便签",
    "category": "productivity",
    "keywords": "memo notepad sticky"
  },
  {
    "id": "simplenote",
    "label": "SimpleNote",
    "category": "productivity",
    "keywords": "notes markdown"
  },
  {
    "id": "notepad",
    "label": "记事本",
    "category": "productivity",
    "keywords": "notes text"
  },
  {
    "id": "pure_writer",
    "label": "纯纯写作",
    "category": "productivity",
    "keywords": "writing editor markdown"
  },
  {
    "id": "todo_list",
    "label": "待办事项",
    "category": "productivity",
    "keywords": "task checklist"
  },
  {
    "id": "ms_todo",
    "label": "Microsoft To Do",
    "category": "productivity",
    "keywords": "task checklist"
  },
  {
    "id": "ticktick",
    "label": "滴答清单",
    "category": "productivity",
    "keywords": "todo task"
  },
  {
    "id": "anydo",
    "label": "Any.do",
    "category": "productivity",
    "keywords": "todo task"
  },
  {
    "id": "pomodoro_todo",
    "label": "番茄TODO",
    "category": "productivity",
    "keywords": "pomodoro timer focus tomato"
  },
  {
    "id": "forest_focus",
    "label": "Forest 专注森林",
    "category": "productivity",
    "keywords": "pomodoro focus tree"
  },
  {
    "id": "tide_focus",
    "label": "潮汐专注",
    "category": "productivity",
    "keywords": "pomodoro focus wave"
  },
  {
    "id": "zen_space",
    "label": "禅定空间",
    "category": "productivity",
    "keywords": "focus meditate"
  },
  {
    "id": "ihour",
    "label": "iHour 时间统计",
    "category": "productivity",
    "keywords": "time tracker"
  },
  {
    "id": "time_order",
    "label": "时光序",
    "category": "productivity",
    "keywords": "schedule planner"
  },
  {
    "id": "notion",
    "label": "Notion",
    "category": "productivity",
    "keywords": "wiki notes workspace"
  },
  {
    "id": "obsidian",
    "label": "Obsidian",
    "category": "productivity",
    "keywords": "markdown knowledge"
  },
  {
    "id": "flomo",
    "label": "flomo 笔记",
    "category": "productivity",
    "keywords": "memo cards"
  },
  {
    "id": "yuque",
    "label": "语雀",
    "category": "productivity",
    "keywords": "docs wiki"
  },
  {
    "id": "evernote",
    "label": "印象笔记",
    "category": "productivity",
    "keywords": "notes"
  },
  {
    "id": "youdao_note",
    "label": "有道云笔记",
    "category": "productivity",
    "keywords": "notes"
  },
  {
    "id": "wiznote",
    "label": "为知笔记",
    "category": "productivity",
    "keywords": "notes"
  },
  {
    "id": "google_keep",
    "label": "Google Keep",
    "category": "productivity",
    "keywords": "notes sticky"
  },
  {
    "id": "xmind",
    "label": "Xmind 思维导图",
    "category": "productivity",
    "keywords": "mindmap diagram"
  },
  {
    "id": "journey_diary",
    "label": "Journey 日记",
    "category": "productivity",
    "keywords": "diary journal"
  },
  {
    "id": "maque_note",
    "label": "麻雀记",
    "category": "productivity",
    "keywords": "notes"
  },
  {
    "id": "ms_office",
    "label": "Microsoft Office",
    "category": "productivity",
    "keywords": "office docs"
  },
  {
    "id": "ms_word",
    "label": "Word",
    "category": "productivity",
    "keywords": "doc document"
  },
  {
    "id": "ms_excel",
    "label": "Excel",
    "category": "productivity",
    "keywords": "sheet table data"
  },
  {
    "id": "ms_ppt",
    "label": "PowerPoint",
    "category": "productivity",
    "keywords": "ppt slides deck presentation"
  },
  {
    "id": "ms_onenote",
    "label": "OneNote",
    "category": "productivity",
    "keywords": "notes"
  },
  {
    "id": "ms_teams",
    "label": "Teams",
    "category": "productivity",
    "keywords": "meeting chat"
  },
  {
    "id": "wps_office",
    "label": "WPS Office",
    "category": "productivity",
    "keywords": "office docs"
  },
  {
    "id": "wps_notes",
    "label": "WPS便签",
    "category": "productivity",
    "keywords": "notes"
  },
  {
    "id": "document",
    "label": "文档",
    "category": "productivity",
    "keywords": "doc file"
  },
  {
    "id": "kdocs",
    "label": "金山文档",
    "category": "productivity",
    "keywords": "docs sheet"
  },
  {
    "id": "tencent_docs",
    "label": "腾讯文档",
    "category": "productivity",
    "keywords": "docs sheet"
  },
  {
    "id": "shimo_docs",
    "label": "石墨文档",
    "category": "productivity",
    "keywords": "docs collab"
  },
  {
    "id": "pdf_reader",
    "label": "PDF Reader",
    "category": "productivity",
    "keywords": "pdf document"
  },
  {
    "id": "pdf_editor",
    "label": "PDF Editor",
    "category": "productivity",
    "keywords": "pdf edit"
  },
  {
    "id": "feishu",
    "label": "飞书",
    "category": "productivity",
    "keywords": "lark workspace"
  },
  {
    "id": "dingtalk",
    "label": "钉钉",
    "category": "productivity",
    "keywords": "work chat"
  },
  {
    "id": "wecom",
    "label": "企业微信",
    "category": "productivity",
    "keywords": "work chat"
  },
  {
    "id": "tencent_meeting",
    "label": "腾讯会议",
    "category": "productivity",
    "keywords": "meeting video"
  },
  {
    "id": "zoom",
    "label": "Zoom",
    "category": "productivity",
    "keywords": "meeting video"
  },
  {
    "id": "google_meet",
    "label": "Google Meet",
    "category": "productivity",
    "keywords": "meeting video"
  },
  {
    "id": "anki",
    "label": "Anki 记忆卡",
    "category": "productivity",
    "keywords": "flashcard study"
  },
  {
    "id": "duolingo",
    "label": "多邻国",
    "category": "productivity",
    "keywords": "language study"
  },
  {
    "id": "baicizhan",
    "label": "百词斩",
    "category": "productivity",
    "keywords": "vocabulary study"
  },
  {
    "id": "maimemo",
    "label": "墨墨背单词",
    "category": "productivity",
    "keywords": "vocabulary study"
  },
  {
    "id": "timetable",
    "label": "课程表",
    "category": "productivity",
    "keywords": "schedule study"
  },
  {
    "id": "stocks_chart",
    "label": "股市行情",
    "category": "productivity",
    "keywords": "finance chart"
  },
  {
    "id": "xueqiu",
    "label": "雪球",
    "category": "productivity",
    "keywords": "finance invest"
  },
  {
    "id": "futu",
    "label": "富途牛牛",
    "category": "productivity",
    "keywords": "finance stocks"
  },
  {
    "id": "stock_watch",
    "label": "自选股",
    "category": "productivity",
    "keywords": "finance chart"
  },
  {
    "id": "chatgpt",
    "label": "ChatGPT",
    "category": "dev_ai",
    "keywords": "ai llm openai"
  },
  {
    "id": "gemini",
    "label": "Gemini",
    "category": "dev_ai",
    "keywords": "ai llm google"
  },
  {
    "id": "deepseek",
    "label": "DeepSeek",
    "category": "dev_ai",
    "keywords": "ai llm whale"
  },
  {
    "id": "copilot",
    "label": "Copilot",
    "category": "dev_ai",
    "keywords": "ai assistant"
  },
  {
    "id": "grok",
    "label": "Grok",
    "category": "dev_ai",
    "keywords": "ai llm"
  },
  {
    "id": "kimi",
    "label": "Kimi",
    "category": "dev_ai",
    "keywords": "ai assistant"
  },
  {
    "id": "doubao",
    "label": "豆包",
    "category": "dev_ai",
    "keywords": "ai assistant"
  },
  {
    "id": "tongyi",
    "label": "通义",
    "category": "dev_ai",
    "keywords": "ai qwen"
  },
  {
    "id": "yuanbao",
    "label": "腾讯元宝",
    "category": "dev_ai",
    "keywords": "ai assistant"
  },
  {
    "id": "ernie",
    "label": "文心一言",
    "category": "dev_ai",
    "keywords": "ai assistant"
  },
  {
    "id": "spark_ai",
    "label": "讯飞星火",
    "category": "dev_ai",
    "keywords": "ai assistant"
  },
  {
    "id": "poe",
    "label": "Poe",
    "category": "dev_ai",
    "keywords": "ai chat"
  },
  {
    "id": "jimeng_ai",
    "label": "即梦 AI",
    "category": "dev_ai",
    "keywords": "ai image video"
  },
  {
    "id": "tiangong_ai",
    "label": "天工 AI",
    "category": "dev_ai",
    "keywords": "ai search"
  },
  {
    "id": "agent_store",
    "label": "智能体商店",
    "category": "dev_ai",
    "keywords": "ai agent bot"
  },
  {
    "id": "github",
    "label": "GitHub",
    "category": "dev_ai",
    "keywords": "git code repo dev"
  },
  {
    "id": "terminal",
    "label": "终端 Terminal",
    "category": "dev_ai",
    "keywords": "shell cli code regex dev"
  },
  {
    "id": "coding_lion",
    "label": "编程狮",
    "category": "dev_ai",
    "keywords": "code dev learn"
  },
  {
    "id": "csdn",
    "label": "CSDN",
    "category": "dev_ai",
    "keywords": "dev blog"
  },
  {
    "id": "nowcoder",
    "label": "牛客",
    "category": "dev_ai",
    "keywords": "dev algorithm"
  },
  {
    "id": "coolapk",
    "label": "酷安",
    "category": "dev_ai",
    "keywords": "tech community"
  },
  {
    "id": "xda",
    "label": "XDA",
    "category": "dev_ai",
    "keywords": "dev forum"
  },
  {
    "id": "home_assistant",
    "label": "Home Assistant",
    "category": "dev_ai",
    "keywords": "iot smart home"
  },
  {
    "id": "devcheck",
    "label": "DevCheck 硬件",
    "category": "dev_ai",
    "keywords": "cpu hardware monitor"
  },
  {
    "id": "aida64",
    "label": "AIDA64",
    "category": "dev_ai",
    "keywords": "hardware info"
  },
  {
    "id": "geekbench",
    "label": "Geekbench",
    "category": "dev_ai",
    "keywords": "benchmark cpu"
  },
  {
    "id": "mt_manager",
    "label": "MT管理器",
    "category": "dev_ai",
    "keywords": "dev hex file"
  },
  {
    "id": "scene_perf",
    "label": "Scene 性能",
    "category": "dev_ai",
    "keywords": "perf monitor"
  },
  {
    "id": "shizuku",
    "label": "Shizuku",
    "category": "dev_ai",
    "keywords": "adb dev"
  },
  {
    "id": "libchecker",
    "label": "LibChecker",
    "category": "dev_ai",
    "keywords": "dev inspect"
  },
  {
    "id": "android",
    "label": "Android",
    "category": "dev_ai",
    "keywords": "mobile dev"
  },
  {
    "id": "module_plugin",
    "label": "模块/插件",
    "category": "dev_ai",
    "keywords": "plugin extension"
  },
  {
    "id": "aliyun",
    "label": "阿里云",
    "category": "dev_ai",
    "keywords": "cloud server"
  },
  {
    "id": "huaweicloud",
    "label": "华为云",
    "category": "dev_ai",
    "keywords": "cloud server"
  },
  {
    "id": "fing_network",
    "label": "Fing 网络扫描",
    "category": "dev_ai",
    "keywords": "lan network scan relay"
  },
  {
    "id": "clash",
    "label": "Clash",
    "category": "dev_ai",
    "keywords": "proxy network"
  },
  {
    "id": "clash_meta",
    "label": "Clash Meta",
    "category": "dev_ai",
    "keywords": "proxy network"
  },
  {
    "id": "sing_box",
    "label": "Sing Box",
    "category": "dev_ai",
    "keywords": "proxy network"
  },
  {
    "id": "v2ray",
    "label": "v2rayNG",
    "category": "dev_ai",
    "keywords": "proxy network"
  },
  {
    "id": "shadowrocket",
    "label": "Shadowrocket",
    "category": "dev_ai",
    "keywords": "proxy rocket"
  },
  {
    "id": "proton_vpn",
    "label": "Proton VPN",
    "category": "dev_ai",
    "keywords": "vpn network"
  },
  {
    "id": "speedtest",
    "label": "Speedtest 测速",
    "category": "dev_ai",
    "keywords": "network speed"
  },
  {
    "id": "net_speed",
    "label": "网络测速",
    "category": "dev_ai",
    "keywords": "network speed"
  },
  {
    "id": "rdp",
    "label": "RDP 远程桌面",
    "category": "dev_ai",
    "keywords": "remote desktop"
  },
  {
    "id": "todesk",
    "label": "ToDesk 远控",
    "category": "dev_ai",
    "keywords": "remote desktop"
  },
  {
    "id": "teamviewer",
    "label": "TeamViewer",
    "category": "dev_ai",
    "keywords": "remote desktop"
  },
  {
    "id": "sunlogin",
    "label": "向日葵远控",
    "category": "dev_ai",
    "keywords": "remote desktop"
  },
  {
    "id": "figma",
    "label": "Figma",
    "category": "creative",
    "keywords": "ui design vector"
  },
  {
    "id": "canva",
    "label": "Canva 可画",
    "category": "creative",
    "keywords": "design poster ppt"
  },
  {
    "id": "photoshop",
    "label": "Photoshop",
    "category": "creative",
    "keywords": "photo design"
  },
  {
    "id": "lightroom",
    "label": "Lightroom",
    "category": "creative",
    "keywords": "photo raw"
  },
  {
    "id": "snapseed",
    "label": "Snapseed",
    "category": "creative",
    "keywords": "photo edit"
  },
  {
    "id": "vsco",
    "label": "VSCO",
    "category": "creative",
    "keywords": "photo filter"
  },
  {
    "id": "picsart",
    "label": "PicsArt",
    "category": "creative",
    "keywords": "photo art"
  },
  {
    "id": "polarr",
    "label": "泼辣修图",
    "category": "creative",
    "keywords": "photo edit"
  },
  {
    "id": "xingtu",
    "label": "醒图",
    "category": "creative",
    "keywords": "photo edit"
  },
  {
    "id": "meitu",
    "label": "美图秀秀",
    "category": "creative",
    "keywords": "photo edit"
  },
  {
    "id": "gaoding",
    "label": "稿定设计",
    "category": "creative",
    "keywords": "design poster"
  },
  {
    "id": "sketchpad",
    "label": "涂手画板",
    "category": "creative",
    "keywords": "draw canvas paint"
  },
  {
    "id": "mihuashi",
    "label": "米画师",
    "category": "creative",
    "keywords": "illustration art"
  },
  {
    "id": "huaban",
    "label": "花瓣设计",
    "category": "creative",
    "keywords": "design inspiration"
  },
  {
    "id": "zcool",
    "label": "站酷",
    "category": "creative",
    "keywords": "design gallery"
  },
  {
    "id": "gallery",
    "label": "相册",
    "category": "creative",
    "keywords": "image photo board"
  },
  {
    "id": "gallery_alt",
    "label": "Gallery 图库",
    "category": "creative",
    "keywords": "image photo"
  },
  {
    "id": "google_photos",
    "label": "Google 相册",
    "category": "creative",
    "keywords": "image photo"
  },
  {
    "id": "photo_frame",
    "label": "相框",
    "category": "creative",
    "keywords": "image frame board"
  },
  {
    "id": "camera",
    "label": "相机",
    "category": "creative",
    "keywords": "photo capture"
  },
  {
    "id": "retro_camera",
    "label": "复古胶片相机",
    "category": "creative",
    "keywords": "film camera"
  },
  {
    "id": "polaroid",
    "label": "拍立得",
    "category": "creative",
    "keywords": "instant photo board"
  },
  {
    "id": "ccd_camera",
    "label": "CCD 相机",
    "category": "creative",
    "keywords": "camera"
  },
  {
    "id": "nomo_cam",
    "label": "NOMO 相机",
    "category": "creative",
    "keywords": "camera"
  },
  {
    "id": "fimo_film",
    "label": "FIMO 胶卷",
    "category": "creative",
    "keywords": "film roll"
  },
  {
    "id": "butter_cam",
    "label": "黄油相机",
    "category": "creative",
    "keywords": "photo text"
  },
  {
    "id": "mockup_shot",
    "label": "带壳截图",
    "category": "creative",
    "keywords": "screenshot frame"
  },
  {
    "id": "collage",
    "label": "拼图工厂",
    "category": "creative",
    "keywords": "image grid"
  },
  {
    "id": "gif_maker",
    "label": "GIF 制作",
    "category": "creative",
    "keywords": "gif animation"
  },
  {
    "id": "wallpaper",
    "label": "壁纸",
    "category": "creative",
    "keywords": "image art"
  },
  {
    "id": "color_palette",
    "label": "调色板 Color",
    "category": "creative",
    "keywords": "color picker"
  },
  {
    "id": "capcut",
    "label": "剪映",
    "category": "creative",
    "keywords": "video edit"
  },
  {
    "id": "bijian",
    "label": "必剪",
    "category": "creative",
    "keywords": "video edit"
  },
  {
    "id": "inshot",
    "label": "InShot 剪辑",
    "category": "creative",
    "keywords": "video edit"
  },
  {
    "id": "kinemaster",
    "label": "KineMaster",
    "category": "creative",
    "keywords": "video edit"
  },
  {
    "id": "kuaiying",
    "label": "快影",
    "category": "creative",
    "keywords": "video edit"
  },
  {
    "id": "cad_viewer",
    "label": "CAD 看图",
    "category": "creative",
    "keywords": "blueprint cad"
  },
  {
    "id": "guitar_tuner",
    "label": "吉他调音器",
    "category": "creative",
    "keywords": "music instrument"
  },
  {
    "id": "walk_band",
    "label": "随身乐队",
    "category": "creative",
    "keywords": "music piano"
  },
  {
    "id": "weiqi_gomoku",
    "label": "围棋 / 五子棋",
    "category": "games",
    "keywords": "go gomoku board chess"
  },
  {
    "id": "junqi",
    "label": "军棋",
    "category": "games",
    "keywords": "military chess board"
  },
  {
    "id": "chinese_chess",
    "label": "中国象棋",
    "category": "games",
    "keywords": "xiangqi chess board"
  },
  {
    "id": "doudizhu",
    "label": "斗地主",
    "category": "games",
    "keywords": "cards poker"
  },
  {
    "id": "mahjong",
    "label": "麻将",
    "category": "games",
    "keywords": "tiles board"
  },
  {
    "id": "mahjong_soul",
    "label": "雀魂",
    "category": "games",
    "keywords": "mahjong"
  },
  {
    "id": "werewolf",
    "label": "狼人杀",
    "category": "games",
    "keywords": "party board game"
  },
  {
    "id": "undercover",
    "label": "谁是卧底",
    "category": "games",
    "keywords": "party game"
  },
  {
    "id": "guandan",
    "label": "掼蛋",
    "category": "games",
    "keywords": "cards"
  },
  {
    "id": "sanguosha",
    "label": "三国杀",
    "category": "games",
    "keywords": "card board"
  },
  {
    "id": "billiards",
    "label": "桌球",
    "category": "games",
    "keywords": "pool ball"
  },
  {
    "id": "piano_tiles",
    "label": "钢琴块",
    "category": "games",
    "keywords": "music rhythm"
  },
  {
    "id": "snake_game",
    "label": "贪吃蛇",
    "category": "games",
    "keywords": "arcade snake"
  },
  {
    "id": "popstar",
    "label": "消灭星星",
    "category": "games",
    "keywords": "puzzle match"
  },
  {
    "id": "match3",
    "label": "消消乐",
    "category": "games",
    "keywords": "puzzle casual"
  },
  {
    "id": "monument_valley",
    "label": "纪念碑谷",
    "category": "games",
    "keywords": "puzzle art"
  },
  {
    "id": "minecraft",
    "label": "我的世界",
    "category": "games",
    "keywords": "sandbox block"
  },
  {
    "id": "pvz",
    "label": "植物大战僵尸",
    "category": "games",
    "keywords": "tower defense"
  },
  {
    "id": "angry_birds",
    "label": "愤怒的小鸟",
    "category": "games",
    "keywords": "casual physics"
  },
  {
    "id": "carrot_fantasy",
    "label": "保卫萝卜",
    "category": "games",
    "keywords": "tower defense"
  },
  {
    "id": "flappy_bird",
    "label": "Flappy Bird",
    "category": "games",
    "keywords": "arcade"
  },
  {
    "id": "doodle_jump",
    "label": "Doodle Jump",
    "category": "games",
    "keywords": "arcade"
  },
  {
    "id": "smash_hit",
    "label": "Smash Hit",
    "category": "games",
    "keywords": "arcade 3d"
  },
  {
    "id": "hearthstone",
    "label": "炉石传说",
    "category": "games",
    "keywords": "card strategy"
  },
  {
    "id": "night_of_full_moon",
    "label": "月圆之夜",
    "category": "games",
    "keywords": "card roguelike"
  },
  {
    "id": "steam",
    "label": "Steam",
    "category": "games",
    "keywords": "pc game platform"
  },
  {
    "id": "xbox",
    "label": "Xbox",
    "category": "games",
    "keywords": "console game"
  },
  {
    "id": "playstation",
    "label": "PlayStation",
    "category": "games",
    "keywords": "console game"
  },
  {
    "id": "taptap",
    "label": "TapTap",
    "category": "games",
    "keywords": "game community"
  },
  {
    "id": "heybox",
    "label": "小黑盒",
    "category": "games",
    "keywords": "game steam"
  },
  {
    "id": "gamepad",
    "label": "游戏手柄",
    "category": "games",
    "keywords": "controller arcade"
  },
  {
    "id": "mini_games",
    "label": "小游戏",
    "category": "games",
    "keywords": "arcade casual"
  },
  {
    "id": "retro_emulator",
    "label": "复古模拟器",
    "category": "games",
    "keywords": "nes gba emulator"
  },
  {
    "id": "youtube",
    "label": "YouTube",
    "category": "video",
    "keywords": "video site stream"
  },
  {
    "id": "netflix",
    "label": "Netflix",
    "category": "video",
    "keywords": "movie tv stream"
  },
  {
    "id": "disney_plus",
    "label": "Disney+",
    "category": "video",
    "keywords": "movie stream"
  },
  {
    "id": "prime_video",
    "label": "Prime Video",
    "category": "video",
    "keywords": "movie stream"
  },
  {
    "id": "hulu",
    "label": "Hulu",
    "category": "video",
    "keywords": "tv stream"
  },
  {
    "id": "twitch",
    "label": "Twitch",
    "category": "video",
    "keywords": "live stream game"
  },
  {
    "id": "bilibili",
    "label": "哔哩哔哩 B站",
    "category": "video",
    "keywords": "video anime site"
  },
  {
    "id": "bilibili_blue",
    "label": "B站 (蓝色版)",
    "category": "video",
    "keywords": "video anime"
  },
  {
    "id": "acfun",
    "label": "AcFun",
    "category": "video",
    "keywords": "video anime"
  },
  {
    "id": "iqiyi",
    "label": "爱奇艺",
    "category": "video",
    "keywords": "video movie"
  },
  {
    "id": "tencent_video",
    "label": "腾讯视频",
    "category": "video",
    "keywords": "video movie"
  },
  {
    "id": "youku",
    "label": "优酷视频",
    "category": "video",
    "keywords": "video movie"
  },
  {
    "id": "mgtv",
    "label": "芒果TV",
    "category": "video",
    "keywords": "video tv"
  },
  {
    "id": "yangshipin",
    "label": "央视频",
    "category": "video",
    "keywords": "tv live"
  },
  {
    "id": "sohu_video",
    "label": "搜狐视频",
    "category": "video",
    "keywords": "video"
  },
  {
    "id": "xigua_video",
    "label": "西瓜视频",
    "category": "video",
    "keywords": "video"
  },
  {
    "id": "douyin",
    "label": "抖音",
    "category": "video",
    "keywords": "short video"
  },
  {
    "id": "tiktok",
    "label": "TikTok",
    "category": "video",
    "keywords": "short video"
  },
  {
    "id": "kuaishou",
    "label": "快手",
    "category": "video",
    "keywords": "short video"
  },
  {
    "id": "douyu",
    "label": "斗鱼直播",
    "category": "video",
    "keywords": "live stream"
  },
  {
    "id": "huya",
    "label": "虎牙直播",
    "category": "video",
    "keywords": "live stream"
  },
  {
    "id": "hanju_tv",
    "label": "韩剧TV",
    "category": "video",
    "keywords": "drama video"
  },
  {
    "id": "renren_video",
    "label": "人人视频",
    "category": "video",
    "keywords": "drama movie"
  },
  {
    "id": "filmly_popcorn",
    "label": "网易爆米花",
    "category": "video",
    "keywords": "media library"
  },
  {
    "id": "douban_movie",
    "label": "豆瓣电影",
    "category": "video",
    "keywords": "movie film"
  },
  {
    "id": "maoyan",
    "label": "猫眼电影",
    "category": "video",
    "keywords": "movie ticket"
  },
  {
    "id": "eyepetizer",
    "label": "开眼视频",
    "category": "video",
    "keywords": "short film"
  },
  {
    "id": "plex",
    "label": "Plex 影音库",
    "category": "video",
    "keywords": "media server nas"
  },
  {
    "id": "chromecast",
    "label": "Chromecast 投屏",
    "category": "video",
    "keywords": "cast tv"
  },
  {
    "id": "film_reel",
    "label": "电影胶片",
    "category": "video",
    "keywords": "movie video"
  },
  {
    "id": "vlc",
    "label": "VLC 播放器",
    "category": "video",
    "keywords": "video player"
  },
  {
    "id": "mx_player",
    "label": "MX Player",
    "category": "video",
    "keywords": "video player"
  },
  {
    "id": "video_player",
    "label": "本地视频",
    "category": "video",
    "keywords": "video media"
  },
  {
    "id": "video_smartisan",
    "label": "视频 (锤子原版)",
    "category": "video",
    "keywords": "video clapperboard"
  },
  {
    "id": "screen_cast",
    "label": "乐播投屏",
    "category": "video",
    "keywords": "cast mirror"
  },
  {
    "id": "spotify",
    "label": "Spotify",
    "category": "music",
    "keywords": "music stream"
  },
  {
    "id": "apple_music",
    "label": "Apple Music",
    "category": "music",
    "keywords": "music stream"
  },
  {
    "id": "youtube_music",
    "label": "YouTube Music",
    "category": "music",
    "keywords": "music stream"
  },
  {
    "id": "soundcloud",
    "label": "SoundCloud",
    "category": "music",
    "keywords": "music audio"
  },
  {
    "id": "netease_music",
    "label": "网易云音乐",
    "category": "music",
    "keywords": "music vinyl"
  },
  {
    "id": "qq_music",
    "label": "QQ音乐",
    "category": "music",
    "keywords": "music"
  },
  {
    "id": "qishui_music",
    "label": "汽水音乐",
    "category": "music",
    "keywords": "music"
  },
  {
    "id": "kugou",
    "label": "酷狗音乐",
    "category": "music",
    "keywords": "music"
  },
  {
    "id": "kuwo",
    "label": "酷我音乐",
    "category": "music",
    "keywords": "music"
  },
  {
    "id": "xiami",
    "label": "虾米音乐",
    "category": "music",
    "keywords": "music"
  },
  {
    "id": "hiby_music",
    "label": "海贝音乐",
    "category": "music",
    "keywords": "hifi audio"
  },
  {
    "id": "salt_player",
    "label": "椒盐音乐",
    "category": "music",
    "keywords": "local music"
  },
  {
    "id": "musicfree",
    "label": "MusicFree",
    "category": "music",
    "keywords": "music player"
  },
  {
    "id": "shazam",
    "label": "Shazam 识曲",
    "category": "music",
    "keywords": "music recognize"
  },
  {
    "id": "music_player",
    "label": "音乐播放器",
    "category": "music",
    "keywords": "music audio"
  },
  {
    "id": "headphones_music",
    "label": "耳机/音乐",
    "category": "music",
    "keywords": "audio headphones"
  },
  {
    "id": "fm_radio",
    "label": "收音机 FM",
    "category": "music",
    "keywords": "radio audio"
  },
  {
    "id": "fm_radio_smartisan",
    "label": "收音机 (锤子原版)",
    "category": "music",
    "keywords": "radio"
  },
  {
    "id": "xiaoyuzhou",
    "label": "小宇宙播客",
    "category": "music",
    "keywords": "podcast audio"
  },
  {
    "id": "ximalaya",
    "label": "喜马拉雅",
    "category": "music",
    "keywords": "podcast audiobook"
  },
  {
    "id": "qingting_fm",
    "label": "蜻蜓FM",
    "category": "music",
    "keywords": "radio podcast"
  },
  {
    "id": "douban_fm",
    "label": "豆瓣FM",
    "category": "music",
    "keywords": "radio music"
  },
  {
    "id": "moon_fm",
    "label": "Moon FM",
    "category": "music",
    "keywords": "podcast"
  },
  {
    "id": "podcast",
    "label": "Podcast 播客",
    "category": "music",
    "keywords": "podcast rss"
  },
  {
    "id": "zhihu",
    "label": "知乎",
    "category": "web_social",
    "keywords": "qa community site"
  },
  {
    "id": "zhihu_daily",
    "label": "知乎日报",
    "category": "web_social",
    "keywords": "news reading"
  },
  {
    "id": "douban",
    "label": "豆瓣",
    "category": "web_social",
    "keywords": "book movie site"
  },
  {
    "id": "xiaohongshu",
    "label": "小红书",
    "category": "web_social",
    "keywords": "social notes"
  },
  {
    "id": "weibo",
    "label": "微博",
    "category": "web_social",
    "keywords": "social feed"
  },
  {
    "id": "twitter",
    "label": "Twitter / X",
    "category": "web_social",
    "keywords": "social site"
  },
  {
    "id": "reddit",
    "label": "Reddit",
    "category": "web_social",
    "keywords": "forum community"
  },
  {
    "id": "instagram",
    "label": "Instagram",
    "category": "web_social",
    "keywords": "photo social"
  },
  {
    "id": "pinterest",
    "label": "Pinterest",
    "category": "web_social",
    "keywords": "design pin board"
  },
  {
    "id": "pixiv",
    "label": "Pixiv",
    "category": "web_social",
    "keywords": "art anime site"
  },
  {
    "id": "tumblr",
    "label": "Tumblr",
    "category": "web_social",
    "keywords": "blog social"
  },
  {
    "id": "facebook",
    "label": "Facebook",
    "category": "web_social",
    "keywords": "social site"
  },
  {
    "id": "linkedin",
    "label": "LinkedIn",
    "category": "web_social",
    "keywords": "career network"
  },
  {
    "id": "telegram",
    "label": "Telegram",
    "category": "web_social",
    "keywords": "chat im"
  },
  {
    "id": "whatsapp",
    "label": "WhatsApp",
    "category": "web_social",
    "keywords": "chat im"
  },
  {
    "id": "line_chat",
    "label": "LINE",
    "category": "web_social",
    "keywords": "chat im"
  },
  {
    "id": "wechat",
    "label": "微信",
    "category": "web_social",
    "keywords": "chat im"
  },
  {
    "id": "qq",
    "label": "QQ",
    "category": "web_social",
    "keywords": "chat im"
  },
  {
    "id": "sspai",
    "label": "少数派",
    "category": "web_social",
    "keywords": "tech article"
  },
  {
    "id": "jike",
    "label": "即刻",
    "category": "web_social",
    "keywords": "community"
  },
  {
    "id": "ithome",
    "label": "IT之家",
    "category": "web_social",
    "keywords": "tech news"
  },
  {
    "id": "36kr",
    "label": "36氪",
    "category": "web_social",
    "keywords": "tech business"
  },
  {
    "id": "huxiu",
    "label": "虎嗅",
    "category": "web_social",
    "keywords": "tech news"
  },
  {
    "id": "ifanr",
    "label": "爱范儿",
    "category": "web_social",
    "keywords": "tech design"
  },
  {
    "id": "dgtle",
    "label": "数字尾巴",
    "category": "web_social",
    "keywords": "gadget photo"
  },
  {
    "id": "gcores",
    "label": "机核",
    "category": "web_social",
    "keywords": "game culture"
  },
  {
    "id": "jandan",
    "label": "煎蛋",
    "category": "web_social",
    "keywords": "fun site"
  },
  {
    "id": "chouti",
    "label": "抽屉新热榜",
    "category": "web_social",
    "keywords": "news aggregator"
  },
  {
    "id": "hupu",
    "label": "虎扑",
    "category": "web_social",
    "keywords": "sports forum"
  },
  {
    "id": "dongqiudi",
    "label": "懂球帝",
    "category": "web_social",
    "keywords": "football sports"
  },
  {
    "id": "tieba",
    "label": "百度贴吧",
    "category": "web_social",
    "keywords": "forum"
  },
  {
    "id": "baidu",
    "label": "百度",
    "category": "web_social",
    "keywords": "search site"
  },
  {
    "id": "bing",
    "label": "Bing",
    "category": "web_social",
    "keywords": "search site"
  },
  {
    "id": "google",
    "label": "Google",
    "category": "web_social",
    "keywords": "search site"
  },
  {
    "id": "wikipedia",
    "label": "维基百科",
    "category": "web_social",
    "keywords": "wiki encyclopedia"
  },
  {
    "id": "cnki",
    "label": "知网",
    "category": "web_social",
    "keywords": "paper academic"
  },
  {
    "id": "allhistory",
    "label": "全历史",
    "category": "web_social",
    "keywords": "history map"
  },
  {
    "id": "allknowledge",
    "label": "全知识",
    "category": "web_social",
    "keywords": "knowledge graph"
  },
  {
    "id": "gushiwen",
    "label": "古诗文网",
    "category": "web_social",
    "keywords": "poetry literature"
  },
  {
    "id": "natgeo",
    "label": "国家地理",
    "category": "web_social",
    "keywords": "magazine photo"
  },
  {
    "id": "ted",
    "label": "TED",
    "category": "web_social",
    "keywords": "talks video"
  },
  {
    "id": "dedao",
    "label": "得到",
    "category": "web_social",
    "keywords": "learning audio"
  },
  {
    "id": "mooc",
    "label": "中国大学MOOC",
    "category": "web_social",
    "keywords": "course study"
  },
  {
    "id": "open_course",
    "label": "网易公开课",
    "category": "web_social",
    "keywords": "course video"
  },
  {
    "id": "feedly",
    "label": "Feedly RSS",
    "category": "web_social",
    "keywords": "rss reader news"
  },
  {
    "id": "flipboard",
    "label": "Flipboard",
    "category": "web_social",
    "keywords": "magazine news"
  },
  {
    "id": "bbc_news",
    "label": "BBC News",
    "category": "web_social",
    "keywords": "news site"
  },
  {
    "id": "nytimes",
    "label": "NYTimes",
    "category": "web_social",
    "keywords": "news site"
  },
  {
    "id": "cnn",
    "label": "CNN",
    "category": "web_social",
    "keywords": "news site"
  },
  {
    "id": "thepaper",
    "label": "澎湃新闻",
    "category": "web_social",
    "keywords": "news"
  },
  {
    "id": "caixin",
    "label": "财新",
    "category": "web_social",
    "keywords": "news finance"
  },
  {
    "id": "cls_news",
    "label": "财联社",
    "category": "web_social",
    "keywords": "news finance"
  },
  {
    "id": "weread",
    "label": "微信读书",
    "category": "web_social",
    "keywords": "book reader"
  },
  {
    "id": "kindle",
    "label": "Kindle",
    "category": "web_social",
    "keywords": "ebook reader"
  },
  {
    "id": "duokan",
    "label": "多看阅读",
    "category": "web_social",
    "keywords": "ebook reader"
  },
  {
    "id": "douban_read",
    "label": "豆瓣阅读",
    "category": "web_social",
    "keywords": "book reader"
  },
  {
    "id": "qidian",
    "label": "起点读书",
    "category": "web_social",
    "keywords": "novel book"
  },
  {
    "id": "moon_reader",
    "label": "静读天下",
    "category": "web_social",
    "keywords": "ebook epub"
  },
  {
    "id": "legado_reader",
    "label": "阅读",
    "category": "web_social",
    "keywords": "book reader"
  },
  {
    "id": "book_excerpt",
    "label": "纸间书摘",
    "category": "web_social",
    "keywords": "book quotes"
  },
  {
    "id": "digital_library",
    "label": "数字图书馆",
    "category": "web_social",
    "keywords": "library books"
  },
  {
    "id": "jianshu",
    "label": "简书",
    "category": "web_social",
    "keywords": "blog writing"
  },
  {
    "id": "one_reading",
    "label": "一个 ONE",
    "category": "web_social",
    "keywords": "reading art"
  },
  {
    "id": "imuseum",
    "label": "iMuseum 展览",
    "category": "web_social",
    "keywords": "art museum"
  },
  {
    "id": "xiachufang",
    "label": "下厨房",
    "category": "web_social",
    "keywords": "recipe cook"
  },
  {
    "id": "afdian",
    "label": "爱发电",
    "category": "web_social",
    "keywords": "creator sponsor"
  },
  {
    "id": "nutstore",
    "label": "坚果云",
    "category": "cloud_net",
    "keywords": "cloud sync"
  },
  {
    "id": "aliyundrive",
    "label": "阿里云盘",
    "category": "cloud_net",
    "keywords": "cloud drive"
  },
  {
    "id": "baidudrive",
    "label": "百度网盘",
    "category": "cloud_net",
    "keywords": "cloud drive"
  },
  {
    "id": "drive_123",
    "label": "123云盘",
    "category": "cloud_net",
    "keywords": "cloud drive"
  },
  {
    "id": "drive_115",
    "label": "115网盘",
    "category": "cloud_net",
    "keywords": "cloud drive"
  },
  {
    "id": "lanzou",
    "label": "蓝奏云",
    "category": "cloud_net",
    "keywords": "cloud share"
  },
  {
    "id": "tianyi_drive",
    "label": "天翼云盘",
    "category": "cloud_net",
    "keywords": "cloud drive"
  },
  {
    "id": "weiyun",
    "label": "腾讯微云",
    "category": "cloud_net",
    "keywords": "cloud drive"
  },
  {
    "id": "onedrive",
    "label": "OneDrive",
    "category": "cloud_net",
    "keywords": "cloud drive"
  },
  {
    "id": "google_drive",
    "label": "Google Drive",
    "category": "cloud_net",
    "keywords": "cloud drive"
  },
  {
    "id": "synology_nas",
    "label": "群晖 NAS",
    "category": "cloud_net",
    "keywords": "nas server"
  },
  {
    "id": "ugreen_nas",
    "label": "绿联云 NAS",
    "category": "cloud_net",
    "keywords": "nas server"
  },
  {
    "id": "fnos_nas",
    "label": "飞牛 NAS",
    "category": "cloud_net",
    "keywords": "nas server"
  },
  {
    "id": "ds_file",
    "label": "DS File",
    "category": "cloud_net",
    "keywords": "nas file"
  },
  {
    "id": "handshaker",
    "label": "HandShaker 传输",
    "category": "cloud_net",
    "keywords": "lan transfer relay sync"
  },
  {
    "id": "local_share",
    "label": "互传",
    "category": "cloud_net",
    "keywords": "lan transfer relay"
  },
  {
    "id": "zapya",
    "label": "快牙快传",
    "category": "cloud_net",
    "keywords": "lan transfer"
  },
  {
    "id": "cloud_drive",
    "label": "云盘",
    "category": "cloud_net",
    "keywords": "cloud storage"
  },
  {
    "id": "dropbox",
    "label": "Dropbox",
    "category": "cloud_net",
    "keywords": "cloud sync"
  }
] as const;

export const SPARK_SKEUO_ICON_MAP: ReadonlyMap<string, SparkSkeuoIconEntry> = new Map(
  SPARK_SKEUO_ICONS.map((entry) => [entry.id, entry]),
);

export function formatSkeuoIconValue(id: string): string {
  const clean = id.trim().replace(/^skeuo:/i, '');
  return `${SPARK_SKEUO_ICON_PREFIX}${clean}`;
}

export function parseSkeuoIconId(raw?: string | null): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  if (!trimmed.toLowerCase().startsWith(SPARK_SKEUO_ICON_PREFIX)) return null;
  const id = trimmed.slice(SPARK_SKEUO_ICON_PREFIX.length).trim();
  return id && SPARK_SKEUO_ICON_MAP.has(id) ? id : null;
}

export function isSkeuoIcon(raw?: string | null): boolean {
  return parseSkeuoIconId(raw) !== null;
}

export function getSkeuoIconUrl(id: string): string {
  const base = (import.meta.env.BASE_URL || '/').replace(/\/+$/, '');
  return `${base}/spark-icons/skeuo/${id}.webp`;
}

export function searchSkeuoIcons(
  query: string,
  category: SparkSkeuoCategoryId | 'all' = 'all',
): readonly SparkSkeuoIconEntry[] {
  const q = query.trim().toLowerCase();
  return SPARK_SKEUO_ICONS.filter((entry) => {
    if (category !== 'all' && entry.category !== category) return false;
    if (!q) return true;
    const haystack = `${entry.label} ${entry.id} ${entry.keywords}`.toLowerCase();
    return q.split(/\s+/).every((part) => haystack.includes(part));
  });
}

interface KeywordRule {
  readonly pattern: RegExp;
  readonly ids: readonly string[];
}

const RECOMMENDATION_RULES: readonly KeywordRule[] = [
  { pattern: /五子棋|围棋|gomoku|gobang|\bgo\b/i, ids: ['weiqi_gomoku', 'chinese_chess', 'junqi', 'gamepad'] },
  { pattern: /军棋|陆军棋|junqi/i, ids: ['junqi', 'chinese_chess', 'weiqi_gomoku', 'sanguosha'] },
  { pattern: /象棋|chess|棋/i, ids: ['chinese_chess', 'weiqi_gomoku', 'junqi', 'mahjong'] },
  { pattern: /番茄|pomodoro|专注|倒计时|timer/i, ids: ['pomodoro_todo', 'clock', 'forest_focus', 'tide_focus'] },
  { pattern: /暂存|图板|相册|截图|图片|照片|image|photo|gallery|snap/i, ids: ['gallery', 'polaroid', 'mockup_shot', 'gallery_alt'] },
  { pattern: /局域网|接力|互传|传输|扫码|lan|relay|share|transfer/i, ids: ['fing_network', 'local_share', 'handshaker', 'scan_qr'] },
  { pattern: /正则|终端|代码|regex|code|terminal|cli|json|api|sql/i, ids: ['terminal', 'github', 'coding_lion', 'search'] },
  { pattern: /token|成本|计算|算|记账|钱|费用|calc|cost|price|budget/i, ids: ['calculator', 'wallet', 'qianji_ledger', 'scientific_calc'] },
  { pattern: /ppt|幻灯片|演示|slide|deck|presentation/i, ids: ['ms_ppt', 'canva', 'figma', 'wps_office'] },
  { pattern: /便签|笔记|日记|写作|markdown|note|memo|wiki/i, ids: ['notes', 'obsidian', 'notion', 'pure_writer'] },
  { pattern: /待办|清单|任务|todo|task|checklist/i, ids: ['todo_list', 'ticktick', 'ms_todo', 'pomodoro_todo'] },
  { pattern: /视频|影视|电影|直播|video|movie|stream|youtube|bilibili/i, ids: ['bilibili', 'youtube', 'netflix', 'video_player'] },
  { pattern: /音乐|播客|电台|听歌|music|audio|podcast|spotify/i, ids: ['spotify', 'netease_music', 'music_player', 'xiaoyuzhou'] },
  { pattern: /天气|weather|气象/i, ids: ['weather', 'caiyun_weather', 'moji_weather', 'sun_moon'] },
  { pattern: /翻译|词典|英语|单词|translate|dict/i, ids: ['translate', 'youdao_dict', 'eudic', 'duolingo'] },
  { pattern: /ai|gpt|大模型|对话|智能|llm|chat|agent/i, ids: ['chatgpt', 'gemini', 'deepseek', 'copilot'] },
  { pattern: /日历|日程|倒数|calendar|schedule/i, ids: ['calendar', 'countdown_days', 'perpetual_calendar', 'timetable'] },
  { pattern: /设计|画板|调色|修图|design|draw|color|canvas/i, ids: ['figma', 'sketchpad', 'color_palette', 'snapseed'] },
  { pattern: /文件|压缩|网盘|云盘|nas|file|zip|cloud/i, ids: ['file_manager', 'zarchiver', 'aliyundrive', 'synology_nas'] },
];

const FALLBACK_RECOMMENDED_IDS = [
  'toolbox',
  'calculator',
  'notes',
  'clock',
  'terminal',
  'gallery',
  'pomodoro_todo',
  'weiqi_gomoku',
] as const;

export function recommendSkeuoIcons(
  contextText: string,
  limit = 8,
): readonly SparkSkeuoIconEntry[] {
  const text = contextText.trim();
  const pickedIds: string[] = [];
  const seen = new Set<string>();

  const pushId = (id: string) => {
    if (seen.has(id) || !SPARK_SKEUO_ICON_MAP.has(id)) return;
    seen.add(id);
    pickedIds.push(id);
  };

  if (text) {
    for (const rule of RECOMMENDATION_RULES) {
      if (rule.pattern.test(text)) {
        for (const id of rule.ids) pushId(id);
      }
    }
    const lower = text.toLowerCase();
    for (const entry of SPARK_SKEUO_ICONS) {
      if (pickedIds.length >= limit) break;
      if (
        lower.includes(entry.label.toLowerCase())
        || entry.keywords.toLowerCase().split(/\s+/).some((kw) => kw.length >= 3 && lower.includes(kw))
      ) {
        pushId(entry.id);
      }
    }
  }

  for (const id of FALLBACK_RECOMMENDED_IDS) {
    if (pickedIds.length >= limit) break;
    pushId(id);
  }

  return pickedIds
    .slice(0, limit)
    .map((id) => SPARK_SKEUO_ICON_MAP.get(id)!)
    .filter(Boolean);
}
