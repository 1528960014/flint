//! Bridge script builder — generate window.app Runtime Adapter (OpenBitFun Hosted) for iframe.

use crate::model::{EsmDep, SparkPermissions};
use serde_json;

/// Build the Runtime Adapter script (JS) to inject into the iframe.
/// Exposes window.app with call(), fs.*, shell.*, net.*, os.*, storage.*, dialog.*,
/// ai.*, agent.*, deck.*, chat.*, clipboard.*, lifecycle, events.
pub fn build_bridge_script(
    app_id: &str,
    app_data_dir: &str,
    workspace_dir: &str,
    appearance_mode: &str,
    platform: &str,
) -> String {
    let app_id_esc = escape_js_str(app_id);
    let app_data_esc = escape_js_str(app_data_dir);
    let workspace_esc = escape_js_str(workspace_dir);
    let appearance_mode_esc = escape_js_str(appearance_mode);
    let platform_esc = escape_js_str(platform);

    format!(
        r#"
(function() {{
  const _rpcPending = new Map();
  const _RPC_LIMIT = 256;
  // Allow interactive dialogs and long host operations, but not orphaned promises.
  const _RPC_TIMEOUT_MS = 300_000;
  const _rpcPrefix = 'rpc-' + Math.random().toString(36).slice(2) + '-';
  let _rpcSequence = 0;
  let _rpcClosed = false;
  const _finishRpc = (id, error, result) => {{
    const pending = _rpcPending.get(id);
    if (!pending) return;
    _rpcPending.delete(id);
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(result);
  }};
  const _rpc = (method, params) => new Promise((resolve, reject) => {{
    if (_rpcClosed) return reject(new Error('Spark bridge is closed'));
    if (_rpcPending.size >= _RPC_LIMIT) return reject(new Error('Too many pending Spark RPCs'));
    const id = _rpcPrefix + (++_rpcSequence);
    const timer = setTimeout(() => _finishRpc(id, new Error('Spark RPC timed out: ' + method)), _RPC_TIMEOUT_MS);
    _rpcPending.set(id, {{ resolve, reject, timer }});
    try {{
      window.parent.postMessage({{ jsonrpc: '2.0', id, method, params }}, '*');
    }} catch (error) {{
      _finishRpc(id, error);
    }}
  }});

  const _call = (method, params) => _rpc('worker.call', {{ method, params: params || {{}} }});

  // Host submissions are request-scoped. Coalesce a replay while it is in
  // flight and retain a bounded result cache so a late duplicate can receive
  // the same acknowledgement without invoking Spark business logic twice.
  const _chatUserMessagePending = new Map();
  const _chatUserMessageOutcomes = new Map();
  const _chatUserMessageInputs = new Map();
  const _CHAT_USER_MESSAGE_OUTCOME_LIMIT = 128;
  const _runChatUserMessage = (requestId, payload, handlers) => {{
    const completed = _chatUserMessageOutcomes.get(requestId);
    if (completed) return Promise.resolve(completed);
    const pending = _chatUserMessagePending.get(requestId);
    if (pending) return pending;

    _chatUserMessageInputs.set(requestId, {{ requestId, payload, sessions: new Set() }});

    const execution = (handlers.length
      ? Promise.all(handlers.map((handler) => {{
          try {{
            return Promise.resolve(handler(payload));
          }} catch (error) {{
            return Promise.reject(error);
          }}
        }})).then(
          () => ({{}}),
          (error) => ({{ error: error instanceof Error ? error.message : String(error) }}),
        )
      : Promise.resolve({{ error: 'Spark has no chat:userMessage handler.' }}))
      .then((outcome) => {{
        _chatUserMessagePending.delete(requestId);
        _chatUserMessageInputs.delete(requestId);
        _chatUserMessageOutcomes.set(requestId, outcome);
        while (_chatUserMessageOutcomes.size > _CHAT_USER_MESSAGE_OUTCOME_LIMIT) {{
          const oldestRequestId = _chatUserMessageOutcomes.keys().next().value;
          if (oldestRequestId === undefined) break;
          _chatUserMessageOutcomes.delete(oldestRequestId);
        }}
        return outcome;
      }});
    _chatUserMessagePending.set(requestId, execution);
    return execution;
  }};

  // Existing MiniApps often forward only text. While their onUserMessage
  // Promise is alive, inherit its attachments on the first accepted turn in
  // that session. Never guess between concurrent messages; explicit request
  // ids or imageContexts let apps with parallel work select their own input.
  const _runAgent = async (prompt, opts = {{}}) => {{
    let input;
    if (opts.chatRequestId !== undefined) {{
      input = _chatUserMessageInputs.get(opts.chatRequestId);
      if (!input) throw new Error('Spark chat request is no longer active.');
    }} else {{
      const candidates = [..._chatUserMessageInputs.values()].filter(entry =>
        !opts.sessionId || !entry.payload.sessionId || entry.payload.sessionId === opts.sessionId);
      if (opts.imageContexts === undefined && candidates.length > 1
        && candidates.some(entry => entry.payload.imageContexts?.length)) {{
        throw new Error('Concurrent Spark image messages require an explicit chatRequestId or imageContexts.');
      }}
      if (candidates.length === 1) input = candidates[0];
    }}
    const images = opts.imageContexts === undefined && input
      && (!opts.sessionId || !input.sessions.has(opts.sessionId))
      ? input.payload.imageContexts : undefined;
    const result = await _rpc('agent.run', {{
      prompt, ...opts,
      ...(input ? {{ chatRequestId: input.requestId }} : {{}}),
      ...(images?.length ? {{ imageContexts: images }} : {{}}),
    }});
    // Explicit attachments (including []) also settle this message's choice
    // for the session; a later implicit follow-up must not re-attach them.
    if (input && result?.sessionId) input.sessions.add(result.sessionId);
    return result;
  }};

  function _applyAppearanceVars(vars) {{
    if (!vars || typeof vars !== 'object') return;
    const root = document.documentElement.style;
    for (const k of Object.keys(vars)) root.setProperty(k, vars[k]);
  }}

  let _appearanceMode = {appearance_mode_esc};
  // Default to en-US until the host pushes the real locale via 'openbitfun:event'.
  // The script below proactively requests it on startup.
  let _locale = 'en-US';

  // Agent bridge handlers registered through app.agent.expose(). Null means this
  // Spark declared no semantic state or actions, so the Agent only gets the
  // automatic observation below.
  let _agentBridge = null;

  // Automatic observation reports activity, not application state. Canvas draw
  // calls are not a live text model: clearing, compositing and multiple canvases
  // make a draw-call history misleading. Use declared state or pixels instead.
  const _AUTO_CANVAS_LIMIT = 4;
  let _autoFrames = 0;
  let _autoFrameAt = 0;
  let _autoInput = null;
  let _autoInputCount = 0;

  // A frozen loop and a running one look identical in a single screenshot.
  const _autoRequestFrame = window.requestAnimationFrame;
  if (typeof _autoRequestFrame === 'function') {{
    window.requestAnimationFrame = function (callback) {{
      return _autoRequestFrame.call(window, function (time) {{
        _autoFrames += 1;
        _autoFrameAt = Date.now();
        return callback(time);
      }});
    }};
  }}

  // Echo of what actually reached the app: an input that never arrived looks the
  // same as an input the game ignored, and this separates the two.
  ['keydown', 'keyup', 'pointerdown', 'wheel'].forEach((type) => {{
    window.addEventListener(type, (event) => {{
      _autoInputCount += 1;
      const key = type === 'wheel'
        ? Math.round(event.deltaY || 0)
        : (event.key !== undefined ? String(event.key) : (event.button !== undefined ? event.button : null));
      _autoInput = {{ type: type, key: key, at: Date.now() }};
    }}, {{ capture: true, passive: true }});
  }});

  const _autoCanvases = () => {{
    const canvases = [];
    try {{
      document.querySelectorAll('canvas').forEach((canvas) => {{
        if (canvases.length >= _AUTO_CANVAS_LIMIT) return;
        const rect = canvas.getBoundingClientRect();
        canvases.push({{
          width: canvas.width,
          height: canvas.height,
          cssWidth: Math.round(rect.width),
          cssHeight: Math.round(rect.height),
        }});
      }});
    }} catch (_error) {{}}
    return canvases;
  }};

  // Coordinates are in the app's own space; the viewport and canvas sizes let the
  // Agent map them onto a screenshot instead of guessing the scale.
  const _autoSnapshot = () => ({{
    source: _agentBridge && _agentBridge.observe ? 'declared' : 'auto',
    // Keep the legacy array shape, but explicitly report the observation gap.
    canvasText: [],
    canvasTextUnavailable: true,
    frames: _autoFrames,
    frameAgeMs: _autoFrameAt ? Date.now() - _autoFrameAt : null,
    input: _autoInput,
    inputCount: _autoInputCount,
    viewport: {{ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 }},
    canvases: _autoCanvases(),
    surface: (window.sparkUI && window.sparkUI.surface) || document.documentElement.getAttribute('data-spark-surface') || 'tab',
    errors: (window.sparkUI && typeof window.sparkUI.getErrors === 'function') ? window.sparkUI.getErrors() : [],
  }});

  const _agentBridgeCapabilities = () => {{
    // Automatic observation is always available; declared handlers only add
    // labels and semantic actions on top of it.
    const capabilities = ['auto-observe'];
    if (_agentBridge && _agentBridge.observe) capabilities.push('observe');
    if (_agentBridge && _agentBridge.act) capabilities.push('act');
    return capabilities;
  }};

  // Declared action names are optional and stay bounded: an app that lists the
  // action types its `act` handler answers spares the Agent from guessing, and
  // an app that lists nothing keeps exactly the older behavior. Names are
  // matched case-sensitively because the app decides what they mean.
  const _normalizeAgentActions = (values) => {{
    if (!Array.isArray(values)) return [];
    const names = [];
    for (const value of values) {{
      const raw = typeof value === 'string'
        ? value
        : (value && typeof value.type === 'string' ? value.type : '');
      const name = typeof raw === 'string' ? raw.trim() : '';
      if (!name || name.length > 48) continue;
      if (!/^[\x20-\x7e]+$/.test(name)) continue;
      if (names.indexOf(name) !== -1) continue;
      names.push(name);
      if (names.length >= 32) break;
    }}
    return names;
  }};

  // Announce on startup and again on every expose(), so a host that mounts later
  // still learns the bridge exists. The host pairs this frame by window identity,
  // so the app id is only echoed for the protocol's own consistency check.
  const _announceAgentBridge = () => {{
    window.parent.postMessage({{
      type: 'openbitfun:miniapp-agent-ready',
      schemaVersion: 'agent.v1',
      appId: {app_id_esc},
      capabilities: _agentBridgeCapabilities(),
      actions: (_agentBridge && Array.isArray(_agentBridge.actions)) ? _agentBridge.actions : [],
    }}, '*');
  }};

  const app = {{
    get appearanceMode() {{ return _appearanceMode; }},
    get locale() {{ return _locale; }},
    get surface() {{ return (window.sparkUI && window.sparkUI.surface) || document.documentElement.getAttribute('data-spark-surface') || 'tab'; }},
    get ui() {{ return window.sparkUI; }},
    appId: {app_id_esc},
    appDataDir: {app_data_esc},
    workspaceDir: {workspace_esc},
    platform: {platform_esc},
    mode: 'hosted',

    call: _call,

    fs: {{
      readFile:   (p, opts) => _call('fs.readFile', {{ path: p, ...(opts||{{}}) }}),
      // Host-owned, validated PNG/JPEG/WebP data URL read within {{appdata}}.
      readFileBase64: (p) => _call('fs.readFileBase64', {{ path: p }}),
      writeFile:  (p, data, opts) => _call('fs.writeFile', {{ path: p, data: typeof data === 'string' ? data : (data && data.toString ? data.toString() : ''), ...(opts||{{}}) }}),
      readdir:    (p, opts) => _call('fs.readdir', {{ path: p, ...(opts||{{}}) }}),
      stat:       (p) => _call('fs.stat', {{ path: p }}),
      mkdir:      (p, opts) => _call('fs.mkdir', {{ path: p, ...(opts||{{}}) }}),
      rm:         (p, opts) => _call('fs.rm', {{ path: p, ...(opts||{{}}) }}),
      copyFile:   (s, d) => _call('fs.copyFile', {{ src: s, dst: d }}),
      rename:     (o, n) => _call('fs.rename', {{ oldPath: o, newPath: n }}),
      appendFile: (p, data) => _call('fs.appendFile', {{ path: p, data: typeof data === 'string' ? data : String(data) }}),
    }},
    shell: {{ exec: (cmd, opts) => _call('shell.exec', Array.isArray(cmd) ? {{ args: cmd, ...(opts||{{}}) }} : {{ command: cmd, ...(opts||{{}}) }}) }},
    net:   {{ fetch: (url, opts) => _call('net.fetch', {{ url: typeof url === 'string' ? url : (url && url.url), ...(opts||{{}}) }}) }},
    os:    {{ info: () => _call('os.info', {{}}) }},
    system: {{
      openExternal: (url) => _rpc('system.openExternal', {{ url }}),
      revealInFolder: (path) => _rpc('system.revealInFolder', {{ path }}),
    }},
    storage: {{
      get: (key) => _call('storage.get', {{ key }}),
      set: (key, value) => _call('storage.set', {{ key, value }}),
    }},

    dialog: {{
      open:    (opts) => _rpc('dialog.open', opts || {{}}),
      save:    (opts) => _rpc('dialog.save', opts || {{}}),
      message: (opts) => _rpc('dialog.message', opts || {{}}),
    }},

    // Flint Bus namespace — fail-closed access to Flint Items, Workspace, and per-Spark Schedules.
    bus: {{
      call: (method, params) => _rpc(String(method || ''), params || {{}}),
      items: {{
        list:    (params) => _rpc('bus.items.list', params || {{}}),
        read:    (params) => _rpc('bus.items.read', params || {{}}),
        get:     (params) => _rpc('bus.items.get', params || {{}}),
        create:  (params) => _rpc('bus.items.create', params || {{}}),
        update:  (params) => _rpc('bus.items.update', params || {{}}),
        comment: (params) => _rpc('bus.items.comment', params || {{}}),
        close:   (params) => _rpc('bus.items.close', params || {{}}),
      }},
      workspace: {{
        read:        (params) => _rpc('bus.workspace.read', params || {{}}),
        active:      (params) => _rpc('bus.workspace.active', params || {{}}),
        list:        (params) => _rpc('bus.workspace.list', params || {{}}),
        subscribe:   (params) => _rpc('bus.workspace.subscribe', params || {{}}),
        unsubscribe: ()       => _rpc('bus.workspace.unsubscribe', {{}}),
      }},
      schedule: {{
        register: (params) => _rpc('bus.schedule.register', params || {{}}),
        list:     ()       => _rpc('bus.schedule.list', {{}}),
        pause:    (jobId)  => _rpc('bus.schedule.pause', {{ jobId }}),
        resume:   (jobId)  => _rpc('bus.schedule.resume', {{ jobId }}),
        cancel:   (jobIdOrOpts) => _rpc('bus.schedule.cancel', typeof jobIdOrOpts === 'string' ? {{ jobId: jobIdOrOpts }} : (jobIdOrOpts || {{}})),
        trigger:  (jobId)  => _rpc('bus.schedule.trigger', {{ jobId }}),
      }},
      onEvent:  (fn) => app.on('bus:event', fn),
      offEvent: (fn) => app.off('bus:event', fn),
    }},

    // AI namespace — proxies to host application AI client (no API key exposure).
    _aiStreams: {{}},
    ai: {{
      complete: (prompt, opts) => _rpc('ai.complete', {{ prompt, ...(opts || {{}}) }}),
      chat: (messages, opts) => {{
        const streamId = 'ai-stream-' + Math.random().toString(36).slice(2) + '-' + Date.now();
        const handlers = {{
          onChunk: opts && opts.onChunk,
          onDone:  opts && opts.onDone,
          onError: opts && opts.onError,
        }};
        app._aiStreams[streamId] = handlers;
        const rpcOpts = {{}};
        if (opts) {{
          if (opts.systemPrompt !== undefined) rpcOpts.systemPrompt = opts.systemPrompt;
          if (opts.model !== undefined) rpcOpts.model = opts.model;
          if (opts.maxTokens !== undefined) rpcOpts.maxTokens = opts.maxTokens;
          if (opts.temperature !== undefined) rpcOpts.temperature = opts.temperature;
        }}
        return _rpc('ai.chat', {{ messages, streamId, ...rpcOpts }}).then((result) => ({{
          streamId: result && result.streamId ? result.streamId : streamId,
          cancel: () => _rpc('ai.cancel', {{ streamId }}),
        }}), error => {{
          delete app._aiStreams[streamId];
          throw error;
        }});
      }},
      cancel:    (streamId) => _rpc('ai.cancel', {{ streamId }}),
      getModels: () => _rpc('ai.getModels', {{}}),
    }},

    // Agent namespace — full host agent turns (agent loop with tools and skills).
    // Requires manifest permissions.agent.enabled = true; enforced host-side.
    // `opts.displayText` may carry the user's original request for the shared
    // chat surface while `prompt` remains the Spark's internal agent protocol.
    // `opts.contextFiles` may carry bounded context published by the host as a
    // per-run virtual read-only snapshot.
    // Forward `payload.imageContexts` from chat.onUserMessage as
    // `opts.imageContexts` to preserve user image attachments. These contain
    // inline pixels, never authority to read an arbitrary host path.
    agent: {{
      ensureSession:  (opts) => _rpc('agent.ensureSession', opts || {{}}),
      // Explicit fresh conversation. Uses the existing host operation, so it
      // also works across older peers. Existing sessions/history are retained.
      createSession:  (opts) => _rpc('agent.ensureSession', {{ ...(opts || {{}}), sessionId: undefined }}),
      run:            (prompt, opts) => _runAgent(prompt, opts || {{}}),
      cancel:         (sessionId, turnId) => _rpc('agent.cancel', {{ sessionId, turnId }}),
      turnText:       (sessionId, turnId) => _rpc('agent.turnText', {{ sessionId, turnId }}),
      cancelStaleRuns: () => _rpc('agent.cancelStaleRuns', {{}}),
      onEvent:        (fn) => app.on('agent:event', fn),
      offEvent:       (fn) => app.off('agent:event', fn),

      // Reverse direction: expose bounded live state to the OpenBitFun Agent and
      // accept semantic actions from it. Only what the handlers return is
      // visible; the host never inspects app internals. Optional: every frame
      // already reports automatic observations (loop liveness, input
      // echo), and expose() layers labels and exact actions on top of that.
      //   app.agent.expose({{
      //     observe: () => ({{ score, lives, wave, player: {{ x, y }} }}),
      //     act: (action) => {{ /* e.g. {{ type: 'move', dx }} or {{ type: 'restart' }} */ }},
      //     actions: ['move', 'restart'],
      //   }});
      // `actions` is optional: declare the action types `act` answers so the
      // Agent does not have to guess them. It is advisory — the app still
      // decides what it accepts, and the host never blocks an undeclared name.
      // Needs no manifest permission: everything stays inside this frame.
      // Re-calling replaces the previous handlers so a restart can re-anchor.
      expose: (handlers) => {{
        const source = handlers || {{}};
        const observe = typeof source.observe === 'function' ? source.observe : null;
        const act = typeof source.act === 'function' ? source.act : null;
        if (!observe && !act) return false;
        _agentBridge = {{ observe, act, actions: _normalizeAgentActions(source.actions) }};
        _announceAgentBridge();
        return true;
      }},
    }},

    // Deck namespace — renders one slide HTML page in a hidden host WebView
    // and returns base64 PNG/PDF. Used by presentation MiniApps for
    // page-by-page export rasterization.
    deck: {{
      renderPage: (opts) => _rpc('deck.renderPage', opts || {{}}),
    }},

    // Chat namespace — floating session bubble integration for agentic
    // MiniApps. While this Spark's tab is active, `claimComposer` routes the
    // bubble composer to the Spark: user messages arrive via
    // 'chat:userMessage' instead of being sent to the host chat session, and
    // `focusSession` shows one of the Spark's own ensureSession/agent.run
    // sessions in the bubble so agent progress renders on the shared surface.
    // `claimComposer` may also register bounded host-rendered content
    // (`title`, `composer.placeholder`, and `welcome`) in that shared surface.
    // The Spark contributes declarative text, prompts, and a submit route;
    // it cannot replace or resize ChatInput or inject arbitrary host markup.
    // Requires manifest permissions.agent.enabled = true; enforced host-side.
    chat: {{
      claimComposer:   (opts) => _rpc('chat.claimComposer', opts || {{}}),
      releaseComposer: () => _rpc('chat.releaseComposer', {{}}),
      clearSession:    () => _rpc('chat.clearSession', {{}}),
      focusSession:    (sessionId) => _rpc('chat.focusSession', {{ sessionId }}),
      // Opens the bubble and prefills its composer without sending, so the
      // Spark can offer example prompts the user still edits and submits.
      setComposerDraft: (text) => _rpc('chat.setComposerDraft', {{ text }}),
      // Returning a Promise from the callback keeps realtime voice attached
      // until Spark post-processing and any Agent retries have completed.
      onUserMessage:   (fn) => app.on('chat:userMessage', fn),
      offUserMessage:  (fn) => app.off('chat:userMessage', fn),
    }},

    // Per-app titlebar actions are delivered only to this content view.
    chrome: {{
      onAction: (fn) => app.on('chrome:action', fn),
      offAction: (fn) => app.off('chrome:action', fn),
    }},

    // Clipboard namespace — proxies to host navigator.clipboard (bypasses sandbox restriction).
    clipboard: {{
      writeText: (text) => _rpc('clipboard.writeText', {{ text }}),
      readText:  () => _rpc('clipboard.readText', {{}}),
    }},

    // Notifications namespace; requires manifest permissions.notifications.system = true.
    notifications: {{
      system: (title, body) => _rpc('notifications.system', {{ title, body }}),
    }},

    _lifecycleHandlers: {{ activate: [], deactivate: [], appearanceChange: [], localeChange: [] }},
    onActivate:    (fn) => app._lifecycleHandlers.activate.push(fn),
    onDeactivate:  (fn) => app._lifecycleHandlers.deactivate.push(fn),
    onAppearanceChange: (fn) => app._lifecycleHandlers.appearanceChange.push(fn),
    /// Subscribe to host locale changes. Callback receives the locale id (e.g. "zh-CN").
    onLocaleChange: (fn) => app._lifecycleHandlers.localeChange.push(fn),

    /// Pick the best-matching string from an i18n table for the current locale.
    /// Resolution: current → zh-CN for Chinese variants → en-US → first value → fallback.
    /// Usage: app.t({{'en-US':'Hello','zh-CN':'你好','zh-TW':'你好'}}, 'Hello')
    t: (table, fallback) => {{
      if (!table || typeof table !== 'object') return fallback != null ? fallback : '';
      if (table[_locale]) return table[_locale];
      if (_locale && _locale.startsWith('zh') && table['zh-CN']) return table['zh-CN'];
      if (table['en-US']) return table['en-US'];
      if (table['zh-CN']) return table['zh-CN'];
      const keys = Object.keys(table);
      if (keys.length) return table[keys[0]];
      return fallback != null ? fallback : '';
    }},

    _eventHandlers: {{}},
    on:  (event, fn) => {{ (app._eventHandlers[event] = app._eventHandlers[event] || []).push(fn); }},
    off: (event, fn) => {{
      if (app._eventHandlers[event])
        app._eventHandlers[event] = app._eventHandlers[event].filter(f => f !== fn);
    }},
  }};

  const _onHostMessage = (e) => {{
    if (e.source !== window.parent) return;
    const data = e.data;
    if (data && _rpcPending.has(data.id) && ('result' in data || 'error' in data)) {{
      _finishRpc(data.id, data.error ? new Error(data.error.message || 'RPC error') : null, data.result);
      return;
    }}
    if (data?.type === 'openbitfun:event') {{
      const {{ event, payload }} = e.data;
      if (event === 'activate')    app._lifecycleHandlers.activate.forEach(f => f());
      if (event === 'deactivate')  app._lifecycleHandlers.deactivate.forEach(f => f());
      if (event === 'appearanceChange') {{
        if (payload && typeof payload === 'object') {{
          if (payload.vars) _applyAppearanceVars(payload.vars);
          if (payload.id) document.documentElement.setAttribute('data-openbitfun-appearance', payload.id);
          if (payload.mode) {{ _appearanceMode = payload.mode; document.documentElement.setAttribute('data-openbitfun-appearance-mode', _appearanceMode); }}
        }}
        app._lifecycleHandlers.appearanceChange.forEach(f => f(payload));
        (app._eventHandlers[event] || []).forEach(f => f(payload));
      }} else if (event === 'localeChange') {{
        if (payload && typeof payload === 'object' && typeof payload.locale === 'string') {{
          _locale = payload.locale;
          document.documentElement.setAttribute('lang', _locale);
        }}
        app._lifecycleHandlers.localeChange.forEach(f => f(_locale));
        (app._eventHandlers[event] || []).forEach(f => f(_locale));
      }} else if (event === 'ai:stream') {{
        // Route AI stream chunks to the registered callbacks
        if (payload && payload.streamId) {{
          const h = app._aiStreams[payload.streamId];
          if (h) {{
            if (payload.type === 'chunk' && h.onChunk) h.onChunk(payload.data || {{}});
            if (payload.type === 'done') {{
              delete app._aiStreams[payload.streamId];
              if (h.onDone) h.onDone(payload.data || {{}});
            }}
            if (payload.type === 'error') {{
              delete app._aiStreams[payload.streamId];
              if (h.onError) h.onError(payload.data || {{}});
            }}
          }}
        }}
      }} else if (event === 'worker:event') {{
        // Forward Worker push events to registered app.on('worker:*', ...) handlers
        if (payload && payload.event) {{
          const evtKey = 'worker:' + payload.event;
          (app._eventHandlers[evtKey] || []).forEach(f => f(payload.data));
          (app._eventHandlers['worker:*'] || []).forEach(f => f(payload.event, payload.data));
        }}
      }} else if (event === 'chat:userMessage') {{
        const handlers = app._eventHandlers[event] || [];
        const requestId = payload && typeof payload.requestId === 'string'
          ? payload.requestId
          : '';
        if (!requestId) {{
          handlers.forEach(f => f(payload));
        }} else {{
          void _runChatUserMessage(requestId, payload, handlers)
            .then((outcome) => _rpc('chat.completeUserMessage', {{ requestId, ...outcome }}))
            .catch(() => undefined);
        }}
      }} else {{
        (app._eventHandlers[event] || []).forEach(f => f(payload));
      }}
      return;
    }}

    // Agent bridge requests share the same parent-window receiver as events and RPC replies.
    if (!data || (data.type !== 'openbitfun:miniapp-agent-request' && data.type !== 'flint:spark-agent-request')) return;
    const reply = (ok, value, error) => {{
      window.parent.postMessage({{
        type: 'openbitfun:miniapp-agent-response',
        requestId: data.requestId,
        ok: ok === true,
        value: value === undefined ? null : value,
        error: error ? String(error) : undefined,
      }}, '*');
    }};
    if (data.schemaVersion !== 'agent.v1') {{
      reply(false, null, 'Unsupported agent bridge schema version');
      return;
    }}
    if (data.method === 'observe') {{
      // One envelope for every app: `state` is the app's own declaration (null
      // when it declared nothing) and `auto` is what this runtime observed.
      const observe = _agentBridge && _agentBridge.observe;
      if (typeof observe !== 'function') {{
        reply(true, {{ state: null, auto: _autoSnapshot() }});
        return;
      }}
      Promise.resolve()
        .then(() => observe())
        .then(
          (state) => reply(true, {{
            state: state === undefined ? null : state,
            auto: _autoSnapshot(),
          }}),
          (error) => reply(false, null, (error && error.message) || error),
        );
      return;
    }}
    if (data.method === 'act') {{
      const act = _agentBridge && _agentBridge.act;
      if (typeof act !== 'function') {{
        reply(false, null, "This Spark does not expose 'act'. Input actions and autoplay through key/click remain available.");
        return;
      }}
      Promise.resolve()
        .then(() => act(data.action))
        .then(
          (value) => reply(true, value),
          (error) => reply(false, null, (error && error.message) || error),
        );
      return;
    }}
    if (data.method === 'input') {{
      // Independent Spark windows cannot be reached through the Web UI DOM
      // router, but the authenticated Shell can still deliver a normal browser
      // key event into this frame. This keeps Canvas games controllable without
      // granting the host arbitrary JavaScript evaluation or OS-level input.
      const action = data.action && typeof data.action === 'object' ? data.action : {{}};
      const rawKey = typeof action.key === 'string' ? action.key : '';
      const trimmedKey = rawKey === ' ' ? ' ' : rawKey.trim();
      const keyContract = {agent_key_contract};
      const key = keyContract.aliases[trimmedKey.toLowerCase()] || trimmedKey;
      if (!key) {{ reply(false, null, 'Input requires a non-empty key'); return; }}
      const modifiers = Array.isArray(action.modifiers) ? action.modifiers : [];
      const init = {{
        key,
        code: keyContract.codes[key.toLowerCase()]
          || (/^[a-z]$/i.test(key) ? 'Key' + key.toUpperCase() : /^[0-9]$/.test(key) ? 'Digit' + key : key),
        bubbles: true,
        cancelable: true,
        altKey: modifiers.some(value => String(value).toLowerCase() === 'alt'),
        ctrlKey: modifiers.some(value => String(value).toLowerCase() === 'control'),
        metaKey: modifiers.some(value => String(value).toLowerCase() === 'meta'),
        shiftKey: modifiers.some(value => String(value).toLowerCase() === 'shift'),
      }};
      const holdMs = Math.max(0, Math.min(2000, Number(action.holdMs) || 0));
      const target = document.activeElement && document.activeElement !== document.body
        ? document.activeElement
        : document.body;
      try {{
        target.dispatchEvent(new KeyboardEvent('keydown', init));
        if (!['alt', 'control', 'meta', 'shift'].includes(key.toLowerCase())) target.dispatchEvent(new KeyboardEvent('keypress', init));
        Promise.resolve()
          .then(() => holdMs > 0 ? new Promise(resolve => setTimeout(resolve, holdMs)) : undefined)
          .then(() => {{
            target.dispatchEvent(new KeyboardEvent('keyup', init));
            reply(true, {{ accepted: true, key, holdMs }});
          }})
          .catch(error => reply(false, null, (error && error.message) || error));
      }} catch (error) {{
        reply(false, null, (error && error.message) || error);
      }}
      return;
    }}
    reply(false, null, 'Unsupported bridge method: ' + String(data.method));
  }};
  window.addEventListener('message', _onHostMessage);
  // pagehide also covers navigation/unload without disqualifying the page from BFCache.
  window.addEventListener('pagehide', () => {{
    _rpcClosed = true;
    app._aiStreams = {{}};
    window.removeEventListener('message', _onHostMessage);
    for (const id of _rpcPending.keys()) _finishRpc(id, new Error('Spark bridge is closed'));
  }});
  window.addEventListener('pageshow', (event) => {{
    if (event.persisted && _rpcClosed) {{
      _rpcClosed = false;
      window.addEventListener('message', _onHostMessage);
    }}
  }});

  window.app = app;
  if (!window.spark) {{
    window.spark = {{
      version: '2.0.0',
      get surface() {{ return app.surface; }},
      theme: {{ get colorScheme() {{ return _appearanceMode; }} }},
      storage: app.storage,
      ui: window.sparkUI,
      app: app,
    }};
  }}
  document.documentElement.setAttribute('data-openbitfun-appearance-mode', _appearanceMode);
  _announceAgentBridge();
  window.parent.postMessage({{ method: 'openbitfun/request-appearance' }}, '*');
  window.parent.postMessage({{ method: 'openbitfun/request-locale' }}, '*');
}})();
"#,
        app_id_esc = app_id_esc,
        app_data_esc = app_data_esc,
        workspace_esc = workspace_esc,
        appearance_mode_esc = appearance_mode_esc,
        platform_esc = platform_esc,
        agent_key_contract = include_str!("../../../../shared/miniapp-agent/keys.json"),
    )
}

fn escape_js_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '<' => out.push_str("\\u003c"),
            '>' => out.push_str("\\u003e"),
            '&' => out.push_str("\\u0026"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

fn is_safe_csp_source_token(token: &str) -> bool {
    let trimmed = token.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return false;
    }
    if trimmed.chars().any(|c| {
        c.is_whitespace()
            || c.is_control()
            || matches!(c, ';' | ',' | '"' | '\'' | '<' | '>' | '\\' | '&')
    }) {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    // Reject bare wildcard and bare scheme sources (`data:`, `blob:`, `http:`, `ws:`, etc.).
    if lower == "*" || lower.ends_with(':') {
        return false;
    }
    if let Some((scheme, rest)) = lower.split_once("://") {
        if !matches!(scheme, "https" | "http" | "wss" | "ws") {
            return false;
        }
        let (host_part, path_part) = match rest.split_once('/') {
            Some((h, p)) => (h, Some(p)),
            None => (rest, None),
        };
        if host_part.is_empty()
            || host_part == "*"
            || host_part.contains('@')
            || host_part.contains('?')
            || host_part.contains('#')
        {
            return false;
        }
        if let Some(path) = path_part {
            if path.contains('?') || path.contains('#') || path.contains('*') {
                return false;
            }
        }
        if host_part.contains(':') {
            return is_valid_csp_host_port(host_part);
        }
        return is_valid_csp_host_pattern(host_part);
    }
    if lower.contains(':') && !is_valid_csp_host_port(&lower) {
        return false;
    }
    let host = lower.split(':').next().unwrap_or("");
    is_valid_csp_host_pattern(host)
}

fn is_valid_csp_host_port(host_port: &str) -> bool {
    let Some((host, port)) = host_port.split_once(':') else {
        return false;
    };
    if host.is_empty() || port.is_empty() {
        return false;
    }
    (port == "*" || port.bytes().all(|b| b.is_ascii_digit())) && is_valid_csp_host_pattern(host)
}

fn is_valid_csp_host_pattern(host: &str) -> bool {
    if host.is_empty() || host == "*" {
        return false;
    }
    let body = host.strip_prefix("*.").unwrap_or(host);
    if body.is_empty()
        || body.starts_with('.')
        || body.ends_with('.')
        || body.contains("..")
        || body.contains('*')
    {
        return false;
    }
    body.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
}

/// Build Import Map script tag from ESM dependencies (esm.sh URLs).
pub fn build_import_map(deps: &[EsmDep]) -> String {
    let mut imports = serde_json::Map::new();
    for dep in deps {
        let url = dep.url.clone().unwrap_or_else(|| match &dep.version {
            Some(v) => format!("https://esm.sh/{}@{}", dep.name, v),
            None => format!("https://esm.sh/{}", dep.name),
        });
        imports.insert(dep.name.clone(), serde_json::Value::String(url));
    }
    let json = serde_json::json!({ "imports": imports })
        .to_string()
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    format!(r#"<script type="importmap">{}</script>"#, json)
}

/// Build CSP meta content from permissions (net.allow → connect-src).
pub fn build_csp_content(permissions: &SparkPermissions) -> String {
    let net_allow = permissions
        .net
        .as_ref()
        .and_then(|n| n.allow.as_ref())
        .map(|v| v.iter().map(|d| d.as_str()).collect::<Vec<_>>())
        .unwrap_or_default();

    let connect_src = if net_allow.is_empty() {
        "'self'".to_string()
    } else if net_allow.contains(&"*") {
        "'self' *".to_string()
    } else {
        let safe: Vec<String> = net_allow
            .iter()
            .filter(|d| is_safe_csp_source_token(d))
            .map(|d| d.trim().to_string())
            .collect();
        if safe.is_empty() {
            "'self'".to_string()
        } else {
            format!("'self' https://esm.sh {}", safe.join(" "))
        }
    };

    format!(
        "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https:; style-src 'self' 'unsafe-inline' https:; connect-src {}; img-src 'self' data: blob: https: http://127.0.0.1:* http://localhost:*; media-src 'self' data: blob: https: http://127.0.0.1:* http://localhost:*; font-src 'self' https:; object-src 'none'; base-uri 'self';",
        connect_src
    )
}

/// CSP for reviewed marketplace MiniApps.
///
/// Marketplace code is immutable after review and may only reach the network
/// through the trusted `app.net.fetch` host bridge. Inline code is required
/// because the compiler assembles the reviewed package into a single `srcdoc`
/// document, but remote scripts, eval, frames, workers and direct connections
/// are all denied.
pub fn build_market_csp_content() -> &'static str {
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src data: blob:; font-src data:; media-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';"
}

/// Scroll boundary script (reuse same logic as MCP App).
pub fn scroll_boundary_script() -> &'static str {
    r#"<script>(()=>{const s=(e)=>{for(let n=e.target;n;n=n.parentNode){if(!(n instanceof Element))continue;if(n===document.documentElement||n===document.body)continue;const o=window.getComputedStyle(n).overflowY;if(o==='hidden'||o==='visible')continue;if(e.deltaY<0&&n.scrollTop>0)return false;if(e.deltaY>0&&n.scrollTop+n.clientHeight<n.scrollHeight)return false;}return true};window.addEventListener('wheel',e=>{if(!e.defaultPrevented&&s(e))window.parent.postMessage({jsonrpc:'2.0',method:'openbitfun/sandbox-wheel',params:{deltaX:e.deltaX,deltaY:e.deltaY,deltaZ:e.deltaZ,deltaMode:e.deltaMode}},'*')},{passive:true});})();</script>"#
}

/// Minimal Spark iframe first-paint contract before the host sends Appearance variables.
pub fn build_miniapp_default_appearance_css() -> &'static str {
    include_str!("generated/default_appearance_style.html")
}

/// Shared offline Spark UI Kit CSS bound to host `--openbitfun-*` variables.
pub fn build_spark_ui_css() -> String {
    format!(
        "<style id=\"flint-spark-ui\">\n{}\n</style>",
        include_str!("../../../../shared/spark-ui/spark-ui.css")
    )
}

/// Shared offline Spark UI helper script (`window.sparkUI` + runtime error capture).
pub fn build_spark_ui_helper_script() -> String {
    format!(
        "<script id=\"flint-spark-ui-helper\">\n{}\n</script>",
        include_str!("../../../../shared/spark-ui/spark-ui-helper.js")
    )
}

#[cfg(test)]
mod tests {
    use super::build_bridge_script;

    fn script() -> String {
        build_bridge_script("app-1", "/data/app-1", "/workspace", "light", "macos")
    }

    #[test]
    fn the_announcement_carries_the_declared_actions() {
        let script = script();
        // The Agent learns action names from the announcement, so the field has to
        // travel with the capabilities an older app already reports.
        assert!(script.contains("capabilities: _agentBridgeCapabilities()"));
        assert!(script.contains("actions: (_agentBridge && Array.isArray(_agentBridge.actions))"));
    }

    #[test]
    fn declared_actions_stay_optional_bounded_and_case_sensitive() {
        let script = script();
        // An app that declares nothing must behave exactly as before, so the
        // normalizer returns an empty list instead of inventing a vocabulary.
        assert!(script.contains("const _normalizeAgentActions = (values) => {"));
        assert!(script.contains("if (!Array.isArray(values)) return [];"));
        assert!(script.contains("if (names.length >= 32) break;"));
        assert!(script.contains("if (names.indexOf(name) !== -1) continue;"));
        // Action names are the app's own identifiers: no case folding here.
        assert!(!script.contains("names.push(name.toLowerCase"));
        assert!(script.contains("actions: _normalizeAgentActions(source.actions)"));
    }

    #[test]
    fn security_escapes_script_breakout_in_bridge_and_import_map_and_blocks_csp_injection() {
        use crate::model::{EsmDep, NetPermissions, SparkPermissions};
        use super::{build_csp_content, build_import_map};

        let script = build_bridge_script(
            "app</script><script>alert(1)</script>",
            "/data/a</script>b",
            "/ws/\u{2028}evil",
            "dark",
            "win32",
        );
        assert!(!script.contains("</script>"));
        assert!(script.contains("\\u003c/script\\u003e"));
        assert!(script.contains("\\u2028"));

        let import_map = build_import_map(&[EsmDep {
            name: "pkg".to_string(),
            version: None,
            url: Some("https://esm.sh/x</script><img src=x onerror=alert(1)>".to_string()),
        }]);
        assert!(!import_map.contains("</script><img"));
        assert!(import_map.contains("\\u003c/script\\u003e"));

        let csp = build_csp_content(&SparkPermissions {
            net: Some(NetPermissions {
                allow: Some(vec![
                    "api.example.com".to_string(),
                    "*.trusted.example.com".to_string(),
                    "https://cdn.example.com".to_string(),
                    "evil.com; script-src 'unsafe-inline' http://attacker.test".to_string(),
                    "bad.com,connect-src *".to_string(),
                    "data:".to_string(),
                    "blob:".to_string(),
                    "http:".to_string(),
                    "ws:".to_string(),
                ]),
            }),
            ..Default::default()
        });
        let connect_directive = csp
            .split(';')
            .map(str::trim)
            .find(|part| part.starts_with("connect-src "))
            .expect("connect-src directive present");
        assert!(connect_directive.contains("api.example.com"));
        assert!(connect_directive.contains("*.trusted.example.com"));
        assert!(connect_directive.contains("https://cdn.example.com"));
        assert!(!connect_directive.contains("'self' 'self'"));
        assert!(!csp.contains("attacker.test"));
        assert!(!csp.contains("bad.com"));
        assert!(!connect_directive.contains(" data:"));
        assert!(!connect_directive.contains(" blob:"));
        assert!(!connect_directive.contains(" http:"));
        assert!(!connect_directive.contains(" ws:"));
    }
}
