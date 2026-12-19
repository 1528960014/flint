(function () {
  if (window.sparkUI) return;
  var ICONS = {
    play: '<polygon points="6 3 20 12 6 21 6 3"/>',
    pause: '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
    reset: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
    refresh: '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>',
    rotateCw: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4.5v4.8h-4.8"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15H4.5A2.5 2.5 0 0 1 2 12.5v-8A2.5 2.5 0 0 1 4.5 2h8A2.5 2.5 0 0 1 15 4.5V5"/>',
    clipboardPaste: '<rect x="8" y="2.5" width="8" height="3.5" rx="1.2"/><path d="M16 4.5h2A2.5 2.5 0 0 1 20.5 7v12A2.5 2.5 0 0 1 18 21.5H6A2.5 2.5 0 0 1 3.5 19V7A2.5 2.5 0 0 1 6 4.5h2"/><path d="M12 10.5v6"/><path d="m9.5 14 2.5 2.5 2.5-2.5"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    checkSquare: '<rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="m8.5 12.2 2.4 2.4 4.8-5.1"/>',
    plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    minus: '<path d="M5 12h14"/>',
    trash: '<path d="M4 6.5h16"/><path d="M9.5 6.5V4.8A1.3 1.3 0 0 1 10.8 3.5h2.4a1.3 1.3 0 0 1 1.3 1.3v1.7"/><path d="M6.5 6.5 7.4 19a2 2 0 0 0 2 1.8h5.2a2 2 0 0 0 2-1.8l.9-12.5"/>',
    edit: '<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>',
    search: '<circle cx="11" cy="11" r="7.5"/><path d="m20 20-3.8-3.8"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>',
    more: '<circle cx="6" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
    download: '<path d="M12 4v11"/><path d="m7.5 11.5 4.5 4.5 4.5-4.5"/><path d="M4 19.5h16"/>',
    upload: '<path d="M12 16V5"/><path d="m7.5 9.5 4.5-4.5 4.5 4.5"/><path d="M4 19.5h16"/>',
    sparkles: '<path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3L12 3Z"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    calendar: '<rect x="3.5" y="4.5" width="17" height="16" rx="3"/><path d="M8 2.8v3"/><path d="M16 2.8v3"/><path d="M3.5 9.5h17"/>',
    filter: '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>',
    sliders: '<line x1="4" x2="20" y1="6.5" y2="6.5"/><line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="17.5" y2="17.5"/><circle cx="9" cy="6.5" r="2"/><circle cx="15.5" cy="12" r="2"/><circle cx="10.5" cy="17.5" r="2"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    info: '<circle cx="12" cy="12" r="9.5"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
    alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
    moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
    pin: '<path d="M12 17v5"/><path d="M6.5 15.5h11l-1.8-2.2V7.5l1.3-1.5V4.5H7V6l1.3 1.5v5.8z"/>',
    external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
    expand: '<path d="M15 3h6v6"/><path d="m21 3-7 7"/><path d="M9 21H3v-6"/><path d="m3 21 7-7"/>',
    locate: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v3"/><path d="M12 18.5v3"/><path d="M2.5 12h3"/><path d="M18.5 12h3"/>',
    crop: '<path d="M6.5 3v12.5A2 2 0 0 0 8.5 17.5H21"/><path d="M3 6.5h12.5a2 2 0 0 1 2 2V21"/>',
    tidy: '<rect x="3.5" y="4" width="7" height="7" rx="1.8"/><rect x="13.5" y="4" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="6.5" rx="1.8"/><rect x="13.5" y="13.5" width="7" height="6.5" rx="1.8"/>',
    stickyNote: '<path d="M5 4h14a1.5 1.5 0 0 1 1.5 1.5v9.8L15.3 20.5H5A1.5 1.5 0 0 1 3.5 19V5.5A1.5 1.5 0 0 1 5 4z"/><path d="M15 20.5V15h5.5"/>',
    layers: '<polygon points="12 3 3 8 12 13 21 8 12 3"/><polyline points="3 13 12 18 21 13"/><polyline points="3 18 12 23 21 18"/>',
    gridDense: '<rect x="3" y="3" width="5" height="5" rx="1.2"/><rect x="10" y="3" width="5" height="5" rx="1.2"/><rect x="17" y="3" width="4" height="5" rx="1.2"/><rect x="3" y="10" width="5" height="5" rx="1.2"/><rect x="10" y="10" width="5" height="5" rx="1.2"/><rect x="17" y="10" width="4" height="5" rx="1.2"/><rect x="3" y="17" width="5" height="4" rx="1.2"/><rect x="10" y="17" width="5" height="4" rx="1.2"/>',
    gridLarge: '<rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="8" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/><rect x="13" y="13" width="8" height="8" rx="2"/>',
    fitFrame: '<path d="M4 9V6.5A2.5 2.5 0 0 1 6.5 4H9"/><path d="M15 4h2.5A2.5 2.5 0 0 1 20 6.5V9"/><path d="M20 15v2.5A2.5 2.5 0 0 1 17.5 20H15"/><path d="M9 20H6.5A2.5 2.5 0 0 1 4 17.5V15"/><rect x="8" y="8.5" width="8" height="7" rx="1.5"/>',
    folder: '<path d="M3.5 7.5A2.5 2.5 0 0 1 6 5h4l1.8 2H18a2.5 2.5 0 0 1 2.5 2.5v8A2.5 2.5 0 0 1 18 20H6a2.5 2.5 0 0 1-2.5-2.5z"/>',
    folderPlus: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4.2l1.8 2h7A2.5 2.5 0 0 1 21 9.5v8A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5z"/><path d="M12 11v5"/><path d="M9.5 13.5h5"/>',
    file: '<path d="M15 2.5H6.5A2 2 0 0 0 4.5 4.5v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V8Z"/><path d="M14.5 2.5V8H19.5"/>',
    image: '<rect width="18" height="18" x="3" y="3" rx="3"/><circle cx="9" cy="9" r="1.8"/><path d="m21 15-3.4-3.4a2 2 0 0 0-2.8 0L6 20.5"/>',
    imagePlus: '<rect x="3" y="4" width="16" height="15" rx="3"/><circle cx="8.5" cy="9.2" r="1.5"/><path d="m4.5 16.5 4.2-4.1a1.4 1.4 0 0 1 2 0l2.8 2.8"/><path d="M19 14v6"/><path d="M16 17h6"/>',
    code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
    terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
    send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
    star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
    chevronRight: '<path d="m9.5 6 6 6-6 6"/>',
    chevronDown: '<path d="m6 9.5 6 6 6-6"/>',
  };

  var EMPTY_ARTS = {
    board: '<svg width="96" height="72" viewBox="0 0 104 78" fill="none" aria-hidden="true"><rect x="10" y="18" width="42" height="34" rx="8" transform="rotate(-8 10 18)" fill="var(--spark-surface-subtle)" stroke="var(--spark-border)" stroke-width="1.3"/><rect x="52" y="16" width="42" height="34" rx="8" transform="rotate(8 52 16)" fill="var(--spark-surface-subtle)" stroke="var(--spark-border)" stroke-width="1.3"/><rect x="24" y="13" width="56" height="48" rx="10" fill="var(--spark-surface-elevated)" stroke="color-mix(in srgb, var(--spark-accent) 45%, var(--spark-border))" stroke-width="1.5"/><circle cx="40" cy="29" r="3" fill="var(--spark-accent)"/><path d="M33 46l10.5-10a2 2 0 0 1 2.8 0l5.4 5.1 4.6-4.4a1.8 1.8 0 0 1 2.5 0l8.2 9.3" stroke="var(--spark-accent)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    document: '<svg width="88" height="72" viewBox="0 0 96 76" fill="none" aria-hidden="true"><rect x="18" y="10" width="52" height="58" rx="9" fill="var(--spark-surface-subtle)" stroke="var(--spark-border)" stroke-width="1.3"/><rect x="26" y="14" width="52" height="54" rx="9" fill="var(--spark-surface-elevated)" stroke="color-mix(in srgb, var(--spark-accent) 45%, var(--spark-border))" stroke-width="1.5"/><path d="M36 28h28M36 38h32M36 48h20" stroke="var(--spark-text-muted)" stroke-width="2" stroke-linecap="round"/></svg>',
    chart: '<svg width="92" height="72" viewBox="0 0 96 76" fill="none" aria-hidden="true"><rect x="12" y="12" width="72" height="52" rx="10" fill="var(--spark-surface-elevated)" stroke="var(--spark-border)" stroke-width="1.4"/><rect x="24" y="38" width="9" height="16" rx="3" fill="color-mix(in srgb, var(--spark-accent) 32%, transparent)"/><rect x="38" y="29" width="9" height="25" rx="3" fill="color-mix(in srgb, var(--spark-accent) 55%, transparent)"/><rect x="52" y="34" width="9" height="20" rx="3" fill="color-mix(in srgb, var(--spark-accent) 42%, transparent)"/><rect x="66" y="22" width="9" height="32" rx="3" fill="var(--spark-accent)"/></svg>',
  };

  var _errors = [];
  var _pushError = function (entry) {
    _errors.push(entry);
    if (_errors.length > 20) _errors.shift();
  };
  window.addEventListener('error', function (ev) {
    _pushError({
      type: 'error',
      message: String(ev.message || 'Runtime error'),
      line: ev.lineno || 0,
      column: ev.colno || 0,
      at: Date.now(),
    });
  });
  window.addEventListener('unhandledrejection', function (ev) {
    var reason = ev.reason;
    _pushError({
      type: 'unhandledrejection',
      message: reason instanceof Error ? reason.message : String(reason || 'Unhandled rejection'),
      at: Date.now(),
    });
  });

  var VALID_SURFACES = {
    inline: true,
    tab: true,
    window: true,
    widget: true,
    stage: true,
    tile: true,
    pip: true,
    island: true,
    sidebar_widget: true,
    command: true,
    background: true,
  };

  function resolveSurface() {
    var attr = document.documentElement.getAttribute('data-spark-surface');
    if (attr && VALID_SURFACES[attr]) return attr;
    try {
      var param = new URLSearchParams(window.location.search).get('surface');
      if (param && VALID_SURFACES[param]) {
        document.documentElement.setAttribute('data-spark-surface', param);
        return param;
      }
    } catch (_e) {}
    document.documentElement.setAttribute('data-spark-surface', 'stage');
    return 'stage';
  }
  resolveSurface();

  var _rpcSeq = 0;
  var _pendingRpc = {};
  var _surfaceActionListeners = [];
  var _surfaceChangeListeners = [];
  var _busEventListeners = [];

  function callHostRpc(method, params) {
    return new Promise(function (resolve, reject) {
      if (!window.parent || window.parent === window) {
        reject(new Error('Spark host bridge unavailable'));
        return;
      }
      var id = 'spark_surface_' + (++_rpcSeq) + '_' + Date.now();
      var timer = setTimeout(function () {
        if (_pendingRpc[id]) {
          delete _pendingRpc[id];
          reject(new Error('Spark host RPC timed out: ' + method));
        }
      }, 15000);
      _pendingRpc[id] = { resolve: resolve, reject: reject, timer: timer };
      window.parent.postMessage(
        { jsonrpc: '2.0', id: id, method: method, params: params || {} },
        '*',
      );
    });
  }

  var _agentTools = {};
  var _agentObserve = null;
  var _agentAppId = '';

  function resolveSparkAppId(explicitId) {
    if (explicitId && String(explicitId).trim()) return String(explicitId).trim();
    if (_agentAppId) return _agentAppId;
    var attr = document.documentElement.getAttribute('data-spark-id');
    if (attr && attr.trim()) return attr.trim();
    try {
      var host = String(window.location.hostname || '');
      if (host.indexOf('spark.') === 0 && host.endsWith('.localhost')) {
        return host.slice('spark.'.length, host.length - '.localhost'.length);
      }
      if (host.endsWith('.localhost')) {
        var prefix = host.slice(0, host.length - '.localhost'.length);
        if (prefix && prefix !== 'spark') return prefix;
      }
      var param = new URLSearchParams(window.location.search).get('appId');
      if (param && param.trim()) return param.trim();
    } catch (_e) {}
    return '';
  }

  function announceAgentTools() {
    if (!window.parent || window.parent === window) return;
    var actionNames = Object.keys(_agentTools);
    var caps = [];
    if (typeof _agentObserve === 'function') caps.push('observe');
    if (actionNames.length > 0) caps.push('act');
    var appId = resolveSparkAppId();
    if (caps.length === 0 || !appId) return;
    window.parent.postMessage(
      {
        type: 'openbitfun:miniapp-agent-ready',
        schemaVersion: 'agent.v1',
        appId: appId,
        capabilities: caps,
        actions: actionNames,
      },
      '*',
    );
  }

  function invokeRegisteredTool(actionName, payload) {
    var fn = _agentTools[actionName];
    if (typeof fn !== 'function') {
      throw new Error('Unknown Spark tool: ' + actionName);
    }
    return fn(payload || {});
  }

  window.addEventListener('message', function (ev) {
    var msg = ev && ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.id && _pendingRpc[msg.id]) {
      var entry = _pendingRpc[msg.id];
      delete _pendingRpc[msg.id];
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || String(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (msg.type === 'openbitfun:event' && msg.event === 'bus:event') {
      var busPayload = msg.payload || {};
      for (var bi = 0; bi < _busEventListeners.length; bi++) {
        try {
          _busEventListeners[bi](busPayload);
        } catch (_busErr) {}
      }
      return;
    }
    if (msg.type === 'openbitfun:event' && msg.event === 'spark:surface-change') {
      var nextSurface = msg.payload && msg.payload.surface;
      if (nextSurface && VALID_SURFACES[nextSurface]) {
        document.documentElement.setAttribute('data-spark-surface', nextSurface);
        for (var si = 0; si < _surfaceChangeListeners.length; si++) {
          try {
            _surfaceChangeListeners[si](nextSurface);
          } catch (_sErr) {}
        }
      }
      return;
    }
    if (msg.type === 'openbitfun:event' && msg.event === 'spark:surface-action') {
      var payload = msg.payload || {};
      if (payload.action && typeof _agentTools[payload.action] === 'function') {
        try {
          Promise.resolve(invokeRegisteredTool(payload.action, payload.payload || {})).catch(function () {});
        } catch (_toolErr) {}
      }
      for (var i = 0; i < _surfaceActionListeners.length; i++) {
        try {
          _surfaceActionListeners[i](payload);
        } catch (_err) {}
      }
      return;
    }
    if (msg.type === 'openbitfun:miniapp-agent-request' && msg.requestId) {
      var reqId = msg.requestId;
      var sendResp = function (ok, valueOrErr) {
        if (!window.parent || window.parent === window) return;
        window.parent.postMessage(
          ok
            ? { type: 'openbitfun:miniapp-agent-response', schemaVersion: 'agent.v1', requestId: reqId, ok: true, value: valueOrErr }
            : { type: 'openbitfun:miniapp-agent-response', schemaVersion: 'agent.v1', requestId: reqId, ok: false, error: String(valueOrErr) },
          '*',
        );
      };
      if (msg.method === 'observe') {
        if (typeof _agentObserve !== 'function') {
          sendResp(false, 'Spark did not register an observe handler');
          return;
        }
        Promise.resolve()
          .then(function () { return _agentObserve(); })
          .then(function (state) { sendResp(true, { state: state }); })
          .catch(function (err) { sendResp(false, err && err.message ? err.message : String(err)); });
        return;
      }
      if (msg.method === 'act') {
        var actObj = msg.action;
        var actType = typeof actObj === 'string'
          ? actObj
          : (actObj && typeof actObj === 'object' ? (actObj.type || actObj.name || actObj.action) : '');
        var actParams = actObj && typeof actObj === 'object' ? (actObj.params || actObj.payload || actObj) : {};
        if (!actType || typeof _agentTools[actType] !== 'function') {
          sendResp(false, 'Unsupported Spark tool action: ' + String(actType || '(empty)'));
          return;
        }
        Promise.resolve()
          .then(function () { return invokeRegisteredTool(actType, actParams); })
          .then(function (res) { sendResp(true, res === undefined ? { ok: true } : res); })
          .catch(function (err) { sendResp(false, err && err.message ? err.message : String(err)); });
      }
    }
  });

  window.sparkAgentTools = {
    register: function (config) {
      if (!config || typeof config !== 'object') return;
      if (config.appId && String(config.appId).trim()) {
        _agentAppId = String(config.appId).trim();
      }
      if (typeof config.observe === 'function') {
        _agentObserve = config.observe;
      }
      if (config.tools && typeof config.tools === 'object') {
        var keys = Object.keys(config.tools);
        for (var k = 0; k < keys.length; k++) {
          if (typeof config.tools[keys[k]] === 'function') {
            _agentTools[keys[k]] = config.tools[keys[k]];
          }
        }
      }
      announceAgentTools();
    },
    list: function () { return Object.keys(_agentTools); },
  };

  window.sparkSurface = {
    getSurface: function () { return resolveSurface(); },
    mountTile: function (options) { return callHostRpc('surface.mountTile', options || {}); },
    openStage: function () { return callHostRpc('surface.openStage', {}); },
    openPip: function (options) { return callHostRpc('surface.openPip', options || {}); },
    closePip: function () { return callHostRpc('surface.closePip', {}); },
    snapPip: function (corner) { return callHostRpc('surface.snapPip', { corner: corner }); },
    openMedia: function (url, title) {
      return callHostRpc('media.openWebview', { url: String(url || ''), title: title ? String(title) : undefined });
    },
    updateIsland: function (state) { return callHostRpc('surface.updateIsland', state || {}); },
    clearIsland: function () { return callHostRpc('surface.clearIsland', {}); },
    updateSidebarWidget: function (state) { return callHostRpc('surface.updateSidebarWidget', state || {}); },
    clearSidebarWidget: function () { return callHostRpc('surface.clearSidebarWidget', {}); },
    setKeepAlive: function (enabled, reason) {
      return callHostRpc('surface.setKeepAlive', { enabled: Boolean(enabled), reason: reason || 'audio' });
    },
    sendToChat: function (text, options) {
      return callHostRpc('host.sendToActiveChat', Object.assign({ text: String(text || '') }, options || {}));
    },
    saveMemory: function (text, options) {
      return callHostRpc('host.saveMemory', Object.assign({ text: String(text || '') }, options || {}));
    },
    onAction: function (listener) {
      if (typeof listener !== 'function') return function () {};
      _surfaceActionListeners.push(listener);
      return function () {
        var idx = _surfaceActionListeners.indexOf(listener);
        if (idx >= 0) _surfaceActionListeners.splice(idx, 1);
      };
    },
    onSurfaceChange: function (listener) {
      if (typeof listener !== 'function') return function () {};
      _surfaceChangeListeners.push(listener);
      return function () {
        var idx = _surfaceChangeListeners.indexOf(listener);
        if (idx >= 0) _surfaceChangeListeners.splice(idx, 1);
      };
    },
  };

  window.sparkBus = {
    call: function (method, params) {
      return callHostRpc(String(method || ''), params || {});
    },
    items: {
      list: function (params) { return callHostRpc('bus.items.list', params || {}); },
      read: function (params) { return callHostRpc('bus.items.read', params || {}); },
      get: function (params) { return callHostRpc('bus.items.get', params || {}); },
      create: function (params) { return callHostRpc('bus.items.create', params || {}); },
      update: function (params) { return callHostRpc('bus.items.update', params || {}); },
      comment: function (params) { return callHostRpc('bus.items.comment', params || {}); },
      close: function (params) { return callHostRpc('bus.items.close', params || {}); },
    },
    workspace: {
      read: function (params) { return callHostRpc('bus.workspace.read', params || {}); },
      active: function (params) { return callHostRpc('bus.workspace.active', params || {}); },
      list: function (params) { return callHostRpc('bus.workspace.list', params || {}); },
      subscribe: function (params) { return callHostRpc('bus.workspace.subscribe', params || {}); },
      unsubscribe: function () { return callHostRpc('bus.workspace.unsubscribe', {}); },
    },
    schedule: {
      register: function (params) { return callHostRpc('bus.schedule.register', params || {}); },
      list: function () { return callHostRpc('bus.schedule.list', {}); },
      pause: function (jobId) { return callHostRpc('bus.schedule.pause', { jobId: jobId }); },
      resume: function (jobId) { return callHostRpc('bus.schedule.resume', { jobId: jobId }); },
      cancel: function (jobIdOrOpts) {
        return callHostRpc('bus.schedule.cancel', typeof jobIdOrOpts === 'string' ? { jobId: jobIdOrOpts } : (jobIdOrOpts || {}));
      },
      trigger: function (jobId) { return callHostRpc('bus.schedule.trigger', { jobId: jobId }); },
    },
    onEvent: function (listener) {
      if (typeof listener !== 'function') return function () {};
      _busEventListeners.push(listener);
      return function () {
        var idx = _busEventListeners.indexOf(listener);
        if (idx >= 0) _busEventListeners.splice(idx, 1);
      };
    },
  };

  function icon(name, size) {
    var sz = Number(size) || 15;
    var body = ICONS[name] || ICONS.sparkles;
    return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.68" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
  }

  function emptyArt(kind) {
    return EMPTY_ARTS[kind] || EMPTY_ARTS.board;
  }

  function toast(message, tone, durationMs) {
    var stack = document.getElementById('flint-spark-toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'flint-spark-toast-stack';
      stack.className = 'sk-toast-stack';
      stack.setAttribute('role', 'status');
      stack.setAttribute('aria-live', 'polite');
      document.body.appendChild(stack);
    }
    var el = document.createElement('div');
    el.className = 'sk-toast';
    if (tone) el.setAttribute('data-tone', String(tone));
    el.textContent = String(message);
    stack.appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, Number(durationMs) || 2400);
  }

  window.sparkUI = {
    get surface() { return resolveSurface(); },
    icon: icon,
    icons: Object.keys(ICONS),
    emptyArt: emptyArt,
    toast: toast,
    getErrors: function () { return _errors.slice(); },
    clearErrors: function () { _errors.length = 0; },
  };
})();
