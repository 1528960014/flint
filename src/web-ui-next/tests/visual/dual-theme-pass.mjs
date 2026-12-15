import console from 'node:console';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../../', import.meta.url));
const out = path.join(root, 'docs/polish/dual-theme-pass');

function installDualThemeMock(theme) {
  const isLight = theme === 'flint-paper';
  globalThis.__OPENBITFUN_BOOTSTRAP_APPEARANCE_ID__ = theme;
  globalThis.__OPENBITFUN_BOOTSTRAP_APPEARANCE__ = { id: theme, isLight, nativeSidebarMaterial: false };
  const ws = { id: 'ws-demo', name: 'flint-desktop', rootPath: '/repo/flint', workspaceKind: 'project' };
  const assistantWs = { id: 'ws-assistant', name: '演示助理', rootPath: '/repo/assistant', workspaceKind: 'assistant', assistantId: 'asst-1' };
  const chat1 = { sessionId: 'sess-demo', workspaceId: ws.id, workspacePath: ws.rootPath, title: '双主题精修与代码检视', turnCount: 2, pinned: true };
  const chat2 = { sessionId: 'sess-second', workspaceId: ws.id, workspacePath: ws.rootPath, title: 'Super-Agent 编排方案', turnCount: 1 };
  const now = new Date();
  const trend = Array.from({ length: 42 }, (_, idx) => {
    const d = new Date(now.getTime() - (41 - idx) * 86400000);
    const iso = d.toISOString().slice(0, 10);
    const totalTokens = ((idx * 137 + 41) % 9) * 18500;
    return { date: iso, totalTokens, mainTokens: Math.round(totalTokens * 0.72), requests: Math.max(1, idx % 6) };
  });
  const hours = Array.from({ length: 24 }, (_, h) => (h >= 9 && h <= 23 ? Math.round(24000 + Math.sin(h / 3) * 18000 + (h % 5) * 9000) : 2400));
  const listen = () => () => {};
  Object.defineProperty(globalThis, '__FLINT_DESKTOP_HOST__', {
    value: {
      host: 'electron', protocolVersion: 1, platform: 'win32', log: { warn() {} },
      window: { label: 'main', supportsNativeControls: true, listOpenWindows: async () => [], onFocusChanged: listen, onResized: listen },
      transport: {
        listen, emit: async () => {}, emitTo: async () => {},
        async invoke(command, args) {
          switch (command) {
            case 'daemon_ping': return { pong: true };
            case 'get_main_window_state': return { isFocused: true, isMaximized: false, isFullscreen: false };
            case 'get_all_config': return { app: { appearance: { skin_id: theme, mode: isLight ? 'light' : 'dark' } } };
            case 'get_configs': {
              const paths = args?.request?.paths ?? [];
              return Object.fromEntries(paths.map(p => [p, null]));
            }
            case 'i18n_get_current_language': return 'zh-CN';
            case 'flint_agy_auth_status': return { status: 'authenticated', accounts: [{ email: 'demo@flint.local' }] };
            case 'initialize_workspace_startup_state':
              return { openedWorkspaces: [ws], activeWorkspaceId: ws.id, assistantWorkspaces: [assistantWs] };
            case 'get_assistant_workspaces': return [assistantWs];
            case 'get_recent_workspaces': return [ws];
            case 'flint_kernel_list_presets':
              return [{ id: 'standard', name: '标准' }, { id: 'code', name: '代码' }, { id: 'research', name: '研究' }];
            case 'get_ai_model_catalog':
              return { version: 1, default_models: { primary: 'claude-4-sonnet' }, models: [{ id: 'claude-4-sonnet', name: 'Claude 4 Sonnet', provider: 'anthropic', enabled: true, contextWindow: 200000 }] };
            case 'get_model_configs':
              return [{ id: 'claude-4-sonnet', name: 'Claude 4 Sonnet', modelName: 'claude-sonnet-4', provider: 'anthropic', enabled: true, supportsReasoning: true, contextWindow: 200000, efforts: [{ value: 'medium', label: '标准' }, { value: 'high', label: '深度' }] }];
            case 'flint_turn_queue_list': case 'flint_bg_job_list': return [];
            case 'list_sessions': return [chat1, chat2];
            case 'list_persisted_sessions_page': return { sessions: [chat1, chat2], hasMore: false };
            case 'get_token_usage_statistics':
              return {
                totalTokens: 1482600, mainTokens: 1094200, totalCachedTokens: 612400, totalInputTokens: 980000,
                totalRequests: 142, totalSessions: 18, granularity: 'day', trend, hourOfDay: hours,
                byAssistant: [{ id: 'asst-1', name: '演示助理', tokens: 1024000, workspaceId: assistantWs.id, engine: 'standard' }, { id: 'chief', name: 'Chief', tokens: 458600, engine: 'kernel' }],
                byChannel: [{ id: 'anthropic', name: 'Anthropic', protocol: 'messages', tokens: 962000 }, { id: 'openai', name: 'OpenAI', protocol: 'responses', tokens: 520600 }],
                byAssistantChannel: [{ assistantId: 'asst-1', channelId: 'anthropic', tokens: 780000 }, { assistantId: 'asst-1', channelId: 'openai', tokens: 244000 }, { assistantId: 'chief', channelId: 'openai', tokens: 276600 }],
              };
            case 'flint_super_agent_overview':
              return {
                chiefConfig: { displayName: 'Chief 编排中枢', engine: 'Kernel', modelId: 'claude-4-sonnet', proactiveEnabled: true, maxConcurrentWriteWorkers: 2 },
                profiles: [
                  { assistantId: 'asst-1', displayName: '演示助理', status: 'idle', specialties: ['前端视觉', 'Rust', '测试'], totalCompleted: 28, totalFailed: 1, totalRejected: 0, engine: 'standard' },
                  { assistantId: 'asst-2', displayName: '架构审校员', status: 'busy', specialties: ['契约审查', '性能'], totalCompleted: 14, totalFailed: 0, totalRejected: 0, engine: 'verify' },
                ],
                missions: [
                  { missionId: 'm-1', title: '双主题壳层视觉打磨', leadAssistantId: 'asst-1', status: 'running', kind: 'squad', dependsOnMissionIds: [], updatedAt: Date.now() },
                  { missionId: 'm-2', title: 'Playwright 对比度实机核验', leadAssistantId: 'asst-2', status: 'planned', kind: 'solo', dependsOnMissionIds: ['m-1'], updatedAt: Date.now() - 1000 },
                ],
                workers: [{ workerId: 'w-1', missionId: 'm-1', status: 'running' }],
                workflowDrafts: [], delegations: [], approvals: [], alerts: [],
              };
            case 'get_turn_checkpoints': return { checkpoints: [] };
            case 'restore_session_view':
              return {
                session: chat1,
                turns: [{
                  turnId: 'turn-1',
                  userMessage: { content: '请检查浅色 Arc 嵌入式主画布与深色 Cursor 极细分隔的层级表现，并给出关键样式片段。' },
                  modelRounds: [{
                    id: 'round-1',
                    items: [
                      { id: 'think-1', type: 'thinking', content: '对比两套主题的视觉标尺：浅色使用 8px chrome 留边与 12px 圆角画布，深色保持 2px 紧致间隙与 0.5px@2dppx hairline 边界，确保正文对比度均高于 4.5:1。' },
                      { id: 'text-1', type: 'text', content: '已完成双主题框架变量与高频场景精修，核心主画布样式如下：\n\n```css\n.flint-workbench-frame {\n  border-radius: var(--flint-frame-radius);\n  border: var(--flint-hairline) solid var(--flint-frame-border);\n  box-shadow: var(--flint-frame-shadow);\n}\n```\n\n你可以点击 [tailwind.css](src/tokens/tailwind.css) 在右侧只读槽位检视完整变量定义。' },
                    ],
                  }],
                }],
              };
            case 'list_directory':
            case 'get_file_tree':
            case 'workspace_list_directory':
              return [
                { name: 'src', path: '/repo/flint/src', isDirectory: true },
                { name: 'package.json', path: '/repo/flint/package.json', isDirectory: false },
                { name: 'README.md', path: '/repo/flint/README.md', isDirectory: false },
              ];
            case 'read_file_content':
              return '/* flint-workbench-frame */\n:root { --flint-hairline: 1px; }\n';
            default:
              return {};
          }
        },
      },
    },
  });
}

function measurePageContrast() {
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const fill = c => { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); };
  const lum = () => Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3), (n, i) => {
    const v = n / 255;
    return [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  }).reduce((a, b) => a + b, 0);
  const compositeBg = el => {
    const chain = [];
    for (let n = el; n; n = n.parentElement) chain.unshift(n);
    ctx.clearRect(0, 0, 1, 1);
    fill(getComputedStyle(document.documentElement).backgroundColor || '#ffffff');
    for (const node of chain) fill(getComputedStyle(node).backgroundColor);
    return lum();
  };
  const contrast = (fgColor, el) => {
    const bg = compositeBg(el);
    fill(fgColor);
    const fg = lum();
    return Number(((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05)).toFixed(2));
  };
  const sample = (selector, pseudo = null) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const ink = el.querySelector('[data-slot="button-label"]') ?? el;
    return contrast(getComputedStyle(ink, pseudo).color, ink);
  };
  const focusColor = getComputedStyle(document.documentElement).getPropertyValue('--flint-focus').trim();
  const canvasEl = document.querySelector('[data-slot="workbench-frame"]') ?? document.body;
  const sidebarEl = document.querySelector('#flint-sidebar') ?? document.body;
  return {
    skin: document.documentElement.getAttribute('data-flint-skin'),
    scheme: document.documentElement.getAttribute('data-color-scheme'),
    frameGap: getComputedStyle(document.documentElement).getPropertyValue('--flint-frame-gap').trim(),
    frameRadius: getComputedStyle(document.documentElement).getPropertyValue('--flint-frame-radius').trim(),
    hairline: getComputedStyle(document.documentElement).getPropertyValue('--flint-hairline').trim(),
    text: {
      heading: sample('h1'),
      muted: sample('.text-text-muted'),
      sidebarPrimaryBtn: sample('#flint-sidebar [data-variant="primary"]'),
      activeNav: sample('[data-scene-nav][aria-current="page"]'),
      topbarKbd: sample('header kbd'),
      replyBody: sample('[data-reply-body] p'),
      userBubble: sample('[data-slot="chat-user-bubble"]'),
      composerPlaceholder: sample('[aria-label="消息草稿"]', '::placeholder'),
      dialogDescription: sample('[data-slot="dialog-description"]'),
    },
    nontext: {
      focusOnCanvas: contrast(focusColor, canvasEl),
      focusOnSidebar: contrast(focusColor, sidebarEl),
    },
  };
}

async function runTheme(browser, origin, theme) {
  const isLight = theme === 'flint-paper';
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2,
    locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
    colorScheme: isLight ? 'light' : 'dark', reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await ctx.routeWebSocket('**/*', () => {});
  await ctx.addInitScript(installDualThemeMock, theme);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));

  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-scene="home"] .home-footer').waitFor({ state: 'visible' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(out, `${theme}-home.png`) });
  const homeContrast = await page.evaluate(measurePageContrast);

  await page.getByRole('button', { name: '双主题精修与代码检视', exact: true }).click();
  await page.locator('[data-thinking-row] button').waitFor({ state: 'visible' });
  await page.locator('[data-thinking-row] button').click();
  await page.locator('[data-thinking-row] button[aria-expanded="true"]').waitFor({ state: 'visible' });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(out, `${theme}-chat.png`) });
  const chatContrast = await page.evaluate(measurePageContrast);

  await page.locator('[data-scene-nav="super-agent"]').click();
  await page.locator('[data-scene="super-agent"]').waitFor({ state: 'visible' });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(out, `${theme}-super-agent.png`) });

  await page.locator('[data-scene-nav="editor"]').click();
  await page.locator('[data-scene="editor"]').waitFor({ state: 'visible' });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(out, `${theme}-editor.png`) });

  await page.getByRole('button', { name: '打开设置' }).click();
  await page.locator('[data-skin-id="flint-paper"]').waitFor({ state: 'visible' });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(out, `${theme}-settings.png`) });
  const settingsContrast = await page.evaluate(measurePageContrast);

  await ctx.close();
  return {
    theme,
    errors,
    tokens: { frameGap: homeContrast.frameGap, frameRadius: homeContrast.frameRadius, hairline: homeContrast.hairline, scheme: homeContrast.scheme },
    text: { ...homeContrast.text, ...Object.fromEntries(Object.entries(chatContrast.text).filter(([, v]) => v != null)), dialogDescription: settingsContrast.text.dialogDescription },
    nontext: homeContrast.nontext,
  };
}

await mkdir(out, { recursive: true });
const temp = await mkdtemp(path.join(tmpdir(), 'flint-dual-theme-'));
let server, http, browser;
try {
  server = await createServer({
    root, configFile: false, envDir: false, cacheDir: path.join(temp, 'vite'), clearScreen: false,
    plugins: [react(), tailwind()], resolve: { alias: { '@': path.join(root, 'src') }, dedupe: ['react', 'react-dom'] },
    optimizeDeps: { entries: ['index.html'] },
    server: { host: '127.0.0.1', middlewareMode: true, open: false, hmr: false, ws: false, watch: null,
      fs: { allow: [root, path.resolve(root, '../../node_modules'), path.join(temp, 'vite')] } },
  });
  http = httpServer(server.middlewares);
  await new Promise((res, rej) => http.once('error', rej).listen(0, '127.0.0.1', res));
  const origin = 'http://127.0.0.1:' + http.address().port;
  browser = await chromium.launch({ headless: true });
  const results = [];
  for (const theme of ['flint-paper', 'flint-obsidian']) {
    results.push(await runTheme(browser, origin, theme));
  }
  const failures = [];
  for (const r of results) {
    if (r.errors.length) failures.push(`${r.theme}: page errors: ${r.errors.join('; ')}`);
    for (const [k, v] of Object.entries(r.text)) {
      if (v != null && v < 4.5) failures.push(`${r.theme} text.${k} = ${v} < 4.5`);
    }
    for (const [k, v] of Object.entries(r.nontext)) {
      if (v != null && v < 3.0) failures.push(`${r.theme} nontext.${k} = ${v} < 3.0`);
    }
  }
  const report = { generatedAt: new Date().toISOString(), status: failures.length ? 'FAIL' : 'PASS', failures, results };
  await writeFile(path.join(out, 'contrast-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  if (failures.length) process.exitCode = 1;
} finally {
  await browser?.close();
  if (http?.listening) await new Promise(res => http.close(res));
  await server?.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
}
