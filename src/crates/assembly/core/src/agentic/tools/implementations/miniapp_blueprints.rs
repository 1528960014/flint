//! Curated high-craft Spark visual archetype blueprints & DESIGN.md contracts.
//!
//! Combines structural archetypes inspired by tldraw/Apple Freeform, Allusion/Eagle,
//! Linear/Raycast, Vercel Geist, and Cosmos/Swiss Grid so any model starts from an
//! 85+ craft baseline instead of a generic admin-form layout.

pub(crate) struct BlueprintBundle {
    pub(crate) html: String,
    pub(crate) css: String,
    pub(crate) ui_js: String,
    pub(crate) design_contract: &'static str,
}

pub(crate) const SUPPORTED_TEMPLATES: &[&str] = &[
    "freeform-board",
    "studio-library",
    "linear-command",
    "vercel-geist",
    "editorial-gallery",
    // Legacy aliases preserved for full backward compatibility
    "tool",
    "workbench",
    "dashboard",
    "canvas",
    "ai-copilot",
];

const CONTRACT_FREEFORM: &str = "Archetype: Freeform Board (tldraw / Apple Freeform). Keep the stage clean (.sk-stage-clean), float one centered glass toolbar (.sk-island) with a single primary CTA, place card actions ABOVE or in .sk-hud-bar without covering content, and keep cards horizontal at integer pixel coordinates when idle so WebView2 text stays razor-sharp.";

const CONTRACT_STUDIO: &str = "Archetype: Studio Library (Allusion / Eagle / Finder). Use the 3-pane .sk-studio shell: slim translucent left navigation, uncluttered main grid/cards, and right-hand detail inspector. Move secondary settings into .sk-popover and keep thumbnails free of heavy black overlays.";

const CONTRACT_LINEAR: &str = "Archetype: Linear / Raycast Command Flow. Lead with a frameless .sk-command-bar search/action strip, keyboard-first navigation (↑/↓/Enter/Esc), 1px hairline dividers, at most one primary button, and zero card-inside-card nesting.";

const CONTRACT_GEIST: &str = "Archetype: Vercel Geist Precision Dashboard. Prioritize stark typographic hierarchy, tabular numerals (.sk-num), monochrome neutral surfaces with a single semantic accent, asymmetric emphasis instead of equal-sized stat boxes, and generous breathing room.";

const CONTRACT_EDITORIAL: &str = "Archetype: Editorial Gallery (Cosmos / Swiss Grid). Maximize whitespace, remove heavy box borders around visual items, preserve natural aspect ratios inside .sk-masonry, and tuck primary actions into a centered bottom .sk-floating-dock.";

const CONTRACT_CANVAS: &str = "Archetype: Interactive Canvas. Pair a crisp full-bleed stage with a minimal top HUD bar and keyboard/pointer controls; expose semantic state & actions via app.agent.expose().";

const HTML_FREEFORM: &str = r#"<!DOCTYPE html>
<html data-openbitfun-appearance-mode="dark">
<head><meta charset="utf-8"></head>
<body>
  <div id="app" class="sk-app ff-shell sk-stage-clean">
    <header class="sk-island ff-toolbar">
      <strong id="spark-title" class="ff-title">Spark Board</strong>
      <span id="item-count" class="sk-badge sk-num">0</span>
      <span class="sk-island-sep"></span>
      <button id="btn-add" class="sk-btn sk-btn-primary sk-btn-sm" type="button">Add Card</button>
      <button id="btn-tidy" class="sk-btn sk-btn-ghost sk-btn-sm sk-full-only" type="button">Tidy Up</button>
      <div class="sk-popover-anchor sk-full-only">
        <button id="btn-settings" class="sk-btn sk-btn-ghost sk-btn-icon sk-btn-sm" type="button" aria-label="Settings">⋯</button>
        <div id="settings-popover" class="sk-popover" hidden>
          <div class="sk-section-title">Board Options</div>
          <button id="btn-clear" class="sk-btn sk-btn-danger sk-btn-sm" type="button">Clear Board</button>
        </div>
      </div>
    </header>
    <main id="board-viewport" class="ff-viewport">
      <div id="board-world" class="ff-world"></div>
      <div id="empty-state" class="ff-empty">
        <div id="empty-art"></div>
        <p id="spark-subtitle" class="sk-secondary">Drop or add items to arrange freely on the canvas.</p>
      </div>
    </main>
    <div class="sk-island ff-zoom sk-full-only">
      <button id="btn-zoom-out" class="sk-btn sk-btn-ghost sk-btn-icon sk-btn-sm" type="button">−</button>
      <button id="btn-zoom-reset" class="sk-btn sk-btn-ghost sk-btn-sm sk-num" type="button">100%</button>
      <button id="btn-zoom-in" class="sk-btn sk-btn-ghost sk-btn-icon sk-btn-sm" type="button">+</button>
    </div>
  </div>
</body>
</html>"#;

const CSS_FREEFORM: &str = r#"html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; }
.ff-shell { position: relative; padding: 0; width: 100vw; height: 100vh; overflow: hidden; }
.ff-toolbar { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); z-index: 40; }
.ff-title { font-size: 13px; font-weight: 680; padding: 0 6px; white-space: nowrap; }
.ff-viewport { position: relative; width: 100%; height: 100%; overflow: hidden; cursor: grab; }
.ff-viewport.is-panning { cursor: grabbing; }
.ff-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.ff-card { position: absolute; width: 320px; padding: 12px; border-radius: 13px; background: var(--spark-surface-elevated); border: 1px solid var(--spark-hairline); box-shadow: var(--spark-shadow-elevated); cursor: grab; }
.ff-card:active { cursor: grabbing; }
.ff-empty { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; pointer-events: none; text-align: center; padding: 24px; }
.ff-zoom { position: fixed; right: 18px; bottom: 18px; z-index: 40; }
html[data-spark-surface="inline"] .ff-shell { height: 380px; }
"#;

const JS_FREEFORM: &str = r#"const STORAGE_KEY = 'spark_freeform_v1';
const state = { items: [], cam: { x: 0, y: 0, scale: 1 } };
const viewport = document.getElementById('board-viewport');
const world = document.getElementById('board-world');
const emptyState = document.getElementById('empty-state');
const emptyArt = document.getElementById('empty-art');
const countBadge = document.getElementById('item-count');
const zoomReset = document.getElementById('btn-zoom-reset');
const popover = document.getElementById('settings-popover');

if (emptyArt && window.sparkUI?.emptyArt) emptyArt.innerHTML = window.sparkUI.emptyArt('board');

function applyCamera() {
  const rx = Math.round(state.cam.x);
  const ry = Math.round(state.cam.y);
  const isOne = Math.abs(state.cam.scale - 1) < 0.002;
  world.style.transform = isOne ? `translate(${rx}px, ${ry}px)` : `translate(${rx}px, ${ry}px) scale(${state.cam.scale})`;
  if (zoomReset) zoomReset.textContent = `${Math.round(state.cam.scale * 100)}%`;
}

function render() {
  if (countBadge) countBadge.textContent = String(state.items.length);
  if (emptyState) emptyState.hidden = state.items.length > 0;
  world.innerHTML = '';
  for (const item of state.items) {
    const card = document.createElement('article');
    card.className = 'ff-card';
    card.dataset.id = item.id;
    card.style.transform = `translate(${Math.round(item.x)}px, ${Math.round(item.y)}px)`;
    card.innerHTML = `<div class="sk-row-between"><strong>${item.title}</strong><span class="sk-muted sk-num">#${item.index}</span></div><p class="sk-subtitle">${item.body}</p>`;
    world.appendChild(card);
  }
}

async function save() {
  try { await window.app?.storage?.set?.(STORAGE_KEY, { items: state.items }); } catch (_e) {}
}

function addCard(title = 'New Note', body = 'Drag me anywhere on the board.') {
  const n = state.items.length + 1;
  const item = { id: `c-${Date.now().toString(36)}-${n}`, index: n, title, body, x: 80 + ((n - 1) % 3) * 350, y: 96 + Math.floor((n - 1) / 3) * 160 };
  state.items.push(item);
  render();
  void save();
  return item;
}

function tidyUp() {
  state.items.forEach((it, idx) => {
    it.x = 72 + (idx % 3) * 348;
    it.y = 92 + Math.floor(idx / 3) * 168;
  });
  state.cam = { x: 0, y: 0, scale: 1 };
  applyCamera();
  render();
  void save();
}

let drag = null;
viewport?.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button, input, textarea')) return;
  const card = e.target.closest('.ff-card');
  if (card) {
    const item = state.items.find((i) => i.id === card.dataset.id);
    if (!item) return;
    drag = { mode: 'card', item, el: card, sx: e.clientX, sy: e.clientY, ox: item.x, oy: item.y };
  } else {
    drag = { mode: 'pan', sx: e.clientX, sy: e.clientY, ox: state.cam.x, oy: state.cam.y };
    viewport.classList.add('is-panning');
  }
});
window.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.sx;
  const dy = e.clientY - drag.sy;
  if (drag.mode === 'pan') {
    state.cam.x = drag.ox + dx;
    state.cam.y = drag.oy + dy;
    applyCamera();
  } else if (drag.mode === 'card') {
    drag.item.x = Math.round(drag.ox + dx / state.cam.scale);
    drag.item.y = Math.round(drag.oy + dy / state.cam.scale);
    drag.el.style.transform = `translate(${drag.item.x}px, ${drag.item.y}px)`;
  }
});
window.addEventListener('pointerup', () => {
  if (!drag) return;
  const wasCard = drag.mode === 'card';
  drag = null;
  viewport?.classList.remove('is-panning');
  if (wasCard) void save();
});

document.getElementById('btn-add')?.addEventListener('click', () => addCard());
document.getElementById('btn-tidy')?.addEventListener('click', tidyUp);
document.getElementById('btn-zoom-in')?.addEventListener('click', () => { state.cam.scale = Math.min(2, state.cam.scale * 1.15); applyCamera(); });
document.getElementById('btn-zoom-out')?.addEventListener('click', () => { state.cam.scale = Math.max(0.4, state.cam.scale * 0.85); applyCamera(); });
zoomReset?.addEventListener('click', () => { state.cam.scale = 1; applyCamera(); });
document.getElementById('btn-settings')?.addEventListener('click', () => { if (popover) popover.hidden = !popover.hidden; });
document.getElementById('btn-clear')?.addEventListener('click', () => { state.items = []; render(); void save(); if (popover) popover.hidden = true; });

async function boot() {
  try {
    const saved = await window.app?.storage?.get?.(STORAGE_KEY);
    if (saved && Array.isArray(saved.items)) state.items = saved.items;
  } catch (_e) {}
  applyCamera();
  render();
  window.app?.agent?.expose?.({
    observe: () => ({ count: state.items.length, camera: { ...state.cam }, surface: window.sparkUI?.surface || 'tab' }),
    actions: ['add-card', 'tidy-up', 'clear'],
    act: (action) => {
      if (action?.type === 'add-card') return addCard(action.title, action.body);
      if (action?.type === 'tidy-up') { tidyUp(); return { ok: true }; }
      if (action?.type === 'clear') { state.items = []; render(); void save(); return { ok: true }; }
      throw new Error('Unsupported action');
    },
  });
}
void boot();
"#;

const HTML_STUDIO_LIBRARY: &str = r#"<!DOCTYPE html>
<html data-openbitfun-appearance-mode="dark">
<head><meta charset="utf-8"></head>
<body>
  <div id="app" class="sk-studio">
    <aside class="sk-studio-sidebar">
      <div class="sk-row-between" style="padding:2px 6px;">
        <strong id="spark-title" style="font-size:14px;">Spark Library</strong>
        <button id="btn-new" class="sk-btn sk-btn-primary sk-btn-sm" type="button">New</button>
      </div>
      <div class="sk-col" style="gap:3px;">
        <div class="sk-section-title" style="padding:4px 8px;">Views</div>
        <button class="sk-nav-item is-active" data-filter="all" type="button"><span>All Items</span><span class="sk-muted sk-num" id="count-all">0</span></button>
        <button class="sk-nav-item" data-filter="pinned" type="button"><span>Pinned</span><span class="sk-muted sk-num" id="count-pinned">0</span></button>
      </div>
    </aside>
    <main class="sk-studio-main">
      <header class="sk-row-between" style="padding:10px 16px;border-bottom:1px solid var(--spark-hairline);background:var(--spark-surface);">
        <input id="search-input" class="sk-input" style="max-width:300px;height:30px;" placeholder="Search library..." />
        <span id="spark-subtitle" class="sk-muted sk-full-only" style="font-size:12px;">Three-pane asset studio</span>
      </header>
      <section id="item-grid" class="sk-grid sk-grid-auto" style="padding:16px;"></section>
    </main>
    <aside id="inspector" class="sk-studio-inspector">
      <div class="sk-section-title">Inspector</div>
      <div id="inspector-body" class="sk-muted" style="font-size:12.5px;">Select an item to inspect details and actions.</div>
    </aside>
  </div>
</body>
</html>"#;

const HTML_LINEAR_COMMAND: &str = r#"<!DOCTYPE html>
<html data-openbitfun-appearance-mode="dark">
<head><meta charset="utf-8"></head>
<body>
  <main id="app" class="sk-app sk-stage-clean">
    <div class="sk-container sk-container-sm">
      <header class="sk-row-between">
        <div>
          <h1 id="spark-title" class="sk-title">Spark Command</h1>
          <p id="spark-subtitle" class="sk-subtitle sk-full-only">Keyboard-first minimal desktop utility</p>
        </div>
        <button id="btn-primary" class="sk-btn sk-btn-primary sk-btn-sm" type="button">Add</button>
      </header>
      <div class="sk-command-bar">
        <span id="cmd-icon" class="sk-muted"></span>
        <input id="main-input" class="sk-command-input" placeholder="Type a command or search... (/)" />
        <kbd class="sk-kbd sk-full-only">Enter</kbd>
      </div>
      <section id="output-panel" class="sk-list"></section>
    </div>
  </main>
</body>
</html>"#;

const HTML_VERCEL_GEIST: &str = r#"<!DOCTYPE html>
<html data-openbitfun-appearance-mode="dark">
<head><meta charset="utf-8"></head>
<body>
  <main id="app" class="sk-app">
    <div class="sk-container">
      <header class="sk-header" style="padding-bottom:12px;border-bottom:1px solid var(--spark-hairline);">
        <div>
          <h1 id="spark-title" class="sk-title">Spark Metrics</h1>
          <p id="spark-subtitle" class="sk-subtitle sk-full-only">High-precision tabular overview</p>
        </div>
        <div class="sk-tabs" role="tablist">
          <button class="sk-tab" role="tab" aria-selected="true" data-tab="overview" type="button">Overview</button>
          <button class="sk-tab" role="tab" aria-selected="false" data-tab="details" type="button">Details</button>
        </div>
      </header>
      <section class="sk-grid" style="grid-template-columns:1.5fr 1fr 1fr;">
        <div class="sk-kpi"><span class="sk-kpi-label">Primary Signal</span><span class="sk-kpi-value sk-num" id="kpi-a">0</span><span class="sk-kpi-delta">Live tabular value</span></div>
        <div class="sk-kpi"><span class="sk-kpi-label">Secondary</span><span class="sk-kpi-value sk-num" id="kpi-b">0%</span></div>
        <div class="sk-kpi"><span class="sk-kpi-label">Status</span><span class="sk-kpi-value sk-num" id="kpi-c">OK</span></div>
      </section>
      <section class="sk-card" id="dashboard-body">
        <div class="sk-empty">Replace with charts, filters, or high-density tables.</div>
      </section>
    </div>
  </main>
</body>
</html>"#;

const HTML_EDITORIAL_GALLERY: &str = r#"<!DOCTYPE html>
<html data-openbitfun-appearance-mode="dark">
<head><meta charset="utf-8"></head>
<body>
  <main id="app" class="sk-app" style="padding-bottom:84px;">
    <div class="sk-container sk-container-lg">
      <header class="sk-row-between" style="padding-bottom:14px;border-bottom:1px solid var(--spark-hairline);">
        <div class="sk-row" style="gap:10px;align-items:baseline;">
          <h1 id="spark-title" class="sk-title">Spark Gallery</h1>
          <span id="spark-subtitle" class="sk-muted sk-full-only" style="font-size:12px;">Minimal editorial masonry</span>
        </div>
        <input id="search-input" class="sk-input" style="max-width:220px;height:30px;border-radius:999px;" placeholder="Filter..." />
      </header>
      <section id="gallery-wall" class="sk-masonry"></section>
    </div>
    <div class="sk-floating-dock">
      <button id="btn-primary" class="sk-btn sk-btn-primary sk-btn-sm" style="border-radius:999px;" type="button">Add Item</button>
      <button id="btn-reset" class="sk-hud-btn" type="button">Reset</button>
    </div>
  </main>
</body>
</html>"#;

const HTML_CANVAS: &str = r#"<!DOCTYPE html>
<html data-openbitfun-appearance-mode="dark">
<head><meta charset="utf-8"></head>
<body>
  <main id="app" class="sk-app sk-stage-clean">
    <div class="sk-container">
      <header class="sk-header">
        <div class="sk-row">
          <h1 id="spark-title" class="sk-title">Spark Canvas</h1>
          <span id="status-badge" class="sk-badge sk-badge-accent sk-num">Ready</span>
        </div>
        <div class="sk-row">
          <button id="btn-toggle" class="sk-btn sk-btn-primary sk-btn-sm" type="button">Start</button>
          <button id="btn-reset" class="sk-btn sk-btn-ghost sk-btn-sm" type="button">Reset</button>
        </div>
      </header>
      <section class="sk-card" style="padding:12px;">
        <canvas id="stage" width="640" height="380" style="width:100%;height:auto;display:block;border-radius:var(--spark-radius);background:var(--spark-surface-subtle);"></canvas>
      </section>
    </div>
  </main>
</body>
</html>"#;

const HTML_AI_COPILOT: &str = r#"<!DOCTYPE html>
<html data-openbitfun-appearance-mode="dark">
<head><meta charset="utf-8"></head>
<body>
  <main id="app" class="sk-app">
    <div class="sk-container">
      <header class="sk-header">
        <div>
          <h1 id="spark-title" class="sk-title">AI Spark Studio</h1>
          <p id="spark-subtitle" class="sk-subtitle sk-full-only">Interactive workspace paired with Flint AI</p>
        </div>
        <button id="btn-ask-ai" class="sk-btn sk-btn-primary sk-btn-sm" type="button">Ask AI</button>
      </header>
      <section id="workspace-card" class="sk-card sk-col">
        <div class="sk-empty">Use the prompt action or chat bubble to generate and refine live content.</div>
      </section>
    </div>
  </main>
</body>
</html>"#;

const CSS_DEFAULT: &str = r#"/* Built on Flint Spark UI Kit v2 (--spark-* tokens, .sk-* primitives, .sk-island, .sk-hud-bar, .sk-popover). */
/* Never hardcode hex container/text colors so light & dark host themes adapt seamlessly. */
"#;

const JS_GENERIC: &str = r#"// ESM module — Flint injects `window.app` and `window.sparkUI` (icon/emptyArt/toast/surface).
const STORAGE_KEY = 'spark_state_v1';
const state = { query: '', items: [] };

const input = document.getElementById('main-input') || document.getElementById('search-input');
const cmdIcon = document.getElementById('cmd-icon');
if (cmdIcon && window.sparkUI?.icon) cmdIcon.innerHTML = window.sparkUI.icon('search', 15);

function render() {
  if (input && input.value !== state.query) input.value = state.query;
}

async function save() {
  try { await window.app?.storage?.set?.(STORAGE_KEY, state); } catch (_e) {}
}

function setQuery(q) {
  state.query = String(q ?? '').slice(0, 512);
  render();
  void save();
  return { query: state.query };
}

input?.addEventListener('input', () => setQuery(input.value));
document.getElementById('btn-primary')?.addEventListener('click', () => {
  window.sparkUI?.toast?.('Ready', 'success');
});
document.getElementById('btn-reset')?.addEventListener('click', () => setQuery(''));

async function boot() {
  try {
    const saved = await window.app?.storage?.get?.(STORAGE_KEY);
    if (saved && typeof saved.query === 'string') state.query = saved.query;
  } catch (_e) {}
  render();
  window.app?.agent?.expose?.({
    observe: () => ({ query: state.query, count: state.items.length, surface: window.sparkUI?.surface || 'tab' }),
    actions: ['set-query', 'reset'],
    act: (action) => {
      if (action?.type === 'set-query') return setQuery(action.query);
      if (action?.type === 'reset') return setQuery('');
      throw new Error('Unsupported action');
    },
  });
}
void boot();
"#;

const JS_CANVAS: &str = r#"// ESM module — Interactive Canvas Spark blueprint with state + Agent bridge.
const state = { running: false, score: 0 };
const canvas = document.getElementById('stage');
const ctx = canvas?.getContext('2d');
const badge = document.getElementById('status-badge');
const btnToggle = document.getElementById('btn-toggle');
const btnReset = document.getElementById('btn-reset');

function draw() {
  if (!ctx || !canvas) return;
  const styles = getComputedStyle(document.documentElement);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = styles.getPropertyValue('--spark-text-muted').trim() || '#858585';
  ctx.font = '14px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(state.running ? `Running · Score ${state.score}` : 'Canvas ready — implement draw loop', canvas.width / 2, canvas.height / 2);
}

function setRunning(running) {
  state.running = Boolean(running);
  if (btnToggle) btnToggle.textContent = state.running ? 'Pause' : 'Start';
  if (badge) badge.textContent = state.running ? 'Running' : 'Paused';
  draw();
  return { ...state };
}

function reset() {
  state.score = 0;
  return setRunning(false);
}

btnToggle?.addEventListener('click', () => setRunning(!state.running));
btnReset?.addEventListener('click', () => reset());
draw();

window.app?.agent?.expose?.({
  observe: () => ({ ...state }),
  actions: ['start', 'pause', 'reset'],
  act: (action) => {
    if (action?.type === 'start') return setRunning(true);
    if (action?.type === 'pause') return setRunning(false);
    if (action?.type === 'reset') return reset();
    throw new Error('Unsupported action');
  },
});
"#;

pub(crate) fn build_blueprint(template: &str, name: &str, description: &str) -> BlueprintBundle {
    let (raw_html, css, ui_js, contract) = match template {
        "freeform-board" => (HTML_FREEFORM, CSS_FREEFORM, JS_FREEFORM, CONTRACT_FREEFORM),
        "studio-library" | "workbench" => (HTML_STUDIO_LIBRARY, CSS_DEFAULT, JS_GENERIC, CONTRACT_STUDIO),
        "vercel-geist" | "dashboard" => (HTML_VERCEL_GEIST, CSS_DEFAULT, JS_GENERIC, CONTRACT_GEIST),
        "editorial-gallery" => (HTML_EDITORIAL_GALLERY, CSS_DEFAULT, JS_GENERIC, CONTRACT_EDITORIAL),
        "canvas" => (HTML_CANVAS, CSS_DEFAULT, JS_CANVAS, CONTRACT_CANVAS),
        "ai-copilot" => (HTML_AI_COPILOT, CSS_DEFAULT, JS_GENERIC, CONTRACT_LINEAR),
        _ => (HTML_LINEAR_COMMAND, CSS_DEFAULT, JS_GENERIC, CONTRACT_LINEAR),
    };

    let mut html = raw_html
        .replace("Spark Board", name)
        .replace("Spark Library", name)
        .replace("Spark Command", name)
        .replace("Spark Metrics", name)
        .replace("Spark Gallery", name)
        .replace("Spark Canvas", name)
        .replace("AI Spark Studio", name);

    if !description.trim().is_empty() {
        for placeholder in [
            "Drop or add items to arrange freely on the canvas.",
            "Three-pane asset studio",
            "Keyboard-first minimal desktop utility",
            "High-precision tabular overview",
            "Minimal editorial masonry",
            "Interactive workspace paired with Flint AI",
        ] {
            html = html.replace(placeholder, description.trim());
        }
    }

    BlueprintBundle {
        html,
        css: css.to_string(),
        ui_js: ui_js.to_string(),
        design_contract: contract,
    }
}
