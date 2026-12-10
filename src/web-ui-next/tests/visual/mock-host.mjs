// Runs in a NEW non-persistent browser context, before the application's entry.
// Pure data, no proxy/IPC, filesystem, accounts, environment or production preload.
export function installMockHost(dataset) {
  const ws = { id: 'visual-workspace', name: '视觉样例', rootPath: '/visual-fixture', workspaceKind: 'project' };
  const chat = { sessionId: 'visual-session', workspaceId: ws.id, workspacePath: ws.rootPath, title: '预览与思考 · 样例', turnCount: 1 };
  const sessions = dataset === 'transcript' ? [chat] : [];
  const opened = sessions.length ? [ws] : [];
  const listen = () => () => {};
  const unhandled = [];
  globalThis.__polishUnhandled = unhandled;
  Object.defineProperty(globalThis, '__FLINT_DESKTOP_HOST__', { value: {
    host: 'electron', protocolVersion: 1, platform: 'win32', log: { warn() {} },
    window: { label: 'main', supportsNativeControls: true, listOpenWindows: async () => [], onFocusChanged: listen, onResized: listen },
    transport: { listen, emit: async () => {}, emitTo: async () => {}, async invoke(command, args) {
      switch (command) {
        case 'daemon_ping': return { pong: true };
        case 'get_main_window_state': return { isFocused: true, isMaximized: false, isFullscreen: false };
        case 'get_all_config': return {};
        case 'get_configs': {
          // A successful batch contains every requested leaf. An empty success
          // would put the chat composer on its invalid-config fallback path.
          const capture = { enabled: false, provider: 'local', model_id: 'visual-local', cloud_model_id: '',
            default_language: 'auto', max_recording_seconds: 60, microphone_device_id: '',
            shortcut_code: 'ControlRight', correction_enabled: false, correction_model_id: '' };
          const fields = Object.fromEntries(Object.entries(capture).map(([k, v]) => ['app.ai_experience.voice_input.' + k, v]));
          const paths = args?.request?.paths;
          if (Array.isArray(paths) && paths.length && paths.every(k => Object.hasOwn(fields, k)))
            return Object.fromEntries(paths.map(k => [k, fields[k]]));
          break;
        }
        case 'i18n_get_current_language': return 'zh-CN';
        case 'flint_agy_auth_status': return { status: 'signed_out' };
        case 'initialize_workspace_startup_state': return {
          openedWorkspaces: opened, activeWorkspaceId: opened[0]?.id ?? null, assistantWorkspaces: [],
        };
        case 'get_assistant_workspaces': case 'get_recent_workspaces':
        case 'flint_kernel_list_presets': return [];
        case 'get_ai_model_catalog': return { version: 1, default_models: {}, models: [] };
        case 'get_model_configs': case 'flint_turn_queue_list': case 'flint_bg_job_list': return [];
        case 'list_sessions': return sessions;
        case 'list_persisted_sessions_page': return { sessions, hasMore: false };
        case 'get_token_usage_statistics': return { totalTokens: 0, totalRequests: 0, totalSessions: 0,
          granularity: 'day', trend: [], hourOfDay: Array(24).fill(0), byAssistant: [], byChannel: [], byAssistantChannel: [] };
        case 'flint_super_agent_overview': return { missions: [], workers: [], delegations: [], approvals: [], alerts: [] };
        case 'get_turn_checkpoints': return { checkpoints: [] };
        case 'restore_session_view': return { session: chat, turns: [{
          turnId: 'sample-turn', userMessage: { content: '请展示样例文档的预览。' },
          modelRounds: [{ id: 'sample-round', items: [
            { id: 'note', type: 'thinking', content: '这是一段合成的折叠内容，仅用于视觉采样。' },
            { id: 'reply', type: 'text', content: '样例已就绪。打开[只读预览](sample.txt)查看文件内容。' },
          ] }],
        }] };
        case 'read_file_content':
          if (dataset === 'transcript' && ['/visual-fixture/sample.txt', 'sample.txt'].includes(args?.filePath))
            return '这是一份内存中的测试文档。\n没有读取工作区文件。';
          break;
      }
      unhandled.push(command);
      throw Error('Unknown command in visual fixture: ' + command);
    } },
  } });
}
