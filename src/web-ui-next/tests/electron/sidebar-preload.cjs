// Isolated fixture only: no disk, real daemon or network access.
const { contextBridge } = require('electron');
const ws = { id: 'qa', rootPath: '/qa', name: 'QA', workspaceKind: 'assistant', assistantId: 'writer' };
const chat = { sessionId: 'qa-polish', workspaceId: ws.id, workspacePath: ws.rootPath, title: 'Renderer fixture', turnCount: 1 };
const listen = () => () => {};
contextBridge.exposeInMainWorld('__FLINT_DESKTOP_HOST__', {
  host: 'electron', protocolVersion: 1, platform: 'win32', log: { warn() {} },
  window: { label: 'main', supportsNativeControls: true, listOpenWindows: async () => [], onFocusChanged: listen, onResized: listen },
  transport: { listen, emit: async () => {}, emitTo: async () => {}, async invoke(cmd) {
    switch (cmd) {
      case 'get_main_window_state': return { isFocused: true, isMaximized: false, isFullscreen: false };
      case 'daemon_ping': return { pong: true };
      case 'initialize_workspace_startup_state': return { openedWorkspaces: [ws], activeWorkspaceId: ws.id, assistantWorkspaces: [ws] };
      case 'get_assistant_workspaces': return [ws];
      case 'list_sessions': return [chat];
      case 'flint_bg_job_list': case 'flint_turn_queue_list': case 'get_model_configs': return [];
      case 'get_turn_checkpoints': return { checkpoints: [] };
      case 'restore_session_view': return { session: chat, turns: [{
        turnId: 'fixture-turn', userMessage: { content: 'Compare two response origins' },
        modelRounds: [{ id: 'fixture-round', items: [
          { id: 'trace', type: 'thinking', content: 'A separate disclosure.' },
          { id: 'answer', type: 'text', content: '同一段中英文回复。\n\nOpen the [preview](src/example.ts).' },
          { id: 'plain', type: 'text', content: '同一段中英文回复。' },
        ] }],
      }] };
      case 'list_persisted_sessions_page': return { sessions: [chat], hasMore: false };
      case 'flint_super_agent_overview': return { missions: [], workers: [], delegations: [], approvals: [], alerts: [] };
      case 'get_token_usage_statistics': return { totalTokens: 0, totalRequests: 0 };
      default: throw new Error('Unavailable in chrome fixture: ' + cmd);
    }
  } },
});
