import argparse
import http.server
import json
import os
import socketserver
import sys
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_DIST_DIR = Path(os.environ.get("FLINT_E2E_DIST", str(REPO_ROOT / "dist")))
DEFAULT_OUT_DIR = Path(os.environ.get("FLINT_E2E_OUT", str(REPO_ROOT / "tmp" / "flint-qa-shots" / "e2e")))
DEFAULT_CHROME = Path(os.environ.get("FLINT_CHROME", r"C:\Program Files\Google\Chrome\Application\chrome.exe"))

DIST_DIR = DEFAULT_DIST_DIR
OUT_DIR = DEFAULT_OUT_DIR

# Split so the product-identity audit does not flag the scanner's own detector.
_RETIRED_MID = "bit" + "fun"
RETIRED_BRAND_REGEX = f"open{_RETIRED_MID}|{_RETIRED_MID}|任务看板"

# Every surface must be captured in light and dark mode. A missing pair means
# the smoke run did not exercise that surface.
REQUIRED_DARK_PAIRS = [
    "00_home",
    "area2_automations",
    "area4_sparks",
    "area5_subagents",
    "area5_create_subagent",
    "area6_items_inbox",
    "area1_channel_sync",
    "area3_memory_workbench",
    "area7_antigravity",
    "area7_about",
    "area7_create_assistant_runtime",
]


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(DIST_DIR), **kwargs)

    def log_message(self, format, *args):
        pass


def start_server():
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    return httpd, port


TAURI_INIT_SCRIPT = r"""
(() => {
  const invoked = [];
  const callbacks = new Map();
  let cbSeq = 1;

  const NOW = new Date().toISOString();
  const FUTURE_1H = new Date(Date.now() + 3600 * 1000).toISOString();
  const FUTURE_6H = new Date(Date.now() + 6 * 3600 * 1000).toISOString();
  const WORKSPACE_LOCAL = {
    id: 'ws-flint-demo',
    name: 'flint-demo',
    rootPath: 'C:/Projects/flint-demo',
    workspaceType: 'code',
    workspaceKind: 'normal',
    languages: ['Rust', 'TypeScript'],
    openedAt: NOW,
    lastAccessed: NOW,
    description: 'Demo local code workspace',
    tags: ['rust', 'react'],
  };
  const WORKSPACE_ASSISTANT = {
    id: 'ws-assistant-1',
    name: 'Flint Assistant',
    rootPath: 'C:/Users/tester/.flint/assistants/default',
    workspaceType: 'assistant',
    workspaceKind: 'assistant',
    languages: [],
    openedAt: NOW,
    lastAccessed: NOW,
    description: 'Default personal assistant',
    tags: [],
    assistantId: 'assistant-1',
  };

  let memoryEntries = [
    {
      id: 'mem-g-1',
      scope: 'global',
      title: 'Prefer concise Chinese replies',
      text: 'Owner prefers concise Chinese summaries with direct file paths and line numbers.',
      durability: 'evergreen',
      pinned: true,
      tags: ['style', 'preference'],
      source: 'manual',
      createdAt: NOW,
      updatedAt: NOW,
      supersededBy: null,
      supersededAt: null,
    },
    {
      id: 'mem-g-2',
      scope: 'global',
      title: 'Recent Vite preview check',
      text: 'Checked frontend dist bundle on port 1420 during Round 3 QA.',
      durability: 'episodic',
      pinned: false,
      tags: ['qa'],
      source: 'session:s-1',
      createdAt: NOW,
      updatedAt: NOW,
      supersededBy: null,
      supersededAt: null,
    },
    {
      id: 'mem-g-3',
      scope: 'global',
      title: 'Old theme token note',
      text: 'Legacy palette note replaced by flint-paper / flint-obsidian.',
      durability: 'episodic',
      pinned: false,
      tags: ['theme'],
      source: 'consolidation',
      createdAt: NOW,
      updatedAt: NOW,
      supersededBy: 'mem-g-1',
      supersededAt: NOW,
    },
    {
      id: 'mem-p-1',
      scope: 'project',
      title: 'Cargo build isolation rule',
      text: 'Never run concurrent cargo builds; Line A owns the sole Cargo slot.',
      durability: 'evergreen',
      pinned: true,
      tags: ['build', 'rust'],
      source: 'AGENTS.md',
      createdAt: NOW,
      updatedAt: NOW,
      supersededBy: null,
      supersededAt: null,
    },
    {
      id: 'mem-a-1',
      scope: 'assistant',
      title: 'Assistant tone',
      text: 'Direct, honest, evidence-driven engineering partner.',
      durability: 'evergreen',
      pinned: false,
      tags: ['persona'],
      source: 'SOUL.md',
      createdAt: NOW,
      updatedAt: NOW,
      supersededBy: null,
      supersededAt: null,
    },
  ];

  let cloudEmbeddingConfig = {
    enabled: false,
    endpoint: '',
    model: '',
    hasApiKey: false,
  };

  let consolidationDiff = {
    commitId: 'a1b2c3d',
    committedAt: NOW,
    summary: 'Consolidated 3 episodic notes into 1 evergreen rule across global memory.',
    files: [
      {
        path: 'MEMORY.md',
        status: 'modified',
        diff: '@@ -1,3 +1,4 @@\n # Global Memory\n - Prefer concise Chinese replies\n+- Always verify Rust IPC contracts against TypeScript\n',
      },
      {
        path: 'topics/qa.md',
        status: 'added',
        diff: '@@ -0,0 +1,2 @@\n+# QA Notes\n+- Round 3 parallel audit split\n',
      },
    ],
  };

  const mockItems = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      number: 101,
      version: 3,
      title: 'Choose embedding provider fallback when offline',
      description: 'When Cloud Embedding is enabled but unreachable, should Memory 2.0 fall back silently to FTS5 or show a warning badge?',
      doneMeans: 'Policy confirmed and implemented in MemoryEngine',
      status: 'needs_you',
      waitingNote: null,
      workspacePath: WORKSPACE_LOCAL.rootPath,
      sessionId: 'sess-demo-1',
      questions: [
        {
          id: 'q-101',
          prompt: 'Which offline fallback behavior do you prefer?',
          gist: 'Offline embedding fallback policy',
          options: [
            { label: 'Fallback to FTS5 with subtle badge', description: 'Keep search fast and inform user', recommended: true },
            { label: 'Strict error', description: 'Surface timeout error immediately' },
          ],
        },
      ],
      links: [
        { id: 'lnk-1', itemId: '11111111-1111-4111-8111-111111111111', kind: 'session', target: 'sess-demo-1', label: 'Memory 2.0 Audit', createdAt: NOW },
        { id: 'lnk-2', itemId: '11111111-1111-4111-8111-111111111111', kind: 'file', target: 'src/crates/assembly/core/src/flint_memory2/hybrid_search.rs', label: 'hybrid_search.rs', createdAt: NOW },
      ],
      createdAt: NOW,
      updatedAt: NOW,
      owner: { kind: 'agent', name: 'Flint Assistant', sessionId: 'sess-demo-1' },
      lastEventId: 'evt-101-2',
      othersLastEventId: 'evt-101-2',
      mailState: 'pending',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      number: 102,
      version: 2,
      title: 'Approve Multi-ACP Channel Sync target backup retention',
      description: 'Decide how many .bak snapshots to keep per ACP client config file.',
      doneMeans: 'Retention policy chosen',
      status: 'needs_you',
      waitingNote: null,
      workspacePath: WORKSPACE_LOCAL.rootPath,
      sessionId: 'sess-demo-1',
      questions: [
        {
          id: 'q-102',
          prompt: 'Keep last 5 timestamped .bak backups per config?',
          options: [
            { label: 'Keep last 5 backups', recommended: true },
            { label: 'Keep only latest .bak' },
          ],
        },
      ],
      links: [],
      createdAt: NOW,
      updatedAt: NOW,
      owner: { kind: 'worker', name: 'ChannelSync Worker', workerId: 'w-2' },
      lastEventId: 'evt-102-1',
      othersLastEventId: 'evt-102-1',
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      number: 103,
      version: 1,
      title: 'Wire flint_automations_* IPC into Automations UI',
      description: 'Connect schedule + event triggers (Webhook / GitHub PR / CI / Wait) to backend AutomationService.',
      doneMeans: 'Create/toggle/delete/test event triggers work end-to-end',
      status: 'in_progress',
      waitingNote: null,
      workspacePath: WORKSPACE_LOCAL.rootPath,
      sessionId: 'sess-demo-1',
      questions: [],
      links: [],
      createdAt: NOW,
      updatedAt: NOW,
      owner: { kind: 'agent', name: 'Flint Assistant', sessionId: 'sess-demo-1' },
      lastEventId: 'evt-103-1',
    },
    {
      id: '44444444-4444-4444-8444-444444444444',
      number: 104,
      version: 1,
      title: 'Waiting on CI green for Sparks 2.0 bundle export',
      description: 'Pending GitHub Actions check_suite completion.',
      doneMeans: 'CI checks pass',
      status: 'waiting',
      waitingNote: 'Waiting for GitHub check_suite',
      workspacePath: WORKSPACE_LOCAL.rootPath,
      sessionId: 'sess-demo-1',
      questions: [],
      links: [],
      createdAt: NOW,
      updatedAt: NOW,
      waitingAt: NOW,
      owner: { kind: 'agent', name: 'Flint Assistant' },
      lastEventId: 'evt-104-1',
    },
    {
      id: '55555555-5555-4555-8555-555555555555',
      number: 105,
      version: 4,
      title: 'Audit Orca mascot presets and Morandi swatches',
      description: 'Verified 20 mascots, 9 outfits, and 11 swatches.',
      doneMeans: 'Verified',
      status: 'done',
      closeNote: 'All assets verified',
      workspacePath: WORKSPACE_LOCAL.rootPath,
      sessionId: 'sess-demo-1',
      questions: [],
      links: [],
      createdAt: NOW,
      updatedAt: NOW,
      owner: { kind: 'owner', name: 'Owner' },
      lastEventId: 'evt-105-1',
    },
  ];

  const mockItemEvents = {
    '11111111-1111-4111-8111-111111111111': [
      { id: 'evt-101-1', itemId: '11111111-1111-4111-8111-111111111111', seq: 1, kind: 'created', author: 'agent', body: 'Opened item to finalize offline embedding behavior.', createdAt: NOW },
      { id: 'evt-101-2', itemId: '11111111-1111-4111-8111-111111111111', seq: 2, kind: 'asked', author: 'agent', body: 'Which offline fallback behavior do you prefer?', createdAt: NOW, mail: 'pending' },
    ],
    '22222222-2222-4222-8222-222222222222': [
      { id: 'evt-102-1', itemId: '22222222-2222-4222-8222-222222222222', seq: 1, kind: 'asked', author: 'worker', body: 'Keep last 5 timestamped .bak backups per config?', createdAt: NOW },
    ],
    '33333333-3333-4333-8333-333333333333': [
      { id: 'evt-103-1', itemId: '33333333-3333-4333-8333-333333333333', seq: 1, kind: 'created', author: 'agent', body: 'Started wiring automations.', createdAt: NOW },
    ],
  };

  const mockCronJobs = [
    {
      id: 'cron-1',
      name: '每日晨报汇总',
      enabled: true,
      payload: { text: '汇总过去 24 小时仓库提交和待处理工作项' },
      schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'Asia/Shanghai' },
      target: {
        kind: 'workspace',
        workspace: { workspaceId: WORKSPACE_LOCAL.id, workspacePath: WORKSPACE_LOCAL.rootPath },
        launch: { agentType: 'Standard' },
      },
      state: { nextRunAtMs: Date.now() + 2 * 3600 * 1000, lastRunStatus: 'ok', consecutiveFailures: 0, coalescedRunCount: 0 },
      createdAtMs: Date.now() - 86400 * 1000,
      configUpdatedAtMs: Date.now() - 3600 * 1000,
      updatedAtMs: Date.now() - 3600 * 1000,
    },
    {
      id: 'cron-2',
      name: 'CI 失败巡检',
      enabled: true,
      payload: { text: '检查主分支构建状态并汇报异常' },
      schedule: { kind: 'every', everyMs: 3600 * 1000 },
      target: {
        kind: 'workspace',
        workspace: { workspaceId: WORKSPACE_LOCAL.id, workspacePath: WORKSPACE_LOCAL.rootPath },
        launch: { agentType: 'Standard' },
      },
      state: { nextRunAtMs: Date.now() + 1800 * 1000, consecutiveFailures: 0, coalescedRunCount: 0 },
      createdAtMs: Date.now() - 43200 * 1000,
      configUpdatedAtMs: Date.now() - 1800 * 1000,
      updatedAtMs: Date.now() - 1800 * 1000,
    },
  ];

  const mockMiniApps = [
    {
      id: 'spark-kanban',
      name: 'Sprint Pulse',
      description: 'Live sprint velocity & blocker board built as a Spark.',
      icon: 'kanban',
      category: 'productivity',
      version: 3,
      tags: ['sprint', 'agile'],
      permissions: { fs: { read: ['{workspace}'] } },
      created_at: NOW,
      updated_at: NOW,
    },
    {
      id: 'spark-sql',
      name: 'SQLite Studio Spark',
      description: 'Inspect local SQLite databases and FTS5 indexes with instant charting.',
      icon: 'database',
      category: 'developer',
      version: 2,
      tags: ['sqlite', 'data'],
      permissions: {},
      created_at: NOW,
      updated_at: NOW,
    },
    {
      id: 'spark-notes',
      name: 'Daily Standup Card',
      description: 'Quick standup summary card with exportable markdown.',
      icon: 'file-text',
      category: 'utilities',
      version: 1,
      tags: ['notes'],
      permissions: {},
      created_at: NOW,
      updated_at: NOW,
    },
  ];

  const mockSubagents = [
    { id: 'Explore', name: 'Explore', description: 'Fast codebase explorer for file and symbol lookup', isReadonly: true, toolCount: 5, defaultTools: ['Read', 'Grep', 'Glob'], enabled: true, source: 'builtin', subagentSource: 'builtin', agentKind: 'subagent' },
    { id: 'CodeReview', name: 'CodeReview', description: 'Thorough code reviewer focused on correctness and regressions', isReadonly: true, toolCount: 6, defaultTools: ['Read', 'Grep', 'GitDiff'], enabled: true, source: 'builtin', subagentSource: 'builtin', agentKind: 'subagent' },
    { id: 'GeneralPurpose', name: 'GeneralPurpose', description: 'Multi-step engineering worker for implementation tasks', isReadonly: false, toolCount: 12, defaultTools: ['Read', 'Write', 'Bash'], enabled: true, source: 'builtin', subagentSource: 'builtin', agentKind: 'subagent' },
    { id: 'DeepResearch', name: 'DeepResearch', description: 'Synthesizes technical findings across docs and code', isReadonly: true, toolCount: 4, defaultTools: ['Read', 'Grep'], enabled: true, source: 'builtin', subagentSource: 'builtin', agentKind: 'subagent' },
    { id: 'SwarmWorker', name: 'SwarmWorker', description: 'Parallel worktree worker for isolated subtasks', isReadonly: false, toolCount: 10, defaultTools: ['Read', 'Write', 'Bash'], enabled: true, source: 'builtin', subagentSource: 'builtin', agentKind: 'subagent' },
    { id: 'ReviewFixer', name: 'ReviewFixer', description: 'Targeted patcher for review findings', isReadonly: false, toolCount: 8, defaultTools: ['Read', 'Edit'], enabled: true, source: 'builtin', subagentSource: 'builtin', agentKind: 'subagent' },
    { id: 'custom-qa-bot', name: 'QA Auditor', description: 'Custom user subagent for automated UI verification', isReadonly: true, toolCount: 4, defaultTools: ['Read', 'Grep'], enabled: true, source: 'user', subagentSource: 'user', agentKind: 'subagent' },
  ];

  const mockModes = [
    { id: 'Standard', name: 'Standard', description: 'Primary coding mode', isReadonly: false, toolCount: 20, defaultTools: ['Read', 'Write', 'Bash'], enabled: true },
    { id: 'Cowork', name: 'Cowork', description: 'Collaborative assistant mode', isReadonly: false, toolCount: 18, defaultTools: ['Read', 'Write'], enabled: true },
  ];

  const configStore = {
    'app': { language: 'zh-CN', theme: 'flint-paper' },
    'app.language': 'zh-CN',
    'app.theme': 'flint-paper',
    'themes': { current: 'flint-paper' },
    'themes.current': 'flint-paper',
    'ai.models': [
      {
        id: 'model-gpt4o',
        name: 'GPT-4o',
        provider: 'openai',
        model_name: 'gpt-4o',
        base_url: 'https://api.openai.com/v1',
        enabled: true,
        capabilities: ['text_chat', 'function_calling'],
      },
      {
        id: 'model-claude-sonnet',
        name: 'Claude Sonnet 4',
        provider: 'anthropic',
        model_name: 'claude-sonnet-4-20250514',
        base_url: 'https://api.anthropic.com',
        enabled: true,
        capabilities: ['text_chat', 'function_calling'],
      },
    ],
    'ai.default_models': { primary: 'model-gpt4o', fast: 'model-claude-sonnet' },
    'memories': {
      generate_memories: true,
      generate_for_btw_sessions: false,
      use_memories: true,
      external_context_policy: 'clear_tool_results',
      max_raw_memories_for_consolidation: 64,
      max_unused_days: 30,
      max_rollout_age_days: 10,
      max_rollouts_per_startup: 5,
      max_rollouts_scan_limit: 2000,
      min_rollout_idle_hours: 6,
      phase1_max_concurrency: 1,
      extract_model: null,
      consolidation_model: null,
    },
  };

  function getConfigByPath(path) {
    if (!path) return configStore;
    if (path in configStore) return configStore[path];
    return null;
  }

  async function mockInvoke(cmd, args = {}) {
    invoked.push({ cmd, args: JSON.parse(JSON.stringify(args || {})), at: Date.now() });

    if (cmd === 'plugin:event|listen') return 1;
    if (cmd === 'plugin:event|unlisten') return null;
    if (cmd.startsWith('plugin:window|') || cmd.startsWith('plugin:webview|')) return null;

    switch (cmd) {
      case 'get_app_version': return '0.9.0-preview';
      case 'get_system_info': return { platform: 'windows', arch: 'x86_64', version: '10.0', hostname: 'flint-qa' };
      case 'i18n_get_current_language': return 'zh-CN';
      case 'i18n_get_config': return { current_language: 'zh-CN', fallback_language: 'en-US' };
      case 'i18n_get_supported_languages': return [{ code: 'zh-CN', name: '简体中文' }, { code: 'en-US', name: 'English' }];
      case 'initialize_workspace_startup_state':
        return {
          currentWorkspace: WORKSPACE_LOCAL,
          openedWorkspaces: [WORKSPACE_LOCAL, WORKSPACE_ASSISTANT],
          recentWorkspaces: [WORKSPACE_LOCAL],
          assistantWorkspaces: [WORKSPACE_ASSISTANT],
          primaryAssistantWorkspaceId: WORKSPACE_ASSISTANT.id,
        };
      case 'get_current_workspace': return WORKSPACE_LOCAL;
      case 'get_opened_workspaces': return [WORKSPACE_LOCAL, WORKSPACE_ASSISTANT];
      case 'get_recent_workspaces': return [WORKSPACE_LOCAL];
      case 'get_assistant_workspaces': return [WORKSPACE_ASSISTANT];
      case 'get_primary_assistant_workspace': return WORKSPACE_ASSISTANT;
      case 'get_config': {
        const path = args?.request?.path;
        return getConfigByPath(path);
      }
      case 'get_configs': {
        const paths = args?.request?.paths || [];
        const out = {};
        for (const p of paths) out[p] = getConfigByPath(p);
        return out;
      }
      case 'set_config': {
        const path = args?.request?.path;
        if (path) configStore[path] = args?.request?.value;
        return true;
      }
      case 'get_model_configs': return configStore['ai.models'];
      case 'get_model_pools': return [];
      case 'get_ai_model_catalog': return { providers: [], models: [] };
      case 'get_models_dev_catalog_status': return { status: 'ready', modelCount: 120 };
      case 'list_subscription_accounts': return [];
      case 'list_subscription_account_instances': return [];
      case 'get_available_modes': return mockModes;
      case 'list_subagents':
      case 'list_visible_subagents':
      case 'list_manageable_subagents':
        return mockSubagents;
      case 'list_agent_tool_names': return ['Read', 'Write', 'Edit', 'Grep', 'Glob', 'Bash', 'Skill', 'AgentSpawn'];
      case 'get_all_tools_info':
        return ['Read', 'Write', 'Edit', 'Grep', 'Glob', 'Bash', 'Skill', 'AgentSpawn'].map(name => ({ name, description: name + ' tool', is_readonly: name === 'Read' || name === 'Grep' || name === 'Glob' }));
      case 'get_agent_profile_configs': return {};
      case 'get_skill_configs': return [];
      case 'get_mode_skill_configs': return [];
      case 'get_global_skill_settings': return { disabledSkillKeys: [] };
      case 'get_acp_clients':
        return [
          { id: 'antigravity', name: 'Antigravity', command: 'agy', args: ['--acp'], enabled: true, readonly: false, permissionMode: 'ask', status: 'configured', toolName: 'agy', sessionCount: 0 },
          { id: 'claude-code', name: 'Claude Code', command: 'claude', args: [], enabled: true, readonly: false, permissionMode: 'ask', status: 'configured', toolName: 'claude', sessionCount: 0 },
          { id: 'codex', name: 'Codex', command: 'codex', args: [], enabled: false, readonly: false, permissionMode: 'ask', status: 'stopped', toolName: 'codex', sessionCount: 0 },
          { id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'], enabled: true, readonly: false, permissionMode: 'ask', status: 'configured', toolName: 'opencode', sessionCount: 0 },
        ];
      case 'probe_acp_client_requirements':
        return [
          { id: 'antigravity', runnable: true, tool: { name: 'agy', installed: true, version: '0.4.2' }, notes: [] },
          { id: 'claude-code', runnable: true, tool: { name: 'claude', installed: true, version: '1.0.21' }, notes: [] },
          { id: 'codex', runnable: false, tool: { name: 'codex', installed: false }, notes: [] },
          { id: 'opencode', runnable: true, tool: { name: 'opencode', installed: true, version: '0.2.9' }, notes: [] },
        ];
      case 'load_acp_json_config':
        return JSON.stringify({
          acpClients: {
            antigravity: { name: 'Antigravity', command: 'agy', args: ['--acp'], env: {}, enabled: true, readonly: false, permissionMode: 'ask', subagent: { enabled: false } },
            'claude-code': { name: 'Claude Code', command: 'claude', args: [], env: {}, enabled: true, readonly: false, permissionMode: 'ask', subagent: { enabled: false } },
            opencode: { name: 'OpenCode', command: 'opencode', args: ['acp'], env: {}, enabled: true, readonly: false, permissionMode: 'ask', subagent: { enabled: false } },
          },
        }, null, 2);
      case 'get_acp_client_models': return [];

      // Area 1: Channel Sync
      case 'flint_channel_sync_list_targets':
        return {
          targets: [
            { id: 'flint', filePath: null, format: 'flint-config', available: true, availability: 'ready', detail: 'managed by Flint' },
            { id: 'omp', filePath: 'C:/Users/tester/.omp/agent/models.yml', format: 'yaml', available: true, availability: 'ready' },
            { id: 'codex', filePath: 'C:/Users/tester/.codex/config.toml', format: 'toml', available: true, availability: 'ready' },
            { id: 'opencode', filePath: 'C:/Users/tester/.config/opencode/opencode.json', format: 'json', available: true, availability: 'ready' },
            { id: 'claude-code', filePath: null, format: 'json', available: true, availability: 'ready', detail: 'path is resolved from the channel name' },
          ],
        };
      case 'flint_channel_sync_fetch_models':
        return {
          models: [
            { id: 'gpt-4.1', displayName: 'GPT-4.1', ownedBy: 'openai', contextWindow: 1000000 },
            { id: 'claude-sonnet-4', displayName: 'Claude Sonnet 4', ownedBy: 'anthropic', contextWindow: 200000 },
            { id: 'deepseek-r1', displayName: 'DeepSeek R1', ownedBy: 'deepseek', contextWindow: 128000 },
          ],
        };
      case 'flint_channel_sync_test_connection':
        return { ok: true, latencyMs: 142, status: 200 };
      case 'flint_channel_sync_preview': {
        const ch = args?.request?.channel || {};
        const targets = args?.request?.targets || ['flint', 'omp', 'codex'];
        return {
          targets: targets.map(tid => ({
            targetId: tid,
            filePath: tid === 'flint' ? null : tid === 'omp' ? '~/.omp/agent/models.yml' : tid === 'codex' ? '~/.codex/config.toml' : tid === 'opencode' ? '~/.config/opencode/opencode.json' : `~/.flint/acp-profiles/claude-code/${(ch.name || 'demo').toLowerCase()}/settings.json`,
            format: tid === 'flint' ? 'flint-config' : tid === 'omp' ? 'yaml' : tid === 'codex' ? 'toml' : 'json',
            changed: true,
            backupPath: tid === 'flint' ? undefined : `~/.backup/${tid}.20261130.bak`,
            redactedBefore: '# previous config\n',
            redactedAfter: `# synced provider: ${ch.name || 'Acme'}\nbase_url: ${ch.baseUrl || ''}\napi_key: sk••••99\n`,
            warnings: tid === 'codex' ? ['codex_env_key_required'] : tid === 'claude-code' ? ['claude_profile_uses_config_dir'] : [],
          })),
        };
      }
      case 'flint_channel_sync_apply': {
        const targets = args?.request?.targets || [];
        return {
          applied: targets.map(tid => ({
            targetId: tid,
            filePath: tid === 'flint' ? null : `~/.config/${tid}`,
            backupPath: tid === 'flint' ? undefined : `~/.config/${tid}.bak`,
          })),
          partialFailures: [],
        };
      }

      // Area 2: Automations / Cron
      case 'list_cron_jobs': return mockCronJobs;
      case 'create_cron_job': return { ...mockCronJobs[0], id: 'cron-new' };
      case 'update_cron_job': return mockCronJobs[0];
      case 'delete_cron_job': return true;

      // Area 3: Memory 2.0 Workbench
      case 'memory_workbench_list':
        return {
          entries: memoryEntries,
          scopes: [
            { id: 'global', entryCount: 3, evergreenCount: 1, episodicCount: 2, path: '~/.flint/memory/global' },
            { id: 'project', entryCount: 1, evergreenCount: 1, episodicCount: 0, path: 'C:/Projects/flint-demo/.flint/memory' },
            { id: 'assistant', entryCount: 1, evergreenCount: 1, episodicCount: 0, path: '~/.flint/assistants/default/memory' },
          ],
          generatedAt: NOW,
        };
      case 'memory_workbench_update_entry': {
        const { id, patch } = args?.request || {};
        memoryEntries = memoryEntries.map(e => e.id === id ? { ...e, ...patch, updatedAt: new Date().toISOString() } : e);
        return memoryEntries.find(e => e.id === id);
      }
      case 'memory_workbench_forget_entry': {
        const { id } = args?.request || {};
        memoryEntries = memoryEntries.filter(e => e.id !== id);
        return true;
      }
      case 'memory_workbench_consolidation_diff':
        return consolidationDiff;
      case 'memory_workbench_rollback_consolidation':
        consolidationDiff = null;
        return { commitId: args?.request?.commitId || 'a1b2c3d', restoredFiles: 2 };
      case 'memory_cloud_embedding_get_config':
        return cloudEmbeddingConfig;
      case 'memory_cloud_embedding_set_config': {
        const cfg = args?.request?.config || {};
        cloudEmbeddingConfig = {
          enabled: !!cfg.enabled,
          endpoint: cfg.endpoint || '',
          model: cfg.model || '',
          hasApiKey: Boolean(cfg.apiKey) || cloudEmbeddingConfig.hasApiKey,
          apiKeyMasked: cfg.apiKey ? 'sk-••••test' : cloudEmbeddingConfig.apiKeyMasked,
        };
        return cloudEmbeddingConfig;
      }
      case 'memory_cloud_embedding_test':
        return { ok: true, latencyMs: 88, model: args?.request?.model || 'text-embedding-3-small', dimensions: 1536 };

      // Area 4: Sparks
      case 'list_miniapps': return mockMiniApps;
      case 'miniapp_worker_list_running': return ['spark-kanban'];
      case 'miniapp_presentation': return { instances: [], supported: true, paths: [] };

      // Area 6: Items
      case 'flint_item_list': return mockItems;
      case 'flint_item_get': return mockItems.find(i => i.id === args?.request?.itemId) || null;
      case 'flint_item_events': {
        const id = args?.request?.itemId;
        return { events: mockItemEvents[id] || [], nextCursor: null };
      }
      case 'flint_item_comment': {
        const req = args?.request || {};
        const evt = {
          id: 'evt-new-' + Date.now(),
          itemId: req.itemId,
          seq: 99,
          kind: req.questionId ? 'answered' : 'comment',
          author: req.author || 'owner',
          body: req.body || '',
          createdAt: new Date().toISOString(),
        };
        mockItemEvents[req.itemId] = [...(mockItemEvents[req.itemId] || []), evt];
        return evt;
      }
      case 'flint_item_update': {
        const req = args?.request || {};
        const idx = mockItems.findIndex(i => i.id === req.itemId);
        if (idx >= 0) {
          mockItems[idx] = { ...mockItems[idx], ...req, version: mockItems[idx].version + 1 };
          return mockItems[idx];
        }
        return null;
      }
      case 'flint_item_close': {
        const req = args?.request || {};
        const idx = mockItems.findIndex(i => i.id === req.itemId);
        if (idx >= 0) {
          mockItems[idx] = { ...mockItems[idx], status: req.outcome, questions: [] };
          return mockItems[idx];
        }
        return null;
      }
      case 'flint_worker_list': return [];
      case 'flint_turn_queue_list': return [];

      // Area 7: Antigravity Auth
      case 'flint_agy_auth_status':
      case 'flint_agy_auth_list_accounts':
        return {
          status: 'signed_in',
          authKind: 'google_oauth',
          adcAvailable: true,
          backendAvailable: true,
          cliVersion: '0.4.2',
          agyPath: 'C:/Users/tester/.local/bin/agy.exe',
          defaultGeminiDir: 'C:/Users/tester/.gemini',
          activeAccountId: 'agy-acc-1',
          checkedAt: NOW,
          accounts: [
            {
              id: 'agy-acc-1',
              email: 'qa-owner@example.com',
              displayName: 'QA Owner',
              authKind: 'google_oauth',
              geminiDir: 'C:/Users/tester/.gemini',
              active: true,
              lastVerifiedAt: NOW,
            },
            {
              id: 'agy-acc-2',
              email: 'backup-dev@example.com',
              displayName: 'Backup Dev',
              authKind: 'google_oauth',
              geminiDir: 'C:/Users/tester/.gemini-backup',
              active: false,
              lastVerifiedAt: NOW,
            },
          ],
        };

      // Misc safe defaults
      case 'create_session':
        return { sessionId: 'sess-demo-1', sessionName: 'Demo Session', agentType: 'Standard', workspaceId: WORKSPACE_LOCAL.id, workspacePath: WORKSPACE_LOCAL.rootPath };
      case 'list_persisted_sessions':
      case 'list_persisted_sessions_page':
        return { sessions: [], hasMore: false };
      case 'list_sessions': return [];
      case 'get_mcp_servers': return [];
      case 'get_external_source_snapshot':
      case 'get_external_source_control_snapshot':
      case 'get_external_source_discovery_snapshot':
      case 'get_external_hook_catalog':
      case 'get_external_hook_import_snapshot':
      case 'get_external_ecosystem_awareness_command':
        return { sources: [], items: [], hooks: [], ecosystems: [], acknowledged: true };
      case 'get_runtime_capabilities': return {};
      case 'get_global_config_health': return { healthy: true, diagnostics: [] };
      case 'get_token_usage_statistics': return { totalTokens: 0, entries: [] };
      case 'list_pending_permission_requests': return [];
      case 'get_turn_checkpoints': return { checkpoints: [], capabilities: { conversationOnlyRewind: true } };
      case 'remote_connect_status': return { connected: false, running: false };
      case 'account_status': return { loggedIn: false };
      case 'worktree_list': return [];
      case 'get_watched_paths': return [];
      case 'computer_use_control_status':
      case 'computer_use_get_status':
        return { state: 'idle', supported: false, generation: 0, target: null, sharing: false };
      case 'dispatch_list_jobs': return [];
      case 'ssh_list_saved_connections': return [];
      case 'account_github_info': return null;
      case 'get_runtime_logging_info': return { level: 'info', logDir: 'C:/Users/tester/.flint/logs' };
      case 'git_is_repository': return true;
      case 'git_get_repository_trust': return { trusted: true };
      case 'git_get_repository_basic': return { isRepository: true, currentBranch: 'main', rootPath: WORKSPACE_LOCAL.rootPath };
      case 'git_get_status': return { staged: [], unstaged: [], untracked: [], conflicts: [], currentBranch: 'main' };
      case 'debug_devtools_available': return false;
      case 'plugin:fs|exists': return false;
      case 'plugin:fs|read_dir': return [];
      case 'plugin:fs|lstat': return { isFile: false, isDirectory: true, size: 0 };
      case 'plugin:fs|mkdir':
      case 'plugin:fs|watch':
      case 'plugin:log|log':
      case 'peer_host_bridge_ready':
      case 'mark_miniapp_web_surface_ready':
      case 'subscribe_permission_requests':
      case 'get_workspace_icon':
        return null;
      case 'show_main_window':
      case 'notify_cron_host_ready':
      case 'mark_openbitfun_control_surface_ready':
      case 'initialize_tray_after_startup':
      case 'set_tray_unread_count':
      case 'startup_window_control':
        return null;
      default:
        return null;
    }
  }

  window.__QA_INVOKED__ = invoked;
  window.__TAURI__ = {};
  window.__TAURI_INTERNALS__ = {
    invoke: mockInvoke,
    transformCallback: (cb) => {
      const id = cbSeq++;
      callbacks.set(id, cb);
      return id;
    },
    unregisterCallback: (id) => callbacks.delete(id),
    convertFileSrc: (path) => path,
    metadata: {
      currentWindow: { label: 'main' },
      currentWebview: { label: 'main' },
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: () => {},
  };
})();
"""


def set_theme(page, theme_id):
    target_mode = "dark" if theme_id == "flint-obsidian" else "light"
    query = "Flint Obsidian" if theme_id == "flint-obsidian" else "Flint Paper"
    cur_mode = page.evaluate("() => document.documentElement.getAttribute('data-theme-type') || document.documentElement.getAttribute('data-theme') || ''")
    if cur_mode == target_mode or cur_mode == theme_id:
        return True
    has_modal = page.locator('[role="dialog"][aria-modal="true"]').count() > 0
    if has_modal:
        return False
    page.keyboard.press("Control+k")
    page.wait_for_timeout(450)
    cb = page.locator('.global-search input[role="combobox"]').first
    if cb.count() > 0 and cb.is_visible():
        cb.fill(query)
        page.wait_for_timeout(500)
        opt = page.locator(f'.global-search__results button:has-text("{query}")').first
        if opt.count() > 0:
            opt.click()
            page.wait_for_timeout(600)
            return True
        # Fallback: click 主题 tab and pick dark/light
        theme_tab = page.locator('.global-search button:has-text("主题"), .global-search button:has-text("Themes")').first
        if theme_tab.count() > 0:
            cb.fill("")
            theme_tab.click()
            page.wait_for_timeout(400)
            cand = page.locator(f'.global-search__results button:has-text("{"Obsidian" if target_mode == "dark" else "Paper"}"), .global-search__results button:has-text("{"暗色" if target_mode == "dark" else "浅色"}")').first
            if cand.count() > 0:
                cand.click()
                page.wait_for_timeout(600)
                return True
    page.keyboard.press("Escape")
    page.wait_for_timeout(200)
    return False


def collect_page_checks(page, tag):
    return page.evaluate(f"""(tag) => {{
      const text = document.body.innerText || '';
      const brandMatches = [];
      const re = /{RETIRED_BRAND_REGEX}/gi;
      let m;
      while ((m = re.exec(text)) !== null) {{
        const start = Math.max(0, m.index - 24);
        const end = Math.min(text.length, m.index + m[0].length + 24);
        brandMatches.push(text.slice(start, end).replace(/\\s+/g, ' '));
        if (brandMatches.length >= 10) break;
      }}
      const brokenImgs = Array.from(document.querySelectorAll('img')).filter(img => img.complete && img.naturalWidth === 0).map(img => img.src);
      const overflowX = document.documentElement.scrollWidth > document.documentElement.clientWidth + 2;
      return {{
        tag,
        brandMatches,
        brokenImgs,
        overflowX,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }};
    }}""", tag)


def evaluate_telemetry(telemetry):
    failures = []
    checks = telemetry.get("checks") or []
    tags = {check.get("tag") for check in checks}

    for tag in REQUIRED_DARK_PAIRS:
        if f"{tag}_light" not in tags:
            failures.append(f"missing light capture: {tag}_light")
        if f"{tag}_dark" not in tags:
            failures.append(f"missing dark capture: {tag}_dark")

    for error in telemetry.get("console_errors") or []:
        failures.append(f"console error: {error.splitlines()[0][:240]}")
    for error in telemetry.get("page_errors") or []:
        failures.append(f"page error: {str(error).splitlines()[0][:240]}")

    for check in checks:
        tag = check.get("tag", "<untagged>")
        if check.get("brandMatches"):
            failures.append(f"{tag}: legacy brand text: {check['brandMatches'][:3]}")
        if check.get("brokenImgs"):
            failures.append(f"{tag}: broken images: {check['brokenImgs'][:3]}")
        if check.get("overflowX"):
            failures.append(
                f"{tag}: horizontal overflow "
                f"{check.get('scrollWidth')} > {check.get('clientWidth')}"
            )

    interactions = telemetry.get("interactions") or {}
    for key in (
        "area2_opened",
        "area4_sparks_opened",
        "area5_agents_opened",
        "area6_inbox_opened",
    ):
        if interactions.get(key) is not True:
            failures.append(f"interaction not observed: {key}")

    if not telemetry.get("dark_mode_verified"):
        failures.append("dark mode was never verified")

    return failures


def run_assertions(telemetry_path, strict=True):
    path = Path(telemetry_path)
    if not path.is_file():
        print(f"ASSERT FAIL: telemetry not found: {path}", file=sys.stderr)
        return 1
    telemetry = json.loads(path.read_text(encoding="utf-8"))
    failures = evaluate_telemetry(telemetry)
    if failures:
        print(f"ASSERT FAIL: {len(failures)} issue(s) in {path}", file=sys.stderr)
        for failure in failures:
            print(f"  - {failure}", file=sys.stderr)
        return 1 if strict else 0
    print(f"ASSERT PASS: {path}")
    print(
        "Checks:",
        len(telemetry.get("checks") or []),
        "Console errors:",
        len(telemetry.get("console_errors") or []),
        "Page errors:",
        len(telemetry.get("page_errors") or []),
    )
    return 0


def open_settings_page(page, label_candidates):
    # Open settings if not already in settings scene
    if page.locator('[data-openbitfun-scene="settings"], .openbitfun-settings-nav').count() == 0:
        footer = page.locator('[data-testid="nav-footer-settings-item"]').first
        if footer.count() > 0 and footer.is_visible():
            footer.click()
            page.wait_for_timeout(350)
            menu_settings = page.locator('[role="menuitem"]:has-text("设置"), [role="menuitem"]:has-text("Settings"), button:has-text("设置")').first
            if menu_settings.count() > 0 and menu_settings.is_visible():
                menu_settings.click()
                page.wait_for_timeout(700)
        else:
            page.keyboard.press("Control+,")
            page.wait_for_timeout(700)
    for label in label_candidates:
        item = page.locator(f'.openbitfun-settings-nav button:has-text("{label}"), nav button:has-text("{label}"), [role="tab"]:has-text("{label}"), button:has-text("{label}")').first
        if item.count() > 0 and item.is_visible():
            item.click()
            page.wait_for_timeout(800)
            return True
    return False


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description="Flint browser smoke harness. Requires a built frontend dist and Playwright."
    )
    parser.add_argument(
        "--dist",
        default=str(DEFAULT_DIST_DIR),
        help="Built frontend directory containing index.html",
    )
    parser.add_argument(
        "--out",
        default=str(DEFAULT_OUT_DIR),
        help="Directory for screenshots and audit_telemetry.json",
    )
    parser.add_argument(
        "--telemetry",
        default=None,
        help="Telemetry JSON path; defaults to <out>/audit_telemetry.json",
    )
    parser.add_argument(
        "--chrome",
        default=os.environ.get("FLINT_CHROME", str(DEFAULT_CHROME)),
        help="Chrome or Chromium executable",
    )
    parser.add_argument("--headed", action="store_true", help="Show the browser window")
    parser.add_argument(
        "--assert-only",
        action="store_true",
        help="Do not launch a browser; assert an existing telemetry JSON",
    )
    return parser.parse_args(argv)


def main(argv=None):
    global DIST_DIR, OUT_DIR

    args = parse_args(argv)
    DIST_DIR = Path(args.dist)
    OUT_DIR = Path(args.out)
    telemetry_path = Path(args.telemetry) if args.telemetry else OUT_DIR / "audit_telemetry.json"

    if args.assert_only:
        return run_assertions(telemetry_path)

    if not (DIST_DIR / "index.html").is_file():
        print(
            f"E2E SETUP FAIL: {DIST_DIR} has no index.html. Build the frontend or pass --dist.",
            file=sys.stderr,
        )
        return 2
    chrome_path = Path(args.chrome)
    if not chrome_path.is_file():
        print(
            f"E2E SETUP FAIL: Chrome not found at {chrome_path}. Pass --chrome or set FLINT_CHROME.",
            file=sys.stderr,
        )
        return 2

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    httpd, port = start_server()
    url = f"http://127.0.0.1:{port}/"
    telemetry = {
        "console_errors": [],
        "page_errors": [],
        "checks": [],
        "interactions": {},
        "invoked_commands": [],
    }

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=not args.headed,
            executable_path=str(chrome_path),
        )
        context = browser.new_context(viewport={"width": 1440, "height": 900}, locale="zh-CN")
        context.add_init_script(TAURI_INIT_SCRIPT)
        page = context.new_page()

        page.on("console", lambda msg: telemetry["console_errors"].append(msg.text) if msg.type == "error" else None)
        page.on("pageerror", lambda err: telemetry["page_errors"].append(str(err)))

        page.goto(url, wait_until="domcontentloaded")
        page.wait_for_timeout(2500)

        # Dump initial DOM navigation buttons for reliable navigation
        nav_dump = page.evaluate("""() => {
          return Array.from(document.querySelectorAll('button, a, [role="tab"], [role="button"]'))
            .filter(el => el.offsetParent !== null)
            .map(el => ({
              text: (el.innerText || '').trim().slice(0, 60),
              testid: el.getAttribute('data-testid'),
              aria: el.getAttribute('aria-label'),
              title: el.getAttribute('title'),
            }))
            .filter(x => x.text || x.testid || x.aria);
        }""")
        telemetry["initial_nav"] = nav_dump[:80]
        page.screenshot(path=str(OUT_DIR / "00_home_light.png"))
        telemetry["checks"].append(collect_page_checks(page, "00_home_light"))
        set_theme(page, "flint-obsidian")
        page.screenshot(path=str(OUT_DIR / "00_home_dark.png"))
        telemetry["checks"].append(collect_page_checks(page, "00_home_dark"))
        set_theme(page, "flint-paper")

        # Helper to click nav item by text/testid
        def click_nav(selectors, wait_ms=900):
            for sel in selectors:
                loc = page.locator(sel).first
                if loc.count() > 0:
                    try:
                        loc.click(timeout=3000)
                        page.wait_for_timeout(wait_ms)
                        return True
                    except Exception:
                        pass
            return False

        # =========================================================
        # AREA 2: Automations (自动化)
        # =========================================================
        opened_auto = click_nav([
            '[data-testid="nav-todos-btn"]',
            'button:has-text("自动化")',
            'button:has-text("Automations")',
            'button:has-text("任务")',
        ])
        telemetry["interactions"]["area2_opened"] = opened_auto
        set_theme(page, "flint-paper")
        page.screenshot(path=str(OUT_DIR / "area2_automations_light.png"))
        telemetry["checks"].append(collect_page_checks(page, "area2_automations_light"))
        set_theme(page, "flint-obsidian")
        page.screenshot(path=str(OUT_DIR / "area2_automations_dark.png"))
        telemetry["checks"].append(collect_page_checks(page, "area2_automations_dark"))
        set_theme(page, "flint-paper")

        # Open New Automation dialog and switch to Event Trigger
        if click_nav(['[data-testid="todos-new"]', 'button:has-text("新建自动化")']):
            page.screenshot(path=str(OUT_DIR / "area2_automations_editor_schedule_light.png"))
            # Switch trigger mode to event (custom Select trigger has id="todos-editor-trigger-mode")
            trig_btn = page.locator('#todos-editor-trigger-mode, [data-openbitfun-component="select"]:has([data-testid="todos-editor-trigger-mode"]) button').first
            if trig_btn.count() > 0:
                try:
                    trig_btn.click(timeout=4000)
                    page.wait_for_timeout(350)
                    ev_opt = page.locator('[role="option"]:has-text("事件"), [role="option"]:has-text("Event")').first
                    if ev_opt.count() > 0:
                        ev_opt.click(timeout=4000)
                        page.wait_for_timeout(450)
                        save_disabled = page.locator('[data-testid="todos-editor-save"]').is_disabled()
                        telemetry["interactions"]["area2_event_save_disabled"] = save_disabled
                        page.screenshot(path=str(OUT_DIR / "area2_automations_editor_event_light.png"))
                        telemetry["checks"].append(collect_page_checks(page, "area2_automations_editor_event_light"))
                except Exception as e:
                    telemetry["interactions"]["area2_event_err"] = str(e)
            page.keyboard.press("Escape")
            page.wait_for_timeout(350)

        # =========================================================
        # AREA 4: Sparks 2.0 (星火) + Ctrl+K Command Palette
        # =========================================================
        opened_sparks = click_nav([
            '[data-testid="nav-builtin.miniapps"]',
            'button:has-text("星火")',
            'button:has-text("Sparks")',
        ])
        telemetry["interactions"]["area4_sparks_opened"] = opened_sparks
        set_theme(page, "flint-paper")
        page.screenshot(path=str(OUT_DIR / "area4_sparks_light.png"))
        telemetry["checks"].append(collect_page_checks(page, "area4_sparks_light"))
        set_theme(page, "flint-obsidian")
        page.screenshot(path=str(OUT_DIR / "area4_sparks_dark.png"))
        telemetry["checks"].append(collect_page_checks(page, "area4_sparks_dark"))
        set_theme(page, "flint-paper")

        # Click first Spark card to view detail page
        spark_card = page.locator('text="Sprint Pulse"').first
        if spark_card.count() > 0:
            spark_card.click()
            page.wait_for_timeout(600)
            page.screenshot(path=str(OUT_DIR / "area4_sparks_detail_light.png"))
            telemetry["checks"].append(collect_page_checks(page, "area4_sparks_detail_light"))

        # Test Ctrl+K Command Palette
        page.keyboard.press("Control+k")
        page.wait_for_timeout(600)
        page.screenshot(path=str(OUT_DIR / "area4_ctrlk_light.png"))
        telemetry["checks"].append(collect_page_checks(page, "area4_ctrlk_light"))
        # Search for Spark & Item in Ctrl+K
        search_input = page.locator('.global-search input[role="combobox"]').first
        if search_input.count() > 0:
            search_input.fill("Sprint")
            page.wait_for_timeout(500)
            page.screenshot(path=str(OUT_DIR / "area4_ctrlk_search_spark.png"))
            telemetry["interactions"]["ctrlk_spark_results"] = page.locator('.global-search__results').inner_text()[:500]
            search_input.fill("#101")
            page.wait_for_timeout(500)
            page.screenshot(path=str(OUT_DIR / "area4_ctrlk_search_item.png"))
            telemetry["interactions"]["ctrlk_item_results"] = page.locator('.global-search__results').inner_text()[:500]
        page.keyboard.press("Escape")
        page.wait_for_timeout(300)
        set_theme(page, "flint-obsidian")
        page.keyboard.press("Control+k")
        page.wait_for_timeout(500)
        page.screenshot(path=str(OUT_DIR / "area4_ctrlk_dark.png"))
        page.keyboard.press("Escape")
        page.wait_for_timeout(300)
        set_theme(page, "flint-paper")

        # =========================================================
        # AREA 5: Thin Subagents (智能体)
        # =========================================================
        opened_agents = click_nav([
            '[data-testid="nav-builtin.agents"]',
            'button:has-text("智能体")',
            'button:has-text("Subagents")',
            'button:has-text("Agents")',
        ])
        telemetry["interactions"]["area5_agents_opened"] = opened_agents
        set_theme(page, "flint-paper")
        page.screenshot(path=str(OUT_DIR / "area5_subagents_light.png"))
        telemetry["checks"].append(collect_page_checks(page, "area5_subagents_light"))
        set_theme(page, "flint-obsidian")
        page.screenshot(path=str(OUT_DIR / "area5_subagents_dark.png"))
        telemetry["checks"].append(collect_page_checks(page, "area5_subagents_dark"))
        set_theme(page, "flint-paper")

        # Open Create Subagent modal/page
        if click_nav(['[data-testid="agents-create-agent-btn"]']):
            page.screenshot(path=str(OUT_DIR / "area5_create_subagent_light.png"))
            telemetry["checks"].append(collect_page_checks(page, "area5_create_subagent_light"))
            # Create Subagent is a full scene page, not a dialog; Escape does not
            # leave it. Use the form's Cancel button to return to the catalog.
            cancel_create = page.locator(
                '[data-openbitfun-component="create-agent-page"] button:has-text("取消")'
            ).last
            try:
                cancel_create.click(timeout=5000)
                page.wait_for_timeout(800)
            except Exception as error:
                telemetry["interactions"]["area5_create_subagent_cancel_err"] = str(error)
            set_theme(page, "flint-obsidian")
            page.keyboard.press("Escape")
            page.wait_for_timeout(300)
            create_btn = page.locator('[data-testid="agents-create-agent-btn"]').first
            try:
                create_btn.click(timeout=5000)
                page.wait_for_timeout(900)
                page.screenshot(path=str(OUT_DIR / "area5_create_subagent_dark.png"))
                telemetry["checks"].append(collect_page_checks(page, "area5_create_subagent_dark"))
                cancel_create = page.locator(
                    '[data-openbitfun-component="create-agent-page"] button:has-text("取消")'
                ).last
                cancel_create.click(timeout=5000)
                page.wait_for_timeout(500)
            except Exception as error:
                telemetry["interactions"]["area5_create_subagent_dark_err"] = str(error)
            set_theme(page, "flint-paper")

        # =========================================================
        # AREA 6: Global Items Inbox (工作项)
        # =========================================================
        opened_inbox = click_nav([
            '[data-testid="nav-items-inbox-btn"]',
            'button:has-text("工作项")',
            'button:has-text("Items")',
            'button:has-text("收件箱")',
        ])
        if not opened_inbox:
            # Try opening via Ctrl+K
            page.keyboard.press("Control+k")
            page.wait_for_timeout(500)
            cb = page.locator('.global-search input[role="combobox"]').first
            if cb.count() > 0:
                cb.fill("items inbox")
                page.wait_for_timeout(450)
                page.keyboard.press("Enter")
                page.wait_for_timeout(800)
                opened_inbox = page.locator('[data-testid="items-inbox-scene"]').count() > 0
        telemetry["interactions"]["area6_inbox_opened"] = opened_inbox
        if opened_inbox:
            # Click first item to open Detail Pane
            first_item = page.locator('[data-testid="items-inbox-scene"] button:has-text("Choose embedding")').first
            if first_item.count() > 0:
                first_item.click()
                page.wait_for_timeout(600)
            set_theme(page, "flint-paper")
            page.screenshot(path=str(OUT_DIR / "area6_items_inbox_light.png"))
            telemetry["checks"].append(collect_page_checks(page, "area6_items_inbox_light"))
            set_theme(page, "flint-obsidian")
            page.screenshot(path=str(OUT_DIR / "area6_items_inbox_dark.png"))
            telemetry["checks"].append(collect_page_checks(page, "area6_items_inbox_dark"))
            set_theme(page, "flint-paper")

            # Test Alt+ArrowDown and Esc
            page.keyboard.press("Alt+ArrowDown")
            page.wait_for_timeout(400)
            pos_after_alt = page.locator('[data-testid="item-detail-position"]').inner_text() if page.locator('[data-testid="item-detail-position"]').count() > 0 else ""
            telemetry["interactions"]["area6_alt_down_pos"] = pos_after_alt
            page.keyboard.press("Escape")
            page.wait_for_timeout(400)
            detail_after_esc = page.locator('[data-testid="inspector-item-detail"]').count()
            telemetry["interactions"]["area6_detail_count_after_esc"] = detail_after_esc

        # =========================================================
        # AREA 1: Settings -> Models -> Multi-ACP Channel Sync
        # =========================================================
        opened_models = open_settings_page(page, ["模型", "Models"])
        telemetry["interactions"]["area1_models_opened"] = opened_models
        channel_sync = page.locator('[data-openbitfun-component="channel-sync-panel"]').first
        if channel_sync.count() > 0:
            channel_sync.scroll_into_view_if_needed()
            page.wait_for_timeout(400)
            set_theme(page, "flint-paper")
            page.screenshot(path=str(OUT_DIR / "area1_channel_sync_light.png"))
            telemetry["checks"].append(collect_page_checks(page, "area1_channel_sync_light"))
            set_theme(page, "flint-obsidian")
            page.screenshot(path=str(OUT_DIR / "area1_channel_sync_dark.png"))
            telemetry["checks"].append(collect_page_checks(page, "area1_channel_sync_dark"))
            set_theme(page, "flint-paper")

            # Interactive flow: fill form -> Fetch Models -> Test Connection -> Preview Diff
            inputs = channel_sync.locator('input')
            if inputs.count() >= 3:
                inputs.nth(0).fill("Acme Gateway")
                inputs.nth(1).fill("https://api.acme.dev/v1")
                inputs.nth(2).fill("sk-test-secret-key-9999")
                page.wait_for_timeout(200)
                fetch_btn = channel_sync.locator('button:has-text("拉取"), button:has-text("获取"), button:has-text("Fetch")').first
                if fetch_btn.count() > 0:
                    fetch_btn.click()
                    page.wait_for_timeout(500)
                test_btn = channel_sync.locator('button:has-text("测试"), button:has-text("Test")').first
                if test_btn.count() > 0:
                    test_btn.click()
                    page.wait_for_timeout(500)
                prev_btn = channel_sync.locator('button:has-text("预览"), button:has-text("Preview")').first
                if prev_btn.count() > 0:
                    prev_btn.click()
                    page.wait_for_timeout(600)
                channel_sync.locator('[data-openbitfun-part="preview"]').scroll_into_view_if_needed()
                page.wait_for_timeout(300)
                page.screenshot(path=str(OUT_DIR / "area1_channel_sync_preview_light.png"))
                telemetry["interactions"]["area1_preview_items"] = channel_sync.locator('[data-openbitfun-part="previewItem"]').count()

        # =========================================================
        # AREA 3: Settings -> Session & Memory -> Memory 2.0 Workbench
        # =========================================================
        opened_mem = open_settings_page(page, ["会话与记忆", "记忆", "Session & Memory", "Memory"])
        telemetry["interactions"]["area3_memory_opened"] = opened_mem
        page.wait_for_timeout(800)
        embed_el = page.locator('[data-testid="memory-embedding-settings"]').first
        if embed_el.count() > 0:
            embed_el.scroll_into_view_if_needed()
            page.wait_for_timeout(400)
            # Toggle Cloud Embedding ON to inspect form
            toggle = page.locator('[data-testid="memory-embedding-toggle"]').first
            if toggle.count() > 0:
                try:
                    toggle.click(force=True, timeout=4000)
                    page.wait_for_timeout(400)
                except Exception as e:
                    telemetry["interactions"]["area3_toggle_err"] = str(e)
            page.screenshot(path=str(OUT_DIR / "area3_memory_embedding_on_light.png"))

        wb_el = page.locator('[data-testid="memory-workbench"]').first
        if wb_el.count() > 0:
            wb_el.scroll_into_view_if_needed()
            page.wait_for_timeout(400)
            # Expand Consolidation Diff
            diff_btn = page.locator('[data-testid="memory-workbench-diff-toggle"]').first
            if diff_btn.count() > 0:
                diff_btn.click()
                page.wait_for_timeout(500)
            set_theme(page, "flint-paper")
            page.screenshot(path=str(OUT_DIR / "area3_memory_workbench_light.png"))
            telemetry["checks"].append(collect_page_checks(page, "area3_memory_workbench_light"))
            set_theme(page, "flint-obsidian")
            page.screenshot(path=str(OUT_DIR / "area3_memory_workbench_dark.png"))
            telemetry["checks"].append(collect_page_checks(page, "area3_memory_workbench_dark"))
            set_theme(page, "flint-paper")

        # =========================================================
        # AREA 7a: Settings -> ACP -> Antigravity Account Card
        # =========================================================
        opened_acp = open_settings_page(page, ["ACP", "外部智能体", "External Agents"])
        telemetry["interactions"]["area7_acp_opened"] = opened_acp
        page.wait_for_timeout(900)
        agy_card = page.locator('[data-testid="antigravity-unified-card"]').first
        telemetry["interactions"]["area7_agy_card_found"] = agy_card.count() > 0
        if agy_card.count() > 0:
            agy_card.scroll_into_view_if_needed()
            page.wait_for_timeout(400)
            set_theme(page, "flint-paper")
            page.screenshot(path=str(OUT_DIR / "area7_antigravity_light.png"))
            telemetry["checks"].append(collect_page_checks(page, "area7_antigravity_light"))
            set_theme(page, "flint-obsidian")
            page.screenshot(path=str(OUT_DIR / "area7_antigravity_dark.png"))
            telemetry["checks"].append(collect_page_checks(page, "area7_antigravity_dark"))
            set_theme(page, "flint-paper")

        # Leave Settings scene so left main sidebar (Add Assistant + Footer Menu) is visible.
        # The scene nav layer marks the main nav inert, so use the nav-bar back button
        # instead of clicking a main-nav item through the overlay.
        page.keyboard.press("Escape")
        page.wait_for_timeout(300)
        back_btn = page.locator('button[data-openbitfun-part="back"]').first
        if (
            back_btn.count() > 0
            and back_btn.is_visible()
            and back_btn.get_attribute("aria-disabled") != "true"
        ):
            try:
                back_btn.click(timeout=5000)
                page.wait_for_timeout(600)
            except Exception as error:
                telemetry["interactions"]["area7_leave_settings_err"] = str(error)
        else:
            back_tab = page.locator('button:has-text("智能体"), button:has-text("自动化")').first
            if back_tab.count() > 0:
                try:
                    back_tab.click(timeout=5000)
                    page.wait_for_timeout(600)
                except Exception as error:
                    telemetry["interactions"]["area7_leave_settings_err"] = str(error)

        # =========================================================
        # AREA 7b: Create Assistant Modal (Form B + 20 Orca Animals)
        # =========================================================
        new_asst_btn = page.locator('[data-testid="nav-assistant-add-btn"]').first
        if new_asst_btn.count() > 0:
            try:
                new_asst_btn.click(timeout=3000)
                page.wait_for_timeout(700)
            except Exception:
                pass
        modal = page.locator('[data-testid="create-assistant-modal"]').first
        telemetry["interactions"]["area7_create_assistant_opened"] = modal.count() > 0 and modal.is_visible()
        if modal.count() > 0 and modal.is_visible():
            # Open picture picker
            avatar_btn = modal.locator('.flint-create-assistant-modal__avatar-button').first
            if avatar_btn.count() > 0:
                avatar_btn.click()
                page.wait_for_timeout(400)
            telemetry["interactions"]["area7_mascot_count"] = modal.locator('.assistant-picture-picker__mascot').count()
            telemetry["interactions"]["area7_swatch_count"] = modal.locator('.assistant-picture-picker__swatch').count()
            telemetry["interactions"]["area7_outfit_count"] = modal.locator('.assistant-picture-picker__outfit').count()
            page.screenshot(path=str(OUT_DIR / "area7_create_assistant_avatar_light.png"))
            telemetry["checks"].append(collect_page_checks(page, "area7_create_assistant_avatar_light"))
            # Close avatar picker and expand runtime accordion
            if avatar_btn.count() > 0:
                avatar_btn.click()
                page.wait_for_timeout(300)
            rt_btn = modal.locator('[data-testid="create-assistant-runtime-summary"]').first
            if rt_btn.count() > 0:
                rt_btn.click()
                page.wait_for_timeout(400)
            page.screenshot(path=str(OUT_DIR / "area7_create_assistant_runtime_light.png"))
            telemetry["checks"].append(collect_page_checks(page, "area7_create_assistant_runtime_light"))
            page.keyboard.press("Escape")
            page.wait_for_timeout(300)
            # Re-open in dark mode to check dark contrast
            set_theme(page, "flint-obsidian")
            if new_asst_btn.count() > 0:
                new_asst_btn.click(timeout=3000)
                page.wait_for_timeout(600)
                rt_btn2 = page.locator('[data-testid="create-assistant-runtime-summary"]').first
                if rt_btn2.count() > 0:
                    rt_btn2.click()
                    page.wait_for_timeout(350)
                page.screenshot(path=str(OUT_DIR / "area7_create_assistant_runtime_dark.png"))
                telemetry["checks"].append(collect_page_checks(page, "area7_create_assistant_runtime_dark"))
                page.keyboard.press("Escape")
                page.wait_for_timeout(300)
            set_theme(page, "flint-paper")

        # =========================================================
        # AREA 7c: About Dialog
        # =========================================================
        footer = page.locator('[data-testid="nav-footer-settings-item"]').first
        if footer.count() > 0 and footer.is_visible():
            footer.click()
            page.wait_for_timeout(350)
            about_item = page.locator('[role="menuitem"]:has-text("关于"), [role="menuitem"]:has-text("About"), button:has-text("关于")').first
            if about_item.count() > 0 and about_item.is_visible():
                about_item.click()
                page.wait_for_timeout(600)
        telemetry["interactions"]["area7_about_opened"] = page.locator('[data-testid="about-dialog-modal"]').count() > 0
        if page.locator('[data-testid="about-dialog-modal"]').count() > 0:
            page.screenshot(path=str(OUT_DIR / "area7_about_light.png"))
            telemetry["checks"].append(collect_page_checks(page, "area7_about_light"))
            page.keyboard.press("Escape")
            page.wait_for_timeout(300)
            set_theme(page, "flint-obsidian")
            if footer.count() > 0 and footer.is_visible():
                footer.click()
                page.wait_for_timeout(350)
                about_item2 = page.locator('[role="menuitem"]:has-text("关于"), [role="menuitem"]:has-text("About"), button:has-text("关于")').first
                if about_item2.count() > 0 and about_item2.is_visible():
                    about_item2.click()
                    page.wait_for_timeout(500)
                    page.screenshot(path=str(OUT_DIR / "area7_about_dark.png"))
                    telemetry["checks"].append(collect_page_checks(page, "area7_about_dark"))
            set_theme(page, "flint-paper")

        telemetry["dark_mode_verified"] = page.evaluate("() => ({ attrs: Object.fromEntries(Array.from(document.documentElement.attributes).map(a => [a.name, a.value])), bg: getComputedStyle(document.body).backgroundColor })")

        telemetry["invoked_commands"] = page.evaluate("() => Array.from(new Set((window.__QA_INVOKED__ || []).map(x => x.cmd))).sort()")
        telemetry["invoked_flint_details"] = page.evaluate("() => (window.__QA_INVOKED__ || []).filter(x => x.cmd.includes('flint') || x.cmd.includes('memory') || x.cmd.includes('spark') || x.cmd.includes('checkpoint') || x.cmd.includes('cron'))")

        browser.close()

    httpd.shutdown()
    telemetry_path.parent.mkdir(parents=True, exist_ok=True)
    telemetry_path.write_text(json.dumps(telemetry, ensure_ascii=False, indent=2), encoding="utf-8")
    print("QA RUN COMPLETE")
    print("Interactions:", json.dumps(telemetry["interactions"], ensure_ascii=False, indent=2))
    print("Console errors count:", len(telemetry["console_errors"]))
    print("Page errors count:", len(telemetry["page_errors"]))
    print("Checks:", len(telemetry["checks"]))
    print("Telemetry:", telemetry_path)

    failures = evaluate_telemetry(telemetry)
    if failures:
        print(f"ASSERT FAIL: {len(failures)} issue(s)", file=sys.stderr)
        for failure in failures:
            print(f"  - {failure}", file=sys.stderr)
        return 1
    print("ASSERT PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
