import type {
  AnyMobileEventEnvelope,
  MobileAlertDismissParams,
  MobileAlertDismissResult,
  MobileAlertItem,
  MobileApprovalItem,
  MobileApprovalsListParams,
  MobileApprovalsListResult,
  MobileApprovalsResolveParams,
  MobileApprovalsResolveResult,
  MobileAssistantSummary,
  MobileAssistantsListResult,
  MobileChatAbortParams,
  MobileChatAbortResult,
  MobileChatSendParams,
  MobileChatSendResult,
  MobileChatTurn,
  MobileCockpitMission,
  MobileCockpitOverviewResult,
  MobileConnectionState,
  MobileEventsSyncParams,
  MobileEventsSyncResult,
  MobileHostStatusResult,
  MobileJobActionParams,
  MobileJobActionResult,
  MobileJobDetailParams,
  MobileJobDetailResult,
  MobileJobSummary,
  MobileSessionHistoryParams,
  MobileSessionHistoryResult,
  MobileSessionSubscribeParams,
  MobileSessionSubscribeResult,
  MobileSessionSummary,
  MobileSessionsListParams,
  MobileSessionsListResult,
  PairedHostRecord,
  RelayPeerStatusFrame,
  TransportRoute,
} from '@flint/mobile-sdk';
import type { MobileClientLike } from '../store/clientAdapter';

export const DEMO_HOST_RECORD: PairedHostRecord = {
  hostId: 'demo-flint-host-preview',
  hostName: 'Flint Demo PC (离线预览)',
  hostX25519: 'demo-x25519',
  endpoints: {
    lan: ['ws://192.0.2.105:18790/mobile/v1'],
    relay: 'wss://relay.example.com/v1/tunnel',
  },
  pairedAt: Math.floor(Date.now() / 1000),
};

/**
 * Self-contained offline preview client implementing all 14 mobile/v1 RPC methods
 * and streaming delta/approval/cockpit events so users can inspect the UI without a desktop host.
 */
export class DemoMobileClient implements MobileClientLike {
  private state: MobileConnectionState = 'disconnected';
  private seq = 10;
  private readonly epoch = Math.floor(Date.now() / 1000);

  private readonly stateListeners = new Set<(state: MobileConnectionState) => void>();
  private readonly eventListeners = new Set<(env: AnyMobileEventEnvelope) => void>();
  private readonly truncatedListeners = new Set<
    (info: { epoch: number; latestSeq: number }) => void
  >();
  private readonly peerStatusListeners = new Set<(status: RelayPeerStatusFrame) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();

  private activeStreamTimers = new Map<string, ReturnType<typeof setInterval>>();

  private assistants: MobileAssistantSummary[] = [
    {
      assistantId: 'chief',
      name: 'Chief 主控',
      role: 'chief',
      emoji: '👑',
      status: 'running',
      activeSessionId: 'sess_chief_main',
      unreadCount: 1,
      updatedAt: Math.floor(Date.now() / 1000) - 30,
    },
    {
      assistantId: 'asst_ops',
      name: 'Researcher',
      role: 'assistant',
      emoji: '🔬',
      status: 'idle',
      activeSessionId: 'sess_ops_1',
      unreadCount: 0,
      updatedAt: Math.floor(Date.now() / 1000) - 180,
    },
    {
      assistantId: 'asst_coder',
      name: 'Coder',
      role: 'coder',
      emoji: '⚡',
      status: 'waiting',
      activeSessionId: 'sess_coder_1',
      unreadCount: 0,
      updatedAt: Math.floor(Date.now() / 1000) - 90,
    },
  ];

  private sessionsByAssistant: Record<string, MobileSessionSummary[]> = {
    chief: [
      {
        sessionId: 'sess_chief_main',
        assistantId: 'chief',
        title: 'Android M2 联调与发布统筹',
        status: 'waiting',
        lastMessagePreview: '已汇总三线进度，等待你放行远端构建命令。',
        turnCount: 2,
        createdAt: Math.floor(Date.now() / 1000) - 1200,
        updatedAt: Math.floor(Date.now() / 1000) - 25,
      },
      {
        sessionId: 'sess_chief_patrol',
        assistantId: 'chief',
        title: '每日巡检摘要',
        status: 'idle',
        lastMessagePreview: '所有工作区树干净，无冲突告警。',
        turnCount: 1,
        createdAt: Math.floor(Date.now() / 1000) - 7200,
        updatedAt: Math.floor(Date.now() / 1000) - 3600,
      },
    ],
    asst_ops: [
      {
        sessionId: 'sess_ops_1',
        assistantId: 'asst_ops',
        title: 'Flint Mobile SDK 联调',
        status: 'idle',
        lastMessagePreview: '16 条 Golden Vector 与传输层单测已全绿。',
        turnCount: 2,
        createdAt: Math.floor(Date.now() / 1000) - 2400,
        updatedAt: Math.floor(Date.now() / 1000) - 180,
      },
    ],
    asst_coder: [
      {
        sessionId: 'sess_coder_1',
        assistantId: 'asst_coder',
        title: 'Relay 隧道压测与优化',
        status: 'waiting',
        lastMessagePreview: '等待执行 cargo test 权限确认。',
        turnCount: 1,
        createdAt: Math.floor(Date.now() / 1000) - 900,
        updatedAt: Math.floor(Date.now() / 1000) - 90,
      },
    ],
  };

  private turnsBySession: Record<string, MobileChatTurn[]> = {
    sess_chief_main: [
      {
        turnId: 'turn_1',
        role: 'user',
        content: '帮我看下 Android M2 联调进度，另外检查 build-node 远程编译状态。',
        state: 'completed',
        createdAt: Math.floor(Date.now() / 1000) - 120,
      },
      {
        turnId: 'turn_2',
        role: 'assistant',
        thinking:
          '先查询 Super Agent 全局概览与后台构建队列，确认 mobile-protocol 与 mobile-sdk 已完成对齐，再整理一条简洁进度回报。',
        content:
          '三线进度已对齐：\n\n1. `flint-relay` 与 `mobile-protocol` 协议测试全绿。\n2. `@flint/mobile-sdk` 16 条加密与双模传输单测通过。\n3. `build-node` 正在执行远端发布检查，有一条命令等待你的放行确认。\n\n```bash\ncargo test -p flint-mobile-protocol --all-targets\n```',
        state: 'completed',
        toolCalls: [
          {
            id: 'tc_1',
            name: 'super_agent_overview',
            status: 'completed',
            summary: '2 active missions · 2 running jobs',
          },
          {
            id: 'tc_2',
            name: 'job_status',
            status: 'completed',
            summary: 'build-node remote check running (48 cores)',
          },
        ],
        createdAt: Math.floor(Date.now() / 1000) - 60,
      },
    ],
    sess_ops_1: [
      {
        turnId: 'turn_h1',
        role: 'user',
        content: 'SDK 的 Hermes 兼容性验证过了吗？',
        state: 'completed',
        createdAt: Math.floor(Date.now() / 1000) - 200,
      },
      {
        turnId: 'turn_h2',
        role: 'assistant',
        content:
          '已经确认零 `node:crypto`、零 `Buffer`、零 `crypto.subtle` 依赖，纯 TS `@noble/*` + `react-native-get-random-values` 直接跑在 Hermes 上。',
        state: 'completed',
        createdAt: Math.floor(Date.now() / 1000) - 180,
      },
    ],
    sess_coder_1: [
      {
        turnId: 'turn_c1',
        role: 'assistant',
        content: '准备在 `build-node` 跑全量 relay 压测，已在审批中心发起执行确认。',
        state: 'completed',
        createdAt: Math.floor(Date.now() / 1000) - 90,
      },
    ],
  };

  private pendingApprovals: MobileApprovalItem[] = [
    {
      approvalId: 'apr_demo_1',
      assistantId: 'chief',
      sessionId: 'sess_chief_main',
      kind: 'kernel_permission',
      title: '执行远程 Rust 集成检查脚本',
      description: '将在 build-node 同步工作区并执行 flint-daemon 移动端网关单测',
      toolName: 'run_command',
      command: 'python scripts/remote_check.py -p flint-daemon-rpc mobile_gateway',
      riskLevel: 'medium',
      status: 'pending',
      createdAt: Math.floor(Date.now() / 1000) - 45,
    },
    {
      approvalId: 'apr_demo_2',
      assistantId: 'asst_coder',
      sessionId: 'sess_coder_1',
      kind: 'acp_permission',
      title: '部署 flint-relay 到公网中继节点',
      description: '重启 systemd 服务 flint-relay.service 并重载 TLS 证书',
      toolName: 'ssh_exec',
      command: 'ssh relay-host "sudo systemctl restart flint-relay && curl -fsS http://127.0.0.1:8787/healthz"',
      riskLevel: 'high',
      status: 'pending',
      createdAt: Math.floor(Date.now() / 1000) - 120,
    },
  ];

  private recentResolvedApprovals: MobileApprovalItem[] = [
    {
      approvalId: 'apr_demo_old_1',
      assistantId: 'asst_ops',
      sessionId: 'sess_ops_1',
      kind: 'tool_confirmation',
      title: '运行 @flint/mobile-sdk Vitest 套件',
      command: 'pnpm --filter @flint/mobile-sdk test',
      riskLevel: 'low',
      status: 'resolved',
      decision: 'allow_once',
      createdAt: Math.floor(Date.now() / 1000) - 900,
      resolvedAt: Math.floor(Date.now() / 1000) - 880,
    },
  ];

  private missions: MobileCockpitMission[] = [
    {
      missionId: 'mis_m2_android',
      title: 'M2 Android Expo 三板斧联调',
      status: 'running',
      leadAssistantId: 'chief',
      kind: 'squad',
      summary: 'LAN/Relay 双模加密通道 + 对话/审批/驾驶舱三页联调',
      updatedAt: Math.floor(Date.now() / 1000) - 30,
    },
    {
      missionId: 'mis_relay_hardening',
      title: 'flint-relay 零信任中继压测',
      status: 'waiting_approval',
      leadAssistantId: 'asst_coder',
      kind: 'solo',
      summary: '25s 心跳保活与 2MiB 帧限制验证',
      updatedAt: Math.floor(Date.now() / 1000) - 95,
    },
  ];

  private bgJobs: MobileJobSummary[] = [
    {
      id: 'job_remote_check',
      kind: 'bg_job',
      title: 'build-node cargo test flint-daemon-rpc',
      status: 'running',
      command: 'python scripts/remote_check.py -p flint-daemon-rpc',
      startedAt: Math.floor(Date.now() / 1000) - 85,
      updatedAt: Math.floor(Date.now() / 1000) - 5,
    },
    {
      id: 'job_sdk_vitest',
      kind: 'bg_job',
      title: '@flint/mobile-sdk Vitest 校验',
      status: 'completed',
      exitCode: 0,
      startedAt: Math.floor(Date.now() / 1000) - 420,
      updatedAt: Math.floor(Date.now() / 1000) - 418,
    },
  ];

  private workers: MobileJobSummary[] = [
    {
      id: 'wrk_gateway_1',
      kind: 'worker',
      title: 'M1-Gateway: mobile_gateway.rs 集成测试',
      status: 'running',
      missionId: 'mis_m2_android',
      templateId: 'verifier',
      branch: 'feat/mobile-gateway',
      updatedAt: Math.floor(Date.now() / 1000) - 18,
    },
  ];

  private alerts: MobileAlertItem[] = [
    {
      alertId: 'alert_demo_1',
      kind: 'batch_ready_for_approval',
      severity: 'warning',
      title: '2 项待放行审批已就绪',
      message: 'Chief 与 Coder 有命令等待确认，点击前往审批中心一键放行。',
      createdAt: Math.floor(Date.now() / 1000) - 40,
    },
  ];

  private jobLogs: Record<string, string[]> = {
    'bg_job:job_remote_check': [
      '[21:52:01] Syncing workspace delta to build-node:/dev/shm/flint...',
      '[21:52:04] Compiling flint-mobile-protocol v0.1.0',
      '[21:52:08] Compiling flint-daemon-rpc v0.1.0',
      '[21:52:14] running 12 tests',
      '[21:52:15] test mobile_gateway::tests::lan_pair_and_rpc ... ok',
      '[21:52:15] test mobile_gateway::tests::relay_fallback_reconnect ... ok',
    ],
    'bg_job:job_sdk_vitest': [
      '✓ tests/golden-vectors.test.ts (11 tests) 82ms',
      '✓ tests/transport-and-client.test.ts (5 tests) 672ms',
      'Test Files  2 passed (2)',
      'Tests  16 passed (16)',
    ],
    'worker:wrk_gateway_1': [
      '[worker] Running end-to-end encrypted JSON-RPC verification',
      '[worker] Verified 14 mobile/v1 RPC methods and 5 event envelopes',
      '[worker] Waiting for final event ring buffer wrap test...',
    ],
  };

  getState(): MobileConnectionState {
    return this.state;
  }

  getActiveRoute(): TransportRoute | null {
    return this.state === 'connected_lan' ? 'lan' : null;
  }

  async pair(): Promise<PairedHostRecord> {
    this.setState('connected_lan');
    return DEMO_HOST_RECORD;
  }

  async connect(): Promise<TransportRoute> {
    this.setState('connected_lan');
    return 'lan';
  }

  disconnect(): void {
    for (const timer of this.activeStreamTimers.values()) {
      clearInterval(timer);
    }
    this.activeStreamTimers.clear();
    this.setState('disconnected');
  }

  onStateChange(listener: (state: MobileConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  onEvent(listener: (envelope: AnyMobileEventEnvelope) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onEventsTruncated(
    listener: (info: { epoch: number; latestSeq: number }) => void,
  ): () => void {
    this.truncatedListeners.add(listener);
    return () => this.truncatedListeners.delete(listener);
  }

  onPeerStatus(listener: (status: RelayPeerStatusFrame) => void): () => void {
    this.peerStatusListeners.add(listener);
    return () => this.peerStatusListeners.delete(listener);
  }

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  private setState(next: MobileConnectionState): void {
    this.state = next;
    for (const listener of this.stateListeners) listener(next);
  }

  private emit(envelope: AnyMobileEventEnvelope): void {
    for (const listener of this.eventListeners) listener(envelope);
  }

  async getHostStatus(): Promise<MobileHostStatusResult> {
    return {
      hostId: DEMO_HOST_RECORD.hostId,
      hostName: DEMO_HOST_RECORD.hostName,
      daemonVersion: 'demo-1.0.0',
      activeAssistants: this.assistants.length,
      pendingApprovals: this.pendingApprovals.length,
      runningJobs:
        this.bgJobs.filter((j) => j.status === 'running').length +
        this.workers.filter((w) => w.status === 'running').length,
      epoch: this.epoch,
      latestSeq: this.seq,
    };
  }

  async syncEvents(_params: MobileEventsSyncParams): Promise<MobileEventsSyncResult> {
    return {
      epoch: this.epoch,
      latestSeq: this.seq,
      truncated: false,
      events: [],
    };
  }

  async listAssistants(): Promise<MobileAssistantsListResult> {
    return { assistants: [...this.assistants] };
  }

  async listSessions(params: MobileSessionsListParams): Promise<MobileSessionsListResult> {
    return { sessions: [...(this.sessionsByAssistant[params.assistantId] ?? [])] };
  }

  async getSessionHistory(
    params: MobileSessionHistoryParams,
  ): Promise<MobileSessionHistoryResult> {
    return {
      sessionId: params.sessionId,
      turns: [...(this.turnsBySession[params.sessionId] ?? [])],
      hasMore: false,
    };
  }

  async sendChat(params: MobileChatSendParams): Promise<MobileChatSendResult> {
    const now = Math.floor(Date.now() / 1000);
    const sessionId = params.sessionId ?? `sess_demo_${Date.now()}`;
    const userTurnId = `turn_u_${Date.now()}`;
    const assistantTurnId = `turn_a_${Date.now() + 1}`;

    if (!this.turnsBySession[sessionId]) {
      this.turnsBySession[sessionId] = [];
      const list = this.sessionsByAssistant[params.assistantId] ?? [];
      list.unshift({
        sessionId,
        assistantId: params.assistantId,
        title: params.content.slice(0, 24),
        status: 'running',
        lastMessagePreview: params.content,
        turnCount: 1,
        createdAt: now,
        updatedAt: now,
      });
      this.sessionsByAssistant[params.assistantId] = list;
    }

    this.turnsBySession[sessionId].push({
      turnId: userTurnId,
      role: 'user',
      content: params.content,
      state: 'completed',
      createdAt: now,
    });

    const assistantTurn: MobileChatTurn = {
      turnId: assistantTurnId,
      role: 'assistant',
      content: '',
      thinking: '',
      state: 'streaming',
      createdAt: now,
    };
    this.turnsBySession[sessionId].push(assistantTurn);

    this.emit({
      seq: ++this.seq,
      epoch: this.epoch,
      event: 'mobile.chat.turn_state',
      payload: {
        assistantId: params.assistantId,
        sessionId,
        turnId: assistantTurnId,
        state: 'streaming',
        updatedAt: now,
      },
    });

    const chunks = [
      { channel: 'thinking', text: '正在演示模式下模拟流式输出与加密事件推送...' },
      { channel: 'text', text: `已收到指令：「${params.content}」\n\n` },
      { channel: 'text', text: '这是离线演示模式的实时流式回复。' },
      {
        channel: 'text',
        text: '配对桌面端 Flint 后，所有消息都会通过 X25519 + AES-256-GCM 端到端加密直连你的真实助理。',
      },
    ];

    const existingTimer = this.activeStreamTimers.get(sessionId);
    if (existingTimer) {
      clearInterval(existingTimer);
      this.activeStreamTimers.delete(sessionId);
    }

    let idx = 0;
    const timer = setInterval(() => {
      if (idx >= chunks.length) {
        clearInterval(timer);
        this.activeStreamTimers.delete(sessionId);
        assistantTurn.state = 'completed';
        this.emit({
          seq: ++this.seq,
          epoch: this.epoch,
          event: 'mobile.chat.turn_state',
          payload: {
            assistantId: params.assistantId,
            sessionId,
            turnId: assistantTurnId,
            state: 'completed',
            updatedAt: Math.floor(Date.now() / 1000),
          },
        });
        return;
      }
      const chunk = chunks[idx++]!;
      if (chunk.channel === 'thinking') {
        assistantTurn.thinking = (assistantTurn.thinking ?? '') + chunk.text;
      } else {
        assistantTurn.content += chunk.text;
      }
      this.emit({
        seq: ++this.seq,
        epoch: this.epoch,
        event: 'mobile.chat.delta',
        payload: {
          assistantId: params.assistantId,
          sessionId,
          turnId: assistantTurnId,
          channel: chunk.channel,
          delta: chunk.text,
        },
      });
    }, 180);

    this.activeStreamTimers.set(sessionId, timer);

    return {
      sessionId,
      turnId: assistantTurnId,
      queued: false,
    };
  }

  async abortChat(params: MobileChatAbortParams): Promise<MobileChatAbortResult> {
    const timer = this.activeStreamTimers.get(params.sessionId);
    if (timer) {
      clearInterval(timer);
      this.activeStreamTimers.delete(params.sessionId);
      const turns = this.turnsBySession[params.sessionId] ?? [];
      const last = turns[turns.length - 1];
      if (last) {
        last.state = 'aborted';
        this.emit({
          seq: ++this.seq,
          epoch: this.epoch,
          event: 'mobile.chat.turn_state',
          payload: {
            assistantId: params.assistantId,
            sessionId: params.sessionId,
            turnId: last.turnId,
            state: 'aborted',
            updatedAt: Math.floor(Date.now() / 1000),
          },
        });
      }
      return { aborted: true };
    }
    return { aborted: false };
  }

  async subscribeSession(
    _params: MobileSessionSubscribeParams,
  ): Promise<MobileSessionSubscribeResult> {
    return { subscribed: true, latestSeq: this.seq, epoch: this.epoch };
  }

  async listApprovals(
    params: MobileApprovalsListParams = {},
  ): Promise<MobileApprovalsListResult> {
    return {
      pending: [...this.pendingApprovals],
      recentResolved: params.includeResolved ? [...this.recentResolvedApprovals] : undefined,
    };
  }

  async resolveApproval(
    params: MobileApprovalsResolveParams,
  ): Promise<MobileApprovalsResolveResult> {
    const idx = this.pendingApprovals.findIndex((a) => a.approvalId === params.approvalId);
    if (idx !== -1) {
      const [item] = this.pendingApprovals.splice(idx, 1);
      const resolved: MobileApprovalItem = {
        ...item!,
        status: 'resolved',
        decision: params.decision,
        note: params.note,
        resolvedAt: Math.floor(Date.now() / 1000),
      };
      this.recentResolvedApprovals.unshift(resolved);
      this.emit({
        seq: ++this.seq,
        epoch: this.epoch,
        event: 'mobile.approval.changed',
        payload: {
          action: 'resolved',
          approval: resolved,
          pendingCount: this.pendingApprovals.length,
        },
      });
    }
    return { ok: true, approvalId: params.approvalId };
  }

  async getCockpitOverview(): Promise<MobileCockpitOverviewResult> {
    return {
      missions: [...this.missions],
      assistants: [...this.assistants],
      bgJobs: [...this.bgJobs],
      workers: [...this.workers],
      alerts: [...this.alerts],
      updatedAt: Math.floor(Date.now() / 1000),
    };
  }

  async getJobDetail(params: MobileJobDetailParams): Promise<MobileJobDetailResult> {
    const key = `${params.kind}:${params.id}`;
    const list = params.kind === 'bg_job' ? this.bgJobs : this.workers;
    const job = list.find((j) => j.id === params.id);
    const lines = this.jobLogs[key] ?? ['[demo] No log output yet.'];
    const tail = params.tailLines ? lines.slice(-params.tailLines) : lines;
    return {
      id: params.id,
      kind: params.kind,
      title: job?.title ?? params.id,
      status: job?.status ?? 'unknown',
      exitCode: job?.exitCode,
      logTail: [...tail],
      updatedAt: Math.floor(Date.now() / 1000),
    };
  }

  async jobAction(params: MobileJobActionParams): Promise<MobileJobActionResult> {
    const key = `${params.kind}:${params.id}`;
    const list = params.kind === 'bg_job' ? this.bgJobs : this.workers;
    const job = list.find((j) => j.id === params.id);
    if (job) {
      if (params.action === 'cancel' || params.action === 'stop') {
        job.status = 'cancelled';
        this.jobLogs[key] = [
          ...(this.jobLogs[key] ?? []),
          `[${new Date().toTimeString().slice(0, 8)}] Stopped by mobile operator.`,
        ];
      } else if (params.action === 'dismiss') {
        const idx = list.indexOf(job);
        if (idx !== -1) list.splice(idx, 1);
      } else if (params.action === 'send' && params.message) {
        this.jobLogs[key] = [
          ...(this.jobLogs[key] ?? []),
          `[operator -> worker] ${params.message}`,
          '[worker] Acknowledged follow-up instruction.',
        ];
      }
      job.updatedAt = Math.floor(Date.now() / 1000);
    }

    this.emit({
      seq: ++this.seq,
      epoch: this.epoch,
      event: 'mobile.cockpit.updated',
      payload: { reason: `job_${params.action}`, updatedAt: Math.floor(Date.now() / 1000) },
    });
    return { ok: true };
  }

  async dismissAlert(params: MobileAlertDismissParams): Promise<MobileAlertDismissResult> {
    if (params.dismissAll) {
      this.alerts = [];
    } else if (params.alertId) {
      this.alerts = this.alerts.filter((a) => a.alertId !== params.alertId);
    }
    if (params.runPatrol && this.alerts.length === 0) {
      this.alerts.push({
        alertId: `alert_patrol_${Date.now()}`,
        kind: 'patrol_ok',
        severity: 'info',
        title: 'Chief 巡检完成',
        message: '无文件写冲突，无卡死 Worker，一切正常。',
        createdAt: Math.floor(Date.now() / 1000),
      });
    }
    this.emit({
      seq: ++this.seq,
      epoch: this.epoch,
      event: 'mobile.cockpit.updated',
      payload: { reason: 'alert_dismiss', updatedAt: Math.floor(Date.now() / 1000) },
    });
    return { ok: true };
  }
}
