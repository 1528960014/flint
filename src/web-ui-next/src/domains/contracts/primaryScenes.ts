/** Shared by the lazy registry, rail, title bar and command palette. */
export const PRIMARY_SCENES = [
  {
    id: 'home', label: '首页', title: '场景 · 首页 (Personal Overview)',
    subtitle: '查看用量账本与助理活动', keywords: ['home', 'overview', '首页', '个人概览', '用量'],
  },
  {
    id: 'assistants', label: '助理', title: '场景 · 助理工作台',
    subtitle: '查看助理、配置人格或打开对话', keywords: ['assistant', 'persona', '助理', '助手', '人格'],
  },
  {
    id: 'memory', label: '记忆', title: '场景 · 记忆工作台 (Memory 2.0)',
    subtitle: '查找、编辑和整理记忆', keywords: ['memory', '记忆', '检索', '归并'],
  },
  {
    id: 'chat', label: '对话',
    title: '场景 · 对话 (Chat)',
    subtitle: '返回 AI 对话工作区',
    keywords: ['scene', 'chat', '对话', '聊天'],
  },
  {
    id: 'editor', label: '编辑器',
    title: '场景 · 代码编辑器 (Monaco)',
    subtitle: '浏览工作区文件树、编辑代码与对比 Diff',
    keywords: ['scene', 'editor', 'monaco', 'code', 'file', '编辑器', '代码', '文件'],
  },
  {
    id: 'git', label: 'Git',
    title: '场景 · Git与Worktree',
    subtitle: '暂存变更、提交代码、切换分支与管理 Worktree',
    keywords: ['scene', 'git', 'worktree', 'branch', 'commit', 'diff', '分支', '暂存'],
  },
  {
    id: 'terminal', label: '终端',
    title: '场景 · 交互式终端 (xterm)',
    subtitle: '多标签 PTY 终端与 WebGL/DOM 自适应渲染',
    keywords: ['scene', 'terminal', 'shell', 'pty', 'xterm', '终端', '命令行'],
  },
  {
    id: 'super-agent', label: 'Super Agent',
    title: '场景 · Super Agent工作台',
    subtitle: '任务编排 DAG、待审批队列与主动巡检告警',
    keywords: ['scene', 'super-agent', 'orchestration', 'chief', 'approval', 'dag', '编排', '审批'],
  },
  {
    id: 'operations', label: '工作区工具', title: '场景 · 工作区工具', subtitle: '任务账本、自动化、写操作快照与隔离预览',
    keywords: ['items','cron','automations','snapshot','browser','自定义 Agent','任务账本','快照','定时'],
  },
  {
    id: 'sparks', label: 'Sparks',
    title: '场景 · Sparks与扩展能力',
    subtitle: 'Spark 迷你应用、Skills 与 MCP/助手管理',
    keywords: ['scene', 'sparks', 'skills', 'mcp', 'miniapp', '技能', '扩展'],
  },
] as const;

export type PrimarySceneId = (typeof PRIMARY_SCENES)[number]['id'];
