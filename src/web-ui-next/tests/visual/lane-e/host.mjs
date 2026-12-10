// Additive fixture on the existing tests/visual memory transport. No native host or disk.
export function installLaneE({mode, skinId = mode === 'light' ? 'flint-paper' : 'flint-obsidian'}) {
  globalThis.__OPENBITFUN_BOOTSTRAP_APPEARANCE__ = { id: skinId, isLight: mode === 'light' };
  const assistants = ['摘录', '校对'].map((name, i) => ({
    id: 'desk-' + i, name, kind: 'assistant', workspaceKind: 'assistant', rootPath: '/fixture/desk-' + i,
    description: ['整理阅读摘录与出处。', '核对引文、日期与术语。'][i], harnessType: 'Standard',
  }));
  const entries = ['引用格式', '语言偏好', '交付清单'].map((title, i) => ({
    id: 'memo-' + i, title, text: ['保留页码和版本，方便复核。', '标题简明，保留原文中的缩写。', '先核对变更，再记录结论。'][i],
    scope: 'global', durability: 'evergreen', tags: ['写作'], pinned: false,
    createdAt: '2026-12-08', updatedAt: '2026-12-09',
  }));
  const sparks = ['摘录本', '计时器', '阅读索引'].map((name, i) => ({
    id: 'tool-' + i, name, description: ['随手记下灵感与片段。','为下一次专注计时。','查找已收藏的章节。'][i],
    version: '1.0', icon: ['note','timer','document'][i], pinned: i !== 1,
  }));
  const host = globalThis.__FLINT_DESKTOP_HOST__.transport;
  const base = host.invoke.bind(host);
  host.invoke = async (command, args) => {
    const q = args?.request ?? {};
    switch (command) {
      case 'get_all_config': return { appearance: { skinId, mode } };
      case 'initialize_workspace_startup_state': return { ...(await base(command,args)), assistantWorkspaces:assistants };
      case 'get_assistant_workspaces': return assistants;
      case 'read_file_content':
        if (/^\/fixture\/desk-[01]\/(IDENTITY|USER|SOUL)\.md$/.test(q.filePath)) return '# ' + assistants.find(a => a.id === q.workspaceId).name + '\n\n记录来源，区分事实与推断。';
        break;
      case 'get_token_usage_statistics': {
        const trend = [];
        for (let ms = Date.parse(q.start); ms <= Date.parse(q.end); ms += 86400000) {
          const n = Math.floor(ms / 86400000) % 11;
          if (n > 2) trend.push({ bucket: new Date(ms).toISOString(), totalTokens: n * 240 });
        }
        const totalTokens = trend.reduce((n, d) => n + d.totalTokens, 0);
        return { trend, totalTokens, totalRequests: trend.length, totalSessions: 3, granularity: 'day',
          totalInputTokens: totalTokens / 2, totalCacheReportedInputTokens: totalTokens / 2, totalCachedTokens: totalTokens / 4,
          mainTokens: totalTokens, byAssistant: [], byChannel: [], byAssistantChannel: [],
          hourOfDay: Array.from({ length: 24 }, (_, i) => (i % 4) * totalTokens / 36) };
      }
      case 'search_session_content': return { hits: [], truncated: false };
      case 'memory_workbench_list':
        return { entries: [...entries].sort((a,b) => +b.pinned - +a.pinned),
          scopes: [{ id: 'global', entryCount: entries.length, evergreenCount: entries.length, episodicCount: 0 }], generatedAt: '2026-12-10' };
      case 'memory_workbench_update_entry': return Object.assign(entries.find(e => e.id === q.id), q.patch);
      case 'flint_spark_list': return sparks;
      case 'flint_spark_worker': if (q.op === 'listRunning') return ['tool-1']; break;
      case 'get_skill_configs': case 'get_mcp_servers': return [];
      case 'get_global_skill_settings': return { globallyDisabledUserSkillKeys: [], globallyDisabledProjectSkillKeys: [] };
    }
    return base(command, args);
  };
}
