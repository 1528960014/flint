import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import '@openbitfun/ui/styles.css';
import './app/styles/index.scss';
import { Icon } from '@openbitfun/ui';
import { I18nProvider } from './infrastructure/i18n/providers/I18nProvider';
import { i18nService } from './infrastructure/i18n/core/I18nService';
import { useI18n } from './infrastructure/i18n';
import { OpenBitFunDesignSystemProvider } from './infrastructure/design-system';
import { appearanceService } from './infrastructure/appearance';
import { ModelSelector, type ExternalModelSelection } from './flow_chat/components/ModelSelector';
import { ReasoningIntensityControl } from './flow_chat/components/ReasoningIntensityControl';
import type { ReasoningPresetDescriptor } from './infrastructure/config/types';
import { HostPendingQueuePanel } from './flow_chat/components/HostPendingQueuePanel';
import { HostDialogQueue, type QueueSnapshot } from '../../shared/dialog-queue/HostDialogQueue';
import { AgentControlToolCard } from './flow_chat/tool-cards/AgentControlToolCard';
import { TaskToolDisplay } from './flow_chat/tool-cards/TaskToolDisplay';
import { AgentWaitToolCard } from './flow_chat/tool-cards/AgentWaitToolCard';
import { BuiltinToolCard } from './flow_chat/tool-cards/BuiltinToolCard';
import { OpenBitFunControlToolCard } from './flow_chat/tool-cards/OpenBitFunControlToolCard';
import { getToolItemCardConfig } from './flow_chat/tool-cards/toolCardMetadata';
import { DEFAULT_SIDEBAR_PINS } from './app/navigation/sidebarPreferences';
import { sidebarRegistry } from './app/navigation/sidebarContributions';
import ItemsPanel from './app/scenes/session/items/ItemsPanel';
import { useOrchestrationStore } from './core/orchestration/useOrchestrationStore';
import type { FlintItem } from './core/orchestration/types';
import type { FlowToolItem, QueuedMessage } from './flow_chat/types/flow-chat';
import type { AIModelCatalog } from './infrastructure/api/service-api/AIApi';
import interactiveCapabilities from './app/global-search/generated/interactive-capabilities.json';
import { LOCAL_SURFACE_ID, activateSurface } from './infrastructure/peer-device/deviceSurface';

// Ensure local surface is active (local desktop mode)
activateSurface(LOCAL_SURFACE_ID);

const QA_PAGE_STYLE: React.CSSProperties = {
  minHeight: '100vh',
  background: 'var(--openbitfun-bg-canvas, #121316)',
  color: 'var(--openbitfun-text-primary, #f3f4f6)',
  fontFamily: 'var(--openbitfun-font-sans, "HarmonyOS Sans SC", "Microsoft YaHei", sans-serif)',
  padding: '28px 36px',
  boxSizing: 'border-box',
};

const QA_HEADER_STYLE: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  marginBottom: 20,
  paddingBottom: 12,
  borderBottom: '1px solid var(--openbitfun-border-subtle, rgba(255,255,255,0.08))',
};

const QA_BADGE_STYLE: React.CSSProperties = {
  fontSize: 12,
  padding: '3px 10px',
  borderRadius: 999,
  background: 'rgba(16, 185, 129, 0.14)',
  color: '#34d399',
  border: '1px solid rgba(16, 185, 129, 0.35)',
};

// ---------------------------------------------------------------------------
// Scene 1: Model Pill (NO diamond icon) + English Effort Popover in zh-CN
// ---------------------------------------------------------------------------
function Scene1ComposerModelEffort() {
  const [selectedModel, setSelectedModel] = useState('deepseek-v4.1-flash');
  const [preset, setPreset] = useState<string | undefined>(undefined);

  const presets = useMemo<ReasoningPresetDescriptor[]>(() => [
    { id: 'off', label: 'Off', semanticLevel: 'off', source: 'catalog' } as any,
    { id: 'low', label: 'Low', semanticLevel: 'low', source: 'catalog' } as any,
    { id: 'medium', label: 'Medium', semanticLevel: 'medium', source: 'catalog' } as any,
    { id: 'high', label: 'High', semanticLevel: 'high', source: 'catalog' } as any,
    { id: 'xhigh', label: 'XHigh', semanticLevel: 'xhigh', source: 'catalog' } as any,
    { id: 'max', label: 'Max', semanticLevel: 'max', source: 'catalog' } as any,
  ], []);

  const catalog = useMemo<AIModelCatalog>(() => ({
    models: [
      {
        id: 'deepseek-v4.1-flash',
        name: 'deepseek-v4.1-flash',
        provider: 'deepseek',
        base_url: 'https://api.deepseek.com',
        model_name: 'deepseek-v4.1-flash',
        enabled: true,
        capabilities: ['chat', 'tool_call', 'reasoning'],
        reasoning: {
          supported: true,
          controlMode: 'effort',
          presets,
        } as any,
      },
    ],
  } as any), [presets]);

  const externalSelection = useMemo<ExternalModelSelection>(() => ({
    models: ['deepseek-v4.1-flash', 'claude-sonnet-4-6', 'gpt-5.4'],
    selectedModelId: selectedModel,
    defaultModelId: 'deepseek-v4.1-flash',
    reasoningCatalog: catalog,
    selectedReasoningPreset: preset,
    providerLabel: 'Flint Native',
    onSelect: (modelId) => { setSelectedModel(modelId); },
    onSelectReasoningPreset: (next) => { setPreset(next ?? undefined); },
  }), [catalog, preset, selectedModel]);

  const selectedPresetObj = presets.find(p => p.id === preset);

  return (
    <div style={QA_PAGE_STYLE} data-testid="qa-scene-1">
      <div style={QA_HEADER_STYLE}>
        <div>
          <h2 style={{ margin: 0, fontSize: 18 }}>Scene 1 · Composer 模型胶囊 & 思考强度 (zh-CN)</h2>
          <p style={{ margin: '4px 0 0', fontSize: 13, opacity: 0.7 }}>
            验证：移除钻石图标 + 中文界面下思考强度保持简洁英文 (Auto / Off / Low / Medium / High / XHigh / Max)
          </p>
        </div>
        <span style={QA_BADGE_STYLE}>Locale: zh-CN</span>
      </div>

      <div
        style={{
          maxWidth: 820,
          margin: '72px auto 0',
          padding: 18,
          borderRadius: 16,
          background: 'var(--openbitfun-bg-surface, #1a1c21)',
          border: '1px solid var(--openbitfun-border-subtle, rgba(255,255,255,0.1))',
          boxShadow: '0 12px 40px rgba(0,0,0,0.35)',
        }}
      >
        <textarea
          readOnly
          value="帮我检查当前分支的改动并总结关键风险"
          rows={3}
          style={{
            width: '100%',
            background: 'transparent',
            border: 'none',
            outline: 'none',
            resize: 'none',
            color: 'inherit',
            fontSize: 14,
            lineHeight: 1.6,
          }}
        />
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginTop: 12,
            paddingTop: 10,
            borderTop: '1px solid var(--openbitfun-border-subtle, rgba(255,255,255,0.08))',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }} data-testid="qa-model-selector-wrap">
            <ModelSelector
              currentMode="claw"
              sessionId="qa-session-1"
              externalSelection={externalSelection}
              dropdownPlacement="top"
            />
          </div>
          <div style={{ fontSize: 12, opacity: 0.6 }}>
            已选思考档位: <strong data-testid="qa-selected-effort">{preset ?? 'Auto'}</strong>
          </div>
        </div>
      </div>

      <div
        data-testid="qa-effort-popover-panel"
        style={{
          maxWidth: 820,
          margin: '24px auto 0',
          padding: 18,
          borderRadius: 14,
          background: 'var(--openbitfun-bg-surface, #1a1c21)',
          border: '1px solid var(--openbitfun-border-subtle, rgba(255,255,255,0.1))',
        }}
      >
        <div style={{ fontSize: 12, opacity: 0.68, marginBottom: 10 }}>
          思考强度分段控制器 (`ReasoningIntensityControl` · 当前界面语言 zh-CN)
        </div>
        <ReasoningIntensityControl
          presets={presets}
          selectedPreset={selectedPresetObj}
          allowDefaultReset
          active
          presentation="compact"
          onSelect={(next) => {
            setPreset(next ?? undefined);
            return true;
          }}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Scene 2: Floating Queue Click-to-Edit Restore (ZERO red banner)
// ---------------------------------------------------------------------------
function createLocalNativeQueue(sessionId: string, initialText: string): HostDialogQueue {
  let revision = 1;
  let items = [
    {
      turnId: 'turn-local-1',
      displayContent: initialText,
      status: 'queued' as const,
      previewTruncated: false,
      attachmentCount: 0,
      agentType: 'Claw',
      createdAtMs: Date.now(),
      reason: null,
      targetTurnId: null,
      steeringId: null,
    },
  ];

  const makeSnapshot = (receipt: any = null): QueueSnapshot => ({
    sessionId,
    queueEpoch: 'epoch-local-1',
    revision,
    activeTurnId: 'active-turn-0',
    items: items.map(item => ({ ...item })),
    capacity: 20,
    used: items.length,
    receipt,
    supportsReorder: true,
  });

  return new HostDialogQueue(
    'local-scope',
    sessionId,
    async (request) => {
      if (request.action === 'cancel' || request.action === 'promote') {
        const target = items.find(i => i.turnId === request.turnId);
        items = items.filter(i => i.turnId !== request.turnId);
        revision += 1;
        return makeSnapshot(
          target ? { ...target, status: request.action === 'cancel' ? 'cancelled' : 'promoted' } : null,
        );
      }
      return makeSnapshot();
    },
    // Empty outbox store: reproduces Flint local native_queue having NO IndexedDB draft record!
    { list: async () => [], put: async () => {}, remove: async () => {} },
  );
}

function Scene2QueueEditRestore() {
  const interactiveQueue = useMemo(() => createLocalNativeQueue('qa-queue-interactive', '111111111111'), []);
  const previewQueue = useMemo(() => createLocalNativeQueue('qa-queue-preview', '111111111111'), []);
  const [composerText, setComposerText] = useState('');
  const [restoreCount, setRestoreCount] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    void interactiveQueue.refresh();
    void previewQueue.refresh();
  }, [interactiveQueue, previewQueue]);

  const handleRestore = (item: QueuedMessage): boolean => {
    setComposerText(item.content);
    setRestoreCount(c => c + 1);
    requestAnimationFrame(() => textareaRef.current?.focus());
    return true;
  };

  return (
    <div style={QA_PAGE_STYLE} data-testid="qa-scene-2">
      <div style={QA_HEADER_STYLE}>
        <div>
          <h2 style={{ margin: 0, fontSize: 18 }}>Scene 2 · 悬浮队列点击编辑回填 (本地原生队列无 IndexedDB 草稿)</h2>
          <p style={{ margin: '4px 0 0', fontSize: 13, opacity: 0.7 }}>
            验证：点击队列中的消息 "111111111111" 后立即从队列移除并回填至输入框，绝对不出现红色错误条或「刷新」按钮
          </p>
        </div>
        <span style={QA_BADGE_STYLE} data-testid="qa-restore-count">Restored: {restoreCount}</span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 24, maxWidth: 1120, margin: '28px auto 0' }}>
        <div style={{ padding: 18, borderRadius: 14, background: 'var(--openbitfun-bg-surface, #1a1c21)', border: '1px solid var(--openbitfun-border-subtle, rgba(255,255,255,0.1))' }}>
          <div style={{ fontSize: 12, opacity: 0.65, marginBottom: 12 }}>点击前 · 待发送悬浮队列</div>
          <div data-testid="qa-queue-before">
            <HostPendingQueuePanel queue={previewQueue} onRestore={() => false} />
          </div>
          <textarea
            readOnly
            placeholder="消息排队中，点击上方任意 queued 消息即可回填编辑..."
            rows={3}
            style={{
              width: '100%',
              marginTop: 12,
              padding: 12,
              borderRadius: 10,
              background: 'rgba(255,255,255,0.03)',
              border: '1px solid var(--openbitfun-border-subtle, rgba(255,255,255,0.1))',
              color: 'inherit',
              fontSize: 14,
              boxSizing: 'border-box',
            }}
          />
        </div>

        <div style={{ padding: 18, borderRadius: 14, background: 'var(--openbitfun-bg-surface, #1a1c21)', border: '1px solid var(--openbitfun-border-subtle, rgba(255,255,255,0.1))' }}>
          <div style={{ fontSize: 12, opacity: 0.65, marginBottom: 12 }}>交互实测 · 点击后立即回填输入框（零红框报错）</div>
          <div data-testid="qa-queue-interactive">
            <HostPendingQueuePanel queue={interactiveQueue} onRestore={handleRestore} />
          </div>
          <textarea
            ref={textareaRef}
            data-testid="qa-composer-textarea"
            value={composerText}
            onChange={(e) => setComposerText(e.target.value)}
            placeholder="等待点击队列消息回填..."
            rows={3}
            style={{
              width: '100%',
              marginTop: 12,
              padding: 12,
              borderRadius: 10,
              background: 'rgba(255,255,255,0.04)',
              border: '1px solid rgba(52, 211, 153, 0.45)',
              color: 'inherit',
              fontSize: 14,
              boxSizing: 'border-box',
            }}
          />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Scene 3: Subagent Periodic-Table Mineral Foil Element Deal-Strips (ZERO Jelly)
// ---------------------------------------------------------------------------
function Scene3SubagentElementStrips() {
  const spawnRunning: FlowToolItem = {
    id: 'qa-spawn-1',
    type: 'tool',
    toolName: 'AgentSpawn',
    status: 'running',
    timestamp: Date.now() - 4200,
    startTime: Date.now() - 4200,
    toolCall: {
      id: 'qa-spawn-1',
      input: {
        description: '检索 src/crates/assembly/core 中所有内置工具注册入口',
        subagent_type: 'Explore',
        model: 'deepseek-v4.1-flash',
      },
    },
  };

  const spawnDone: FlowToolItem = {
    id: 'qa-spawn-2',
    type: 'tool',
    toolName: 'AgentSpawn',
    status: 'completed',
    timestamp: Date.now() - 18000,
    startTime: Date.now() - 18000,
    endTime: Date.now() - 9400,
    durationMs: 8600,
    toolCall: {
      id: 'qa-spawn-2',
      input: {
        description: '审计 MCP Loopback 自动注入与 ACP 客户端生命周期',
        subagent_type: 'Reviewer',
        model: 'claude-sonnet-4-6',
      },
    },
    toolResult: {
      success: true,
      result: {
        agent_id: 'subagent-rev-02',
        summary: '已确认 ACPClientManager 在 start_local_transport 注入 FLINT_MCP_URL/TOKEN/HARNESS。',
      },
    },
  };

  const taskItem: FlowToolItem = {
    id: 'qa-task-1',
    type: 'tool',
    toolName: 'Task',
    status: 'running',
    timestamp: Date.now() - 2500,
    startTime: Date.now() - 2500,
    toolCall: {
      id: 'qa-task-1',
      input: {
        description: '验证前端 Spark 沙箱文档生成逻辑',
        subagent_type: 'Builder',
        prompt: '检查 sparkKitBridge.ts 对 HTML/CSS/JS 的拼装规则并补齐单测',
      },
    },
  };

  const waitItem: FlowToolItem = {
    id: 'qa-wait-1',
    type: 'tool',
    toolName: 'AgentWait',
    status: 'running',
    timestamp: Date.now() - 1500,
    toolCall: {
      id: 'qa-wait-1',
      input: {
        agent_ids: ['subagent-exp-01', 'subagent-rev-02'],
      },
    },
    toolResult: {
      success: true,
      result: {
        agents: [
          { agent_id: 'subagent-exp-01', subagent_type: 'Explore', status: 'running' },
          { agent_id: 'subagent-rev-02', subagent_type: 'Reviewer', status: 'completed' },
        ],
      },
    },
  };

  return (
    <div style={QA_PAGE_STYLE} data-testid="qa-scene-3">
      <div style={QA_HEADER_STYLE}>
        <div>
          <h2 style={{ margin: 0, fontSize: 18 }}>Scene 3 · 子代理对话流卡片 · Flint 元素周期表矿物箔 Deal-Strip</h2>
          <p style={{ margin: '4px 0 0', fontSize: 13, opacity: 0.7 }}>
            验证：AgentSpawn / Task / AgentWait 全面切换为矿物元素牌与 ElementTile 芯片，零旧版黄色/蓝色果冻小黄鸭吉祥物
          </p>
        </div>
        <span style={QA_BADGE_STYLE}>Mineral Foil L1/L2</span>
      </div>

      <div style={{ maxWidth: 840, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 14 }} data-testid="qa-subagent-stream">
        <AgentControlToolCard toolItem={spawnRunning} config={getToolItemCardConfig(spawnRunning)} sessionId="qa-session-3" />
        <AgentControlToolCard toolItem={spawnDone} config={getToolItemCardConfig(spawnDone)} sessionId="qa-session-3" />
        <TaskToolDisplay toolItem={taskItem} config={getToolItemCardConfig(taskItem)} sessionId="qa-session-3" />
        <AgentWaitToolCard toolItem={waitItem} config={getToolItemCardConfig(waitItem)} sessionId="qa-session-3" />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Scene 4: Left Sidebar Global Items Inbox + ItemsInboxScene + Right ItemsPanel
// ---------------------------------------------------------------------------
function Scene4SidebarAndItems() {
  const { t } = useI18n('common');
  const [activeScene, setActiveScene] = useState<'home' | 'items-inbox'>('items-inbox');

  useEffect(() => {
    const now = Date.now();
    const mockItems: FlintItem[] = [
      {
        id: 'item-needs-you-1',
        title: '确认极简番茄钟星火的默认计时方案',
        description: '准备生成并内联渲染番茄钟星火，等待你的偏好确认。',
        doneMeans: '用户在对话流里可直接操作极简番茄钟星火',
        status: 'needs_you',
        owner: { kind: 'assistant', id: 'ashi', name: '阿石' },
        links: [{ kind: 'spark', id: 'pomodoro-spark', label: '极简番茄钟' }],
        questions: [
          {
            id: 'q-pomodoro-mode',
            prompt: '番茄钟默认专注周期希望采用哪一种？',
            options: [
              { label: '25 分钟标准番茄', value: '25m' },
              { label: '50 分钟深度专注', value: '50m' },
            ],
            allowFreeText: true,
          },
        ],
        createdAt: now - 120_000,
        updatedAt: now - 15_000,
      } as any,
      {
        id: 'item-working-2',
        title: '为 Claw/Cowork/Standard 模式注册 item_* 与 memory_* 原生工具',
        description: '同步注册至 ToolRegistry 与外部 ACP 客户端 FLINT_MCP_* 自动注入。',
        doneMeans: '全部默认模式及外部 ACP 均可直接调用事项与记忆工具',
        status: 'working',
        owner: { kind: 'assistant', id: 'ashi', name: '阿石' },
        links: [],
        createdAt: now - 300_000,
        updatedAt: now - 40_000,
      } as any,
      {
        id: 'item-waiting-3',
        title: '等待子代理完成前端颜色审计与 i18n 校验',
        description: '确认 18 个产物面与多语言词条零回归。',
        doneMeans: 'i18n:audit 与 theme:color-audit:all 全部通过',
        status: 'waiting',
        owner: { kind: 'assistant', id: 'ashi', name: '阿石' },
        links: [],
        createdAt: now - 480_000,
        updatedAt: now - 90_000,
      } as any,
      {
        id: 'item-planned-4',
        title: '发布 Flint Preview Round 3 桌面端安装包并完成截图验收',
        description: `原子替换 ${new URLSearchParams(window.location.search).get('root')?.trim() || '<QA_ROOT>'} 并归档 5 张验收截图。`,
        doneMeans: '5 张验收截图全部通过视觉核验',
        status: 'planned',
        owner: { kind: 'assistant', id: 'ashi', name: '阿石' },
        links: [],
        createdAt: now - 600_000,
        updatedAt: now - 200_000,
      } as any,
    ];

    useOrchestrationStore.setState({
      items: mockItems,
      itemsLoaded: true,
      itemsFilter: 'open',
      selectedItemId: null,
    });
  }, []);

  const contributions = sidebarRegistry.getSnapshot();
  const sidebarEntries = [
    { id: 'builtin.home', label: t('nav.items.personalOverview'), icon: 'home' as const, active: activeScene === 'home' },
    ...DEFAULT_SIDEBAR_PINS.map(id => {
      const c = contributions.find(entry => entry.id === id);
      const key = c?.labelKey?.replace(/^common:/, '');
      return {
        id,
        label: key ? (t as (k: string) => string)(key) : id,
        icon: c?.icon ?? ('list-todo' as const),
        active: id === 'builtin.items-inbox' && activeScene === 'items-inbox',
      };
    }),
  ];

  return (
    <div style={{ ...QA_PAGE_STYLE, padding: 0, display: 'grid', gridTemplateColumns: '210px 1fr 370px', height: '100vh' }} data-testid="qa-scene-4">
      <aside
        data-testid="qa-left-sidebar"
        style={{
          background: 'var(--openbitfun-bg-sidebar, #15171b)',
          borderRight: '1px solid var(--openbitfun-border-subtle, rgba(255,255,255,0.08))',
          padding: '18px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}
      >
        <div style={{ fontSize: 13, fontWeight: 700, padding: '4px 10px 12px', letterSpacing: '0.02em' }}>Flint</div>
        {sidebarEntries.map(entry => (
          <button
            key={entry.id}
            type="button"
            data-testid={`qa-sidebar-${entry.id}`}
            onClick={() => setActiveScene(entry.id === 'builtin.items-inbox' ? 'items-inbox' : 'home')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '9px 12px',
              borderRadius: 10,
              border: 'none',
              cursor: 'pointer',
              textAlign: 'left',
              fontSize: 14,
              fontWeight: entry.active ? 600 : 400,
              background: entry.active ? 'rgba(255,255,255,0.1)' : 'transparent',
              color: entry.active ? '#ffffff' : 'rgba(255,255,255,0.72)',
            }}
          >
            <Icon name={entry.icon as any} size="sm" />
            <span>{entry.label}</span>
          </button>
        ))}
      </aside>

      <main style={{ overflow: 'auto', borderRight: '1px solid var(--openbitfun-border-subtle, rgba(255,255,255,0.08))' }} data-testid="qa-inbox-main">
        <div>Items Inbox removed</div>
      </main>

      <section style={{ overflow: 'auto', background: 'var(--openbitfun-bg-surface, #181a1f)' }} data-testid="qa-right-items-panel">
        <ItemsPanel />
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Scene 5: Sparks Copy (ZERO "Mini Apps 小应用") + Live InlineSparkCard in Chat
// ---------------------------------------------------------------------------
function Scene5InlineSparkCard() {
  const sparkFeature = (interactiveCapabilities as any).features?.find((f: any) => f.id === 'feature.miniapps');

  const finalizeSparkCall: FlowToolItem = {
    id: 'qa-finalize-spark-1',
    type: 'tool',
    toolName: 'FinalizeMiniApp',
    status: 'completed',
    timestamp: Date.now(),
    toolCall: { id: 'qa-finalize-spark-1', input: { app_id: 'minimal-pomodoro-spark' } },
    toolResult: {
      success: true,
      result: {
        app_id: 'minimal-pomodoro-spark',
        name: '极简番茄钟',
        version: '1.0.1',
        changed: true,
        source_html: `
          <div class="pomo">
            <div class="pomo-tag">FOCUS SESSION · 专注模式</div>
            <div class="pomo-time" id="timer">25:00</div>
            <div class="pomo-bar"><div class="pomo-fill"></div></div>
            <div class="pomo-actions">
              <button class="btn-primary" id="startBtn">开始专注</button>
              <button class="btn-ghost" id="resetBtn">重置</button>
            </div>
          </div>
        `,
        source_css: `
          body { margin: 0; font-family: system-ui, -apple-system, sans-serif; }
          .pomo { padding: 22px 24px; display: flex; flex-direction: column; align-items: center; gap: 14px; background: linear-gradient(145deg, #1b1e26, #14161c); color: #f8fafc; border-radius: 12px; }
          .pomo-tag { font-size: 11px; letter-spacing: 0.14em; color: #f59e0b; font-weight: 600; }
          .pomo-time { font-size: 48px; font-weight: 700; font-variant-numeric: tabular-nums; letter-spacing: 0.04em; }
          .pomo-bar { width: 240px; height: 5px; border-radius: 999px; background: rgba(255,255,255,0.12); overflow: hidden; }
          .pomo-fill { width: 62%; height: 100%; background: linear-gradient(90deg, #f59e0b, #fb7185); border-radius: 999px; }
          .pomo-actions { display: flex; gap: 10px; margin-top: 4px; }
          .btn-primary { border: none; padding: 8px 20px; border-radius: 999px; background: #f59e0b; color: #111827; font-weight: 600; cursor: pointer; }
          .btn-ghost { border: 1px solid rgba(255,255,255,0.18); padding: 8px 16px; border-radius: 999px; background: transparent; color: #e2e8f0; cursor: pointer; }
        `,
        source_js: `
          const el = document.getElementById('timer');
          const startBtn = document.getElementById('startBtn');
          if (startBtn && el) {
            startBtn.addEventListener('click', () => {
              el.textContent = '24:59';
              startBtn.textContent = '专注中...';
            });
          }
        `,
      },
    },
  };

  const controlSparkCall: FlowToolItem = {
    id: 'qa-control-spark-1',
    type: 'tool',
    toolName: 'OpenBitFunControl',
    status: 'completed',
    timestamp: Date.now() - 5000,
    toolCall: {
      id: 'qa-control-spark-1',
      input: {
        action: 'execute',
        target: 'feature.miniapps',
        operation: 'list-apps',
      },
    },
    toolResult: {
      success: true,
      result: {
        status: 'ok',
        message: '已列出当前已安装的星火 (Sparks)',
        data: { count: 3 },
      },
    },
  };

  return (
    <div style={QA_PAGE_STYLE} data-testid="qa-scene-5">
      <div style={QA_HEADER_STYLE}>
        <div>
          <h2 style={{ margin: 0, fontSize: 18 }}>Scene 5 · 星火 (Sparks) 能力描述 & 对话流 InlineSparkCard 实时内联渲染</h2>
          <p style={{ margin: '4px 0 0', fontSize: 13, opacity: 0.7 }}>
            验证：工具与能力目录统一为「星火 (Sparks)」（零 Mini Apps / 小应用残留），FinalizeMiniApp 完成后对话流直接渲染可交互 InlineSparkCard
          </p>
        </div>
        <span style={QA_BADGE_STYLE}>Sparks Kit Live</span>
      </div>

      <div style={{ maxWidth: 860, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div
          data-testid="qa-spark-catalog-summary"
          style={{
            padding: '12px 16px',
            borderRadius: 12,
            background: 'rgba(245, 158, 11, 0.08)',
            border: '1px solid rgba(245, 158, 11, 0.28)',
            fontSize: 13,
          }}
        >
          <strong>能力目录 (`feature.miniapps`):</strong>{' '}
          {sparkFeature?.title?.['zh-CN']} / {sparkFeature?.title?.['en-US']} — {sparkFeature?.summary?.['zh-CN']}
        </div>

        <OpenBitFunControlToolCard
          toolItem={controlSparkCall}
          config={getToolItemCardConfig(controlSparkCall)}
          sessionId="qa-session-5"
        />

        <BuiltinToolCard
          toolItem={finalizeSparkCall}
          config={getToolItemCardConfig(finalizeSparkCall)}
          sessionId="qa-session-5"
        />
      </div>
    </div>
  );
}

function QaRoot() {
  const [ready, setReady] = useState(false);
  const scene = new URLSearchParams(window.location.search).get('scene') || '1';

  useEffect(() => {
    void (async () => {
      document.documentElement.setAttribute('data-openbitfun-appearance', 'openbitfun-dark');
      document.documentElement.setAttribute('data-openbitfun-appearance-mode', 'dark');
      try {
        await Promise.race([
          appearanceService.initialize(),
          new Promise(r => setTimeout(r, 1500)),
        ]);
      } catch {}
      await i18nService.initialize();
      await i18nService.changeLanguage('zh-CN');
      setReady(true);
    })();
  }, []);

  if (!ready) return <div style={QA_PAGE_STYLE}>Loading zh-CN QA harness...</div>;

  return (
    <I18nProvider>
      <OpenBitFunDesignSystemProvider>
        <div data-qa-ready="true">
          {scene === '1' && <Scene1ComposerModelEffort />}
          {scene === '2' && <Scene2QueueEditRestore />}
          {scene === '3' && <Scene3SubagentElementStrips />}
          {scene === '4' && <Scene4SidebarAndItems />}
          {scene === '5' && <Scene5InlineSparkCard />}
        </div>
      </OpenBitFunDesignSystemProvider>
    </I18nProvider>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(<QaRoot />);
