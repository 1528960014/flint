// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SceneChromeProvider } from '@/app/components/SceneTopBar/SceneChrome';
import SceneTopBar from '@/app/components/SceneTopBar/SceneTopBar';
import {
  WorkspaceContext,
  type WorkspaceContextValue,
} from '@/infrastructure/contexts/WorkspaceContext';
import type { CollabRoomApiClient } from '@/infrastructure/api/service-api/CollabRoomAPI';
import { CollabRoomWorkspace } from './CollabRoomWorkspace';
import type {
  CollabDotProgressEvent,
  CollabRoomDetailResponse,
  CollabRoomSummary,
  CollabTimelineItem,
  DotBridgeStatus,
  DotEndpointView,
  DotPromptTemplate,
  MountedAgentInfo,
} from './types';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mocks.t }),
  initReactI18next: { type: '3rdParty', init: vi.fn() },
}));

function makeSummary(overrides?: Partial<CollabRoomSummary>): CollabRoomSummary {
  return {
    roomId: 'rm_phase1_001',
    name: 'Core Engine Room',
    description: 'Encrypted collaboration room',
    projectSlug: 'flint',
    currentEpoch: 1,
    status: 'active',
    relayUrls: ['wss://relay.example.com/v2/room'],
    gitCollab: {
      remoteName: 'origin',
      branchPrefix: 'collab/rm_phase1',
      defaultBranch: 'main',
      branches: [],
    },
    memberCount: 2,
    localDeviceId: 'dev_alice',
    createdAt: 1797000000,
    updatedAt: 1797000100,
    ...overrides,
  };
}

function makeDetail(
  roomId = 'rm_phase1_001',
  name = 'Core Engine Room',
  timeline: CollabTimelineItem[] = [],
): CollabRoomDetailResponse {
  return {
    summary: makeSummary({ roomId, name }),
    members: [
      {
        deviceId: 'dev_alice',
        principalId: 'dev_alice',
        x25519Pub: 'x_alice',
        displayName: 'Alice',
        role: 'owner',
        active: true,
        joinedEpoch: 1,
        mountedAgents: [
          {
            roomAgentId: 'dev_alic:arch-1',
            principalId: 'dev_alice',
            assistantId: 'arch-1',
            displayName: 'ArchBot',
            engineType: 'standard',
            roleTags: ['review'],
            accessTier: 'read_only',
            offlineAccessTier: 'observe',
            status: 'idle',
            priority: 100,
            allowProjectMemoryRead: false,
          },
        ],
      },
      {
        deviceId: 'dev_bob',
        principalId: 'dev_bob',
        x25519Pub: 'x_bob',
        displayName: 'Bob',
        role: 'member',
        active: true,
        joinedEpoch: 1,
        mountedAgents: [],
      },
    ],
    topics: [
      { threadId: 'design', messageCount: 2, latestHlc: '1797000000002:0000:alice', latestEventId: 'evt_2' },
    ],
    timeline,
    syncVector: { cursors: {} },
    connection: {
      roomId,
      connected: true,
      relayUrl: 'wss://relay.example.com/v2/room',
      onlinePeers: [
        { deviceId: 'dev_alice', online: true },
        { deviceId: 'dev_bob', online: false },
      ],
      lastError: null,
    },
  };
}

function createMockApi(initialRooms: CollabRoomSummary[] = [makeSummary()]): {
  client: CollabRoomApiClient;
  timelinesByRoom: Record<string, CollabTimelineItem[]>;
  dotEndpoints: DotEndpointView[];
  mountedByRoom: Record<string, MountedAgentInfo[]>;
  emitDotProgress: (evt: CollabDotProgressEvent) => void;
} {
  const timelinesByRoom: Record<string, CollabTimelineItem[]> = {};
  const rooms: CollabRoomSummary[] = [...initialRooms];
  const mountedByRoom: Record<string, MountedAgentInfo[]> = {};
  const dotEndpoints: DotEndpointView[] = [];
  let bridgeStatus: DotBridgeStatus = {
    running: false,
    bindHost: '127.0.0.1',
    bindPort: 18793,
    configuredPort: 18793,
    autoStart: false,
    publicBaseUrl: 'https://dot-bridge.example.com',
    localBaseUrl: 'http://127.0.0.1:18793',
    endpointsCount: 0,
    activeSubscriptionsCount: 0,
    expiringSoonCount: 0,
    expiredSubscriptionsCount: 0,
    lastError: null,
  };
  const dotProgressListeners = new Set<(evt: CollabDotProgressEvent) => void>();

  const client: CollabRoomApiClient = {
    listRooms: vi.fn(async () => [...rooms]),
    getRoom: vi.fn(async ({ roomId }) => {
      const found = rooms.find(r => r.roomId === roomId);
      const detail = makeDetail(roomId, found?.name ?? roomId, [...(timelinesByRoom[roomId] ?? [])]);
      const extraMounted = mountedByRoom[roomId] ?? [];
      if (extraMounted.length > 0) {
        const merged = [...detail.members[0].mountedAgents];
        for (const ag of extraMounted) {
          const idx = merged.findIndex(m => m.roomAgentId === ag.roomAgentId);
          if (idx >= 0) merged[idx] = ag;
          else merged.push(ag);
        }
        detail.members[0].mountedAgents = merged;
      }
      return detail;
    }),
    createRoom: vi.fn(async params => {
      const created = makeSummary({
        roomId: 'rm_created_002',
        name: params.name,
        relayUrls: params.relayUrls ?? [],
      });
      rooms.unshift(created);
      return created;
    }),
    createInvite: vi.fn(async ({ roomId }) => ({
      roomId,
      inviteUri: `flint-collab:v1:invite_for_${roomId}`,
      expiresAt: 1798000000,
    })),
    joinRoom: vi.fn(async params => {
      const joined = makeSummary({
        roomId: 'rm_joined_003',
        name: `Joined (${params.displayName})`,
      });
      rooms.unshift(joined);
      return joined;
    }),
    leaveRoom: vi.fn(async () => makeSummary({ status: 'left' })),
    sendMessage: vi.fn(async params => {
      const list = (timelinesByRoom[params.roomId] ??= []);
      const userItem: CollabTimelineItem = {
        eventId: `evt_u_${list.length + 1}`,
        roomId: params.roomId,
        epoch: 1,
        senderDeviceId: 'dev_alice',
        senderSeq: list.length + 1,
        hlc: '1797000000001:0000:alice',
        kind: 'chat.message',
        schemaVersion: 1,
        degraded: false,
        receivedAt: 1797000100,
        payload: {
          schemaVersion: 1,
          kind: 'chat.message',
          data: {
            bodyMarkdown: params.bodyMarkdown,
            mentions: params.mentions ?? [],
            senderRole: 'human',
            senderDisplayName: 'Alice',
          },
        },
      };
      list.push(userItem);
      return userItem;
    }),
    mountAgent: vi.fn(async params => {
      const roomAgentId = `dev_alic:${params.assistantId}`;
      const list = (mountedByRoom[params.roomId] ??= []);
      const next: MountedAgentInfo = {
        roomAgentId,
        principalId: 'dev_alice',
        assistantId: params.assistantId,
        displayName: params.displayName,
        engineType: params.engineType ?? 'standard',
        roleTags: params.roleTags ?? [],
        accessTier: params.accessTier ?? 'read_only',
        offlineAccessTier: params.offlineAccessTier ?? 'observe',
        status: 'idle',
        priority: 100,
        allowProjectMemoryRead: Boolean(params.allowProjectMemoryRead),
        rolePreset: params.rolePreset ?? null,
        endpointSlug: params.endpointSlug ?? null,
      };
      const idx = list.findIndex(a => a.roomAgentId === roomAgentId);
      if (idx >= 0) list[idx] = next;
      else list.push(next);
      return makeSummary({ roomId: params.roomId });
    }),
    updateAgentTier: vi.fn(async params => {
      const list = mountedByRoom[params.roomId] ?? [];
      const target = list.find(a => a.roomAgentId === params.roomAgentId);
      if (target) {
        target.accessTier = params.accessTier;
        if (params.offlineAccessTier) target.offlineAccessTier = params.offlineAccessTier;
      }
      return makeSummary({ roomId: params.roomId });
    }),
    connectRoom: vi.fn(async ({ roomId }) => ({
      roomId,
      connected: true,
      relayUrl: 'wss://relay.example.com/v2/room',
      onlinePeers: [],
      lastError: null,
    })),
    removeMember: vi.fn(async () => makeSummary()),
    getDotBridgeStatus: vi.fn(async () => ({
      ...bridgeStatus,
      endpointsCount: dotEndpoints.length,
    })),
    controlDotBridge: vi.fn(async params => {
      if (params.action === 'start' || params.action === 'restart') {
        bridgeStatus = {
          ...bridgeStatus,
          running: true,
          bindPort: params.port ?? bridgeStatus.bindPort,
          configuredPort: params.port ?? bridgeStatus.configuredPort,
          autoStart: params.autoStart ?? bridgeStatus.autoStart,
          publicBaseUrl:
            params.publicBaseUrl !== undefined
              ? params.publicBaseUrl || null
              : bridgeStatus.publicBaseUrl,
        };
      } else if (params.action === 'stop') {
        bridgeStatus = { ...bridgeStatus, running: false };
      } else if (params.action === 'configure') {
        bridgeStatus = {
          ...bridgeStatus,
          configuredPort: params.port ?? bridgeStatus.configuredPort,
          publicBaseUrl:
            params.publicBaseUrl !== undefined
              ? params.publicBaseUrl || null
              : bridgeStatus.publicBaseUrl,
        };
      }
      return { ...bridgeStatus, endpointsCount: dotEndpoints.length };
    }),
    listDotEndpoints: vi.fn(async () => [...dotEndpoints]),
    upsertDotEndpoint: vi.fn(async params => {
      const slug = params.endpointSlug.trim().toLowerCase();
      const existing = dotEndpoints.find(ep => ep.endpointSlug === slug);
      const saved: DotEndpointView = {
        endpointSlug: slug,
        displayName: params.displayName,
        rolePreset: params.rolePreset ?? existing?.rolePreset ?? 'general',
        workspaceHint: params.workspaceHint ?? existing?.workspaceHint ?? '',
        branchHint: params.branchHint ?? existing?.branchHint ?? '',
        maxHops: params.maxHops ?? existing?.maxHops ?? 6,
        bearerToken: existing?.bearerToken ?? `tok_${slug}_secret`,
        signingSecret: existing?.signingSecret ?? `sig_${slug}_secret`,
        enabled: params.enabled ?? true,
        updatedAt: 1797000200,
        localMcpUrl: `http://127.0.0.1:${bridgeStatus.bindPort}/dot/${slug}/mcp`,
        publicMcpUrl: bridgeStatus.publicBaseUrl
          ? `${bridgeStatus.publicBaseUrl}/dot/${slug}/mcp`
          : null,
        subscription: existing?.subscription ?? null,
      };
      const idx = dotEndpoints.findIndex(ep => ep.endpointSlug === slug);
      if (idx >= 0) dotEndpoints[idx] = saved;
      else dotEndpoints.push(saved);
      return saved;
    }),
    deleteDotEndpoint: vi.fn(async ({ endpointSlug }) => {
      const idx = dotEndpoints.findIndex(ep => ep.endpointSlug === endpointSlug);
      if (idx >= 0) dotEndpoints.splice(idx, 1);
      return { deleted: idx >= 0, endpointSlug };
    }),
    resetThreadHops: vi.fn(async ({ roomId, threadKey }) => ({
      roomId,
      threadKey: threadKey ?? 'main',
      hopCount: 0,
      lastHumanEventId: null,
      lastCountedEventId: null,
      tripped: false,
      updatedAt: 1797000300,
    })),
    getDotPromptTemplates: vi.fn(async (params): Promise<DotPromptTemplate[]> => {
      const role = params?.rolePreset ?? 'builder';
      return [
        {
          rolePreset: role,
          title: `Template (${role})`,
          summary: `Built-in ${role} instructions for ${params?.displayName ?? 'Dot'}`,
          recommendedSubagents: ['Explorer', 'Verifier'],
          instructionsMarkdown: `# Role: ${role}\nSlug: ${params?.endpointSlug ?? 'dot1'}`,
        },
      ];
    }),
    updatePlaybook: vi.fn(async ({ roomId, repoGuidePaths, sharedRulesMarkdown }) =>
      makeSummary({ roomId, playbook: { repoGuidePaths, sharedRulesMarkdown } }),
    ),
    itemOp: vi.fn(async ({ itemId, title, status, assignee, note }) => ({
      itemId: itemId ?? 'itm_new',
      title: title ?? 'Task',
      status: status ?? 'planned',
      assignee: assignee ?? null,
      notes: note ? [{ author: 'Alice', body: note, createdAt: 1797000400 }] : [],
      createdAt: 1797000400,
      updatedAt: 1797000400,
      lastEventId: 'evt_item_1',
    })),
    publishArtifact: vi.fn(async ({ threadId, summary }) => ({
      eventId: 'evt_art_1',
      threadId: threadId ?? null,
      senderDeviceId: 'dev_alice',
      senderAgentId: null,
      branch: 'flint-collab/rm-phase1-001/builder',
      commitSha: 'deadbeef123456',
      gitRemoteRef: null,
      diffStats: '1 file changed',
      summary,
      relativePaths: ['src/lib.rs'],
      createdAt: 1797000401,
    })),
    worktreeStatus: vi.fn(async ({ roomId }) => [
      {
        roomId,
        worktreeId: 'wt_primary',
        worktreePath: '/repo/.flint-worktrees/collab-rm-phase1-001-builder',
        branch: 'flint-collab/rm-phase1-001/builder',
        headSha: 'deadbeef123456',
        dirty: true,
        aheadCount: 2,
        repoRoot: '/repo',
      },
    ]),
    getArtifactDiff: vi.fn(async () => ({
      diffText: '+line',
      diffStats: '1 insertion',
      files: ['src/lib.rs'],
      truncated: false,
    })),
    checkoutArtifactWorktree: vi.fn(async ({ roomId }) => ({
      roomId,
      worktreeId: 'wt_review',
      worktreePath: '/repo/.flint-worktrees/collab-rm-phase1-001-review',
      branch: 'flint-collab/rm-phase1-001/review',
      headSha: 'deadbeef123456',
      dirty: false,
      aheadCount: 0,
      repoRoot: '/repo',
    })),
    handoffDispatch: vi.fn(async ({ targetAgentId, objective, summary }) => ({
      handoffId: 'ho_1',
      autopilotRunId: 'manual_1',
      hopIndex: 0,
      fromDeviceId: 'dev_alice',
      targetAgentId,
      objective,
      expectedAction: '',
      doneCriteria: [],
      artifactRefs: [],
      summary: summary ?? '',
      status: 'dispatched',
      ackNote: null,
      createdAt: 1797000402,
      updatedAt: 1797000402,
    })),
    autopilotControl: vi.fn(async ({ action }) => ({
      autopilotRunId: 'ap_1',
      status: action === 'pause' ? 'paused_for_human' : action === 'stop' ? 'stopped' : 'running',
      goal: null,
      maxHandoffHops: 6,
      currentHop: 0,
      stagnationCount: 0,
      pauseReason: null,
      updatedAt: 1797000403,
    })),
    onRoomUpdated: vi.fn(() => () => {}),
    onMessage: vi.fn(() => () => {}),
    onPresence: vi.fn(() => () => {}),
    onConnection: vi.fn(() => () => {}),
    onDotBridgeUpdated: vi.fn(() => () => {}),
    onDotProgress: vi.fn(cb => {
      dotProgressListeners.add(cb);
      return () => {
        dotProgressListeners.delete(cb);
      };
    }),
  };

  return {
    client,
    timelinesByRoom,
    dotEndpoints,
    mountedByRoom,
    emitDotProgress: evt => {
      for (const cb of dotProgressListeners) cb(evt);
    },
  };
}

function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('CollabRoomWorkspace (UI interaction tests)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage?.removeItem('flint.collabRoom.drafts.v1');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('renders room members, presence, invite generator, topic filter, and sends @Agent mention', async () => {
    const { client } = createMockApi();

    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });

    // Open the inspector drawer: raw identifiers (git prefix etc.) live there.
    await act(async () => {
      (container.querySelector('[data-testid="collab-inspector-toggle"]') as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain('Core Engine Room');
    expect(container.textContent).toContain('Alice');
    expect(container.textContent).toContain('Bob');
    expect(container.textContent).toContain('ArchBot');
    expect(container.textContent).toContain('collab/rm_phase1');

    // Topic filter chip triggers getRoom with threadId (P2-04).
    const topicBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('#design'),
    );
    expect(topicBtn).toBeTruthy();
    await act(async () => {
      topicBtn!.click();
    });
    expect(client.getRoom).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: 'rm_phase1_001', threadId: 'design' }),
    );

    // Topbar invite shortcut: opens the inspector drawer and generates the
    // token (which also copies it when a clipboard is available).
    const topbarInviteBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.getAttribute('title')?.includes('collabRoom.actions.generateInvite'),
    );
    await act(async () => {
      topbarInviteBtn!.click();
    });
    expect(container.querySelector('[data-testid="collab-inspector"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="collab-invite-uri"]')?.textContent).toContain(
      'flint-collab:v1:invite_for_rm_phase1_001',
    );

    // Select @ArchBot mention chip and send encrypted message.
    const mentionBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('@ArchBot'),
    );
    await act(async () => {
      mentionBtn!.click();
    });

    const composer = container.querySelector('textarea')!;
    await act(async () => {
      setNativeValue(composer, 'Please review the epoch key rotation');
    });

    const form = composer.closest('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: 'rm_phase1_001',
        threadId: 'design',
        bodyMarkdown: 'Please review the epoch key rotation',
        mentions: [
          expect.objectContaining({
            roomAgentId: 'dev_alic:arch-1',
          }),
        ],
      }),
    );
  });

  it('defaults offlineAccessTier independently to L0 observe when mounting an assistant (P1-13)', async () => {
    const { client } = createMockApi();
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });

    // The mount form collapses into an expandable inspector block; open the
    // drawer first, then the form.
    await act(async () => {
      (container.querySelector('[data-testid="collab-inspector-toggle"]') as HTMLButtonElement).click();
    });
    const mountExpand = container.querySelector(
      '[data-testid="collab-mount-expand"]',
    ) as HTMLButtonElement;
    expect(mountExpand).toBeTruthy();
    await act(async () => {
      mountExpand.click();
    });
    const mountBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('collabRoom.actions.mountAgent'),
    );
    expect(mountBtn).toBeTruthy();
    const mountForm = mountBtn!.closest('form')!;
    await act(async () => {
      mountForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(client.mountAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: 'rm_phase1_001',
        accessTier: 'read_only',
        offlineAccessTier: 'observe',
        allowProjectMemoryRead: false,
      }),
    );
  });

  it('isolates drafts, invites, and out-of-order async detail responses across room switches (P1-14)', async () => {
    const roomA = makeSummary({ roomId: 'rm_alpha', name: 'Room Alpha' });
    const roomB = makeSummary({ roomId: 'rm_beta', name: 'Room Beta' });
    const { client } = createMockApi([roomA, roomB]);

    let resolveLateInviteA!: (val: { roomId: string; inviteUri: string; expiresAt: number }) => void;
    let resolveLateDetailA!: (val: CollabRoomDetailResponse) => void;
    let detailCallCount = 0;

    client.getRoom = vi.fn(({ roomId }) => {
      detailCallCount += 1;
      if (roomId === 'rm_alpha' && detailCallCount > 2) {
        return new Promise<CollabRoomDetailResponse>(res => {
          resolveLateDetailA = res;
        });
      }
      return Promise.resolve(makeDetail(roomId, roomId === 'rm_alpha' ? 'Room Alpha' : 'Room Beta'));
    });

    client.createInvite = vi.fn(({ roomId }) => {
      if (roomId === 'rm_alpha') {
        return new Promise(res => {
          resolveLateInviteA = res;
        });
      }
      return Promise.resolve({
        roomId,
        inviteUri: `flint-collab:v1:invite_for_${roomId}`,
        expiresAt: 1798000000,
      });
    });

    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });

    // Type a draft in Room Alpha and start generating an invite for Room Alpha.
    const composerA = container.querySelector('textarea')!;
    await act(async () => {
      setNativeValue(composerA, 'Secret draft ONLY for Room Alpha');
    });
    const genBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.getAttribute('title')?.includes('collabRoom.actions.generateInvite'),
    )!;
    await act(async () => {
      genBtn.click();
    });

    // Switch immediately to Room Beta BEFORE Room Alpha's invite resolves!
    const roomBBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('Room Beta'),
    )!;
    await act(async () => {
      roomBBtn.click();
    });

    // Room Beta's composer MUST be empty (Alpha's draft did NOT leak into Beta)!
    const composerB = container.querySelector('textarea')!;
    expect(composerB.value).toBe('');

    // Now Room Alpha's late invite resolves -> MUST NOT appear in Room Beta!
    await act(async () => {
      resolveLateInviteA({
        roomId: 'rm_alpha',
        inviteUri: 'flint-collab:v1:LEAKED_ALPHA_INVITE',
        expiresAt: 1798000000,
      });
    });
    expect(container.querySelector('[data-testid="collab-invite-uri"]')).toBeNull();
    expect(container.textContent).not.toContain('LEAKED_ALPHA_INVITE');

    // Switch back to Room Alpha -> draft was preserved per-room!
    const roomABtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('Room Alpha'),
    )!;
    await act(async () => {
      roomABtn.click();
    });
    // Switch back to Beta while Alpha's slow detail is still pending, then resolve Alpha late.
    await act(async () => {
      roomBBtn.click();
    });
    await act(async () => {
      resolveLateDetailA(makeDetail('rm_alpha', 'Room Alpha'));
    });
    // Center pane heading MUST STILL be Room Beta, NEVER overwritten by late Room Alpha detail!
    const centerHeading = container.querySelector(
      '.collab-room__topbar .collab-room-chrome__room-name',
    )?.textContent;
    expect(centerHeading).toBe('Room Beta');
  });

  it('supports joining a room via invite token', async () => {
    const { client } = createMockApi();

    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });

    const joinToggle = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('collabRoom.actions.joinRoom'),
    );
    await act(async () => {
      joinToggle!.click();
    });

    // The join flow now renders inside the OverlayLayer modal (portal host in
    // document.body), so query there instead of the local container.
    const inviteInput = document.body.querySelector(
      'input[aria-label="collabRoom.forms.inviteUriLabel"]',
    ) as HTMLInputElement;
    const nameInput = document.body.querySelector(
      'input[aria-label="collabRoom.forms.displayNameLabel"]',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeValue(inviteInput, 'flint-collab:v1:testtoken123');
      setNativeValue(nameInput, 'Bob');
    });

    const joinForm = inviteInput.closest('form')!;
    await act(async () => {
      joinForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(client.joinRoom).toHaveBeenCalledWith({
      inviteUri: 'flint-collab:v1:testtoken123',
      displayName: 'Bob',
    });
  });

  it('prevents Room A late async completion from cancelling Room B in-flight fetch or clobbering new drafts (P1-R11)', async () => {
    const roomA = makeSummary({ roomId: 'rm_alpha', name: 'Room Alpha' });
    const roomB = makeSummary({ roomId: 'rm_beta', name: 'Room Beta' });
    const { client } = createMockApi([roomA, roomB]);

    let resolveMountA!: (val: CollabRoomSummary) => void;
    let resolveDetailB!: (val: CollabRoomDetailResponse) => void;
    let resolveSendA!: (val: CollabTimelineItem) => void;

    client.mountAgent = vi.fn(({ roomId }) => {
      if (roomId === 'rm_alpha') {
        return new Promise<CollabRoomSummary>(res => {
          resolveMountA = res;
        });
      }
      return Promise.resolve(roomB);
    });

    client.getRoom = vi.fn(({ roomId }) => {
      if (roomId === 'rm_beta') {
        return new Promise<CollabRoomDetailResponse>(res => {
          resolveDetailB = res;
        });
      }
      return Promise.resolve(makeDetail('rm_alpha', 'Room Alpha'));
    });

    client.sendMessage = vi.fn(params => {
      if (params.roomId === 'rm_alpha') {
        return new Promise<CollabTimelineItem>(res => {
          resolveSendA = res;
        });
      }
      return Promise.resolve({
        eventId: 'evt_b_1',
        roomId: params.roomId,
        epoch: 1,
        senderDeviceId: 'dev_alice',
        senderSeq: 1,
        hlc: '1797000000001:0000:alice',
        kind: 'chat.message',
        schemaVersion: 1,
        degraded: false,
        receivedAt: 1797000100,
        payload: {
          schemaVersion: 1,
          kind: 'chat.message',
          data: { bodyMarkdown: params.bodyMarkdown, mentions: [], senderRole: 'human' },
        },
      });
    });

    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });

    // 1. Start mounting an agent in Room A (remains in-flight), type displayName in A's mount form.
    await act(async () => {
      (container.querySelector('[data-testid="collab-inspector-toggle"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="collab-mount-expand"]') as HTMLButtonElement).click();
    });
    const agentNameInputA = container.querySelector(
      'input[aria-label="collabRoom.forms.agentNameLabel"]',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeValue(agentNameInputA, 'AlphaBot');
    });
    const mountBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('collabRoom.actions.mountAgent'),
    )!;
    await act(async () => {
      mountBtn.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    // 2. Switch to Room B -> Room B detail fetch starts (remains in-flight).
    const roomBBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('Room Beta'),
    )!;
    await act(async () => {
      roomBBtn.click();
    });

    // 3. Room A's mountAgent finishes WHILE Room B's getRoom is STILL in-flight!
    await act(async () => {
      resolveMountA(roomA);
    });

    // 4. Now Room B's getRoom resolves -> MUST NOT have been invalidated by Room A!
    await act(async () => {
      resolveDetailB(makeDetail('rm_beta', 'Room Beta'));
    });
    expect(
      container.querySelector('.collab-room__topbar .collab-room-chrome__room-name')?.textContent,
    ).toBe('Room Beta');

    // 5. Switch back to Room A, send message 1, and immediately type message 2 while send 1 is in-flight.
    const roomABtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('Room Alpha'),
    )!;
    await act(async () => {
      roomABtn.click();
    });
    const composerA = container.querySelector('textarea')!;
    await act(async () => {
      setNativeValue(composerA, 'First message in flight');
    });
    await act(async () => {
      composerA.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    // Edit composer with new draft while send 1 is still pending.
    await act(async () => {
      setNativeValue(composerA, 'New draft edited during send');
    });
    // Resolve send 1 -> MUST NOT wipe the newly edited draft!
    await act(async () => {
      resolveSendA({
        eventId: 'evt_a_1',
        roomId: 'rm_alpha',
        epoch: 1,
        senderDeviceId: 'dev_alice',
        senderSeq: 1,
        hlc: '1797000000001:0000:alice',
        kind: 'chat.message',
        schemaVersion: 1,
        degraded: false,
        receivedAt: 1797000100,
        payload: {
          schemaVersion: 1,
          kind: 'chat.message',
          data: { bodyMarkdown: 'First message in flight', mentions: [], senderRole: 'human' },
        },
      });
    });
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe(
      'New draft edited during send',
    );
  });
});

const MINUTE_MS = 60_000;

interface ChatItemOptions {
  senderDeviceId?: string;
  senderRole?: 'human' | 'agent' | 'system';
  senderAgentId?: string | null;
  replyToEventId?: string | null;
  receivedAt?: number;
}

function chatTimelineItem(eventId: string, bodyMarkdown: string, opts: ChatItemOptions = {}): CollabTimelineItem {
  return {
    eventId,
    roomId: 'rm_phase1_001',
    epoch: 1,
    senderDeviceId: opts.senderDeviceId ?? 'dev_bob',
    senderSeq: 1,
    hlc: '1797000000001:0000:bob',
    kind: 'chat.message',
    schemaVersion: 1,
    degraded: false,
    receivedAt: opts.receivedAt ?? Date.now(),
    payload: {
      schemaVersion: 1,
      kind: 'chat.message',
      data: {
        bodyMarkdown,
        mentions: [],
        senderRole: opts.senderRole ?? 'human',
        senderAgentId: opts.senderAgentId ?? null,
        replyToEventId: opts.replyToEventId ?? null,
      },
    },
  };
}

describe('CollabRoomWorkspace (message lane upgrades)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("renders real Markdown bodies through the shared MarkdownRenderer", async () => {
    const { client, timelinesByRoom } = createMockApi();
    timelinesByRoom['rm_phase1_001'] = [
      chatTimelineItem("evt_md_1", "**Bold** and `inline`\n\n- first item\n- second item"),
    ];
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    await vi.waitFor(() => {
      const body = container.querySelector("[data-testid=\"collab-message-body\"]");
      expect(body?.querySelector("strong")?.textContent).toBe("Bold");
      expect(body?.querySelector("code")?.textContent).toBe("inline");
      expect(body?.querySelectorAll("li").length).toBe(2);
    });
  });

  it("merges same-sender consecutive messages and inserts cross-day dividers", async () => {
    const { client, timelinesByRoom } = createMockApi();
    const now = Date.now();
    const yesterdayMorning = now - 26 * 60 * MINUTE_MS;
    timelinesByRoom['rm_phase1_001'] = [
      chatTimelineItem("evt_alice_1", "good morning", { senderDeviceId: "dev_alice", receivedAt: yesterdayMorning }),
      chatTimelineItem("evt_alice_2", "still on the same thread", { senderDeviceId: "dev_alice", receivedAt: yesterdayMorning + 30_000 }),
      chatTimelineItem("evt_bob_1", "fresh message today", { senderDeviceId: "dev_bob", receivedAt: now }),
    ];
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    expect(container.querySelectorAll("[data-testid=\"collab-day-divider\"]").length).toBe(2);
    expect(container.querySelectorAll(".collab-room__message-row--merged").length).toBe(1);
    expect(container.querySelectorAll(".collab-room__avatar--ghost").length).toBe(1);
    // The merged row keeps its body but hides the repeated author head.
    const mergedRow = container.querySelector(".collab-room__message-row--merged");
    expect(mergedRow?.querySelector(".collab-room__message-author")).toBeNull();
    expect(mergedRow?.textContent).toContain("still on the same thread");
  });

  it("threads the real replyToEventId through sendMessage with a live banner", async () => {
    const { client, timelinesByRoom } = createMockApi();
    timelinesByRoom['rm_phase1_001'] = [
      chatTimelineItem("evt_bob_1", "please check the epoch rotation"),
    ];
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    const replyBtn = container.querySelector("[data-testid=\"collab-message-reply\"]") as HTMLButtonElement;
    expect(replyBtn).toBeTruthy();
    await act(async () => {
      replyBtn.click();
    });
    const banner = container.querySelector("[data-testid=\"collab-composer-reply-banner\"]");
    expect(banner?.textContent).toContain("Bob");
    const composer = container.querySelector("textarea")!;
    await act(async () => {
      setNativeValue(composer, "on it");
    });
    await act(async () => {
      composer.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: 'rm_phase1_001',
        bodyMarkdown: "on it",
        replyToEventId: "evt_bob_1",
      }),
    );
  });

  it("cancels the reply banner without leaking it into the next send", async () => {
    const { client, timelinesByRoom } = createMockApi();
    timelinesByRoom['rm_phase1_001'] = [
      chatTimelineItem("evt_bob_1", "context"),
    ];
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    await act(async () => {
      (container.querySelector("[data-testid=\"collab-message-reply\"]") as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector("[data-testid=\"collab-composer-cancel-reply\"]") as HTMLButtonElement).click();
    });
    expect(container.querySelector("[data-testid=\"collab-composer-reply-banner\"]")).toBeNull();
    const composer = container.querySelector("textarea")!;
    await act(async () => {
      setNativeValue(composer, "standalone message");
    });
    await act(async () => {
      composer.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ bodyMarkdown: "standalone message", replyToEventId: undefined }),
    );
  });

  it("jumps to and highlights the quoted message when a reply preview is clicked", async () => {
    const { client, timelinesByRoom } = createMockApi();
    timelinesByRoom['rm_phase1_001'] = [
      chatTimelineItem("evt_bob_1", "the original note"),
      chatTimelineItem("evt_alice_9", "see above", { senderDeviceId: "dev_alice", replyToEventId: "evt_bob_1" }),
    ];
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    const quote = container.querySelector("[data-testid=\"collab-reply-quote\"]") as HTMLButtonElement;
    expect(quote?.textContent).toContain("Bob");
    await act(async () => {
      quote.click();
    });
    const targetRow = container.querySelector("[data-event-id=\"evt_bob_1\"]");
    expect(targetRow?.classList.contains("collab-room__message-row--highlighted")).toBe(true);
  });

  it("sends on plain Enter but keeps Shift+Enter and IME-confirmed Enter local", async () => {
    const { client } = createMockApi();
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    const composer = container.querySelector("textarea")!;
    await act(async () => {
      setNativeValue(composer, "first line");
    });
    await act(async () => {
      composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(client.sendMessage).toHaveBeenCalledTimes(1);

    // Shift+Enter must never submit.
    await act(async () => {
      composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(client.sendMessage).toHaveBeenCalledTimes(1);

    // IME candidate confirmation (isComposing Enter) must never submit.
    const imeEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(imeEnter, "isComposing", { value: true });
    await act(async () => {
      composer.dispatchEvent(imeEnter);
    });
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("picks a mention from the @ popup via mouse and syncs it into mentions", async () => {
    const { client } = createMockApi();
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    const composer = container.querySelector("textarea")!;
    await act(async () => {
      setNativeValue(composer, "@");
    });
    const popup = container.querySelector("[data-testid=\"collab-mention-popup\"]");
    expect(popup).toBeTruthy();
    const option = container.querySelector("[data-testid=\"collab-mention-option\"]") as HTMLElement;
    expect(option?.textContent).toContain("@ArchBot");
    await act(async () => {
      option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("@ArchBot ");
    expect(container.querySelector("[data-testid=\"collab-mention-popup\"]")).toBeNull();
    await act(async () => {
      composer.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        bodyMarkdown: "@ArchBot",
        mentions: [expect.objectContaining({ roomAgentId: "dev_alic:arch-1" })],
      }),
    );
  });

  it("accepts the @ popup with keyboard (ArrowDown + Enter) without sending", async () => {
    const { client } = createMockApi();
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    const composer = container.querySelector("textarea")!;
    await act(async () => {
      setNativeValue(composer, "@Ar");
    });
    expect(container.querySelector("[data-testid=\"collab-mention-popup\"]")).toBeTruthy();
    await act(async () => {
      composer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    await act(async () => {
      composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("@ArchBot ");
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it("hides the agent thinking indicator while every assistant is idle", async () => {
    const { client } = createMockApi();
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    expect(container.querySelector("[data-testid=\"collab-agent-thinking\"]")).toBeNull();
  });

  it("shows the agent thinking indicator while an assistant is busy", async () => {
    const { client } = createMockApi();
    client.getRoom = vi.fn(async ({ roomId }) => {
      const detail = makeDetail(roomId, "Core Engine Room", []);
      detail.members[0].mountedAgents[0].status = 'busy';
      return detail;
    });
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    expect(container.querySelector("[data-testid=\"collab-agent-thinking\"]")).toBeTruthy();
  });

  it("renders Dot message heads with clean middot separators, normalized epoch-second dates, and no self badge for local agents", async () => {
    const { client, timelinesByRoom } = createMockApi();
    const dotAgent: MountedAgentInfo = {
      roomAgentId: 'dev_alic:dot1',
      principalId: 'dev_alice',
      assistantId: 'dot1',
      displayName: 'Dot-1 (Builder)',
      engineType: 'dot_webhook',
      roleTags: ['builder', 'dot'],
      accessTier: 'read_only',
      offlineAccessTier: 'observe',
      status: 'idle',
      priority: 100,
      allowProjectMemoryRead: false,
    };
    const epochSec = 1_797_453_900;
    timelinesByRoom['rm_phase1_001'] = [
      chatTimelineItem('evt_human_1', 'please check', {
        senderDeviceId: 'dev_alice',
        senderRole: 'human',
        receivedAt: epochSec,
      }),
      chatTimelineItem('evt_dot_1', 'all green', {
        senderDeviceId: 'dev_alice',
        senderRole: 'agent',
        senderAgentId: 'dev_alic:dot1',
        receivedAt: epochSec + 10,
      }),
    ];
    client.getRoom = vi.fn(async ({ roomId }) => {
      const detail = makeDetail(roomId, 'Core Engine Room', timelinesByRoom[roomId] ?? []);
      detail.members[0].mountedAgents.push(dotAgent);
      return detail;
    });
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });

    const humanRow = container.querySelector('[data-event-id="evt_human_1"]');
    expect(humanRow?.querySelector('.collab-room__message-self-badge')?.textContent).toBe(
      'collabRoom.message.selfBadge',
    );
    expect(humanRow?.classList.contains('collab-room__message-row--self')).toBe(true);

    const dotRow = container.querySelector('[data-event-id="evt_dot_1"]');
    const dotHead = dotRow?.querySelector('.collab-room__message-head');
    expect(dotRow?.querySelector('.collab-room__message-self-badge')).toBeNull();
    expect(dotRow?.classList.contains('collab-room__message-row--self')).toBe(false);
    expect(dotRow?.classList.contains('collab-room__message-row--dot')).toBe(true);
    expect(dotRow?.getAttribute('data-agent-engine')).toBe('dot_webhook');
    expect(dotHead?.textContent).not.toContain('\\u00b7');
    expect(dotHead?.textContent).not.toContain('dot_webhook');
    expect(dotHead?.textContent).toContain('collabRoom.dot.externalBadge');
    expect(dotHead?.textContent).toContain('collabRoom.dot.roles.builder');

    const divider = container.querySelector('[data-testid="collab-day-divider"]');
    expect(divider?.textContent).not.toContain('1970');
  });
});

describe('CollabRoomWorkspace (lane B: chrome, drawer, modal, assistant picker)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage?.removeItem('flint.collabRoom.drafts.v1');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    document.querySelectorAll('[data-openbitfun-overlay-host="true"]').forEach(node => node.remove());
  });

  it('keeps the inspector drawer closed by default and toggles it from the topbar', async () => {
    const { client } = createMockApi();
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });

    expect(container.querySelector('[data-testid="collab-inspector"]')).toBeNull();

    const toggle = container.querySelector(
      '[data-testid="collab-inspector-toggle"]',
    ) as HTMLButtonElement;
    await act(async () => {
      toggle.click();
    });
    expect(container.querySelector('[data-testid="collab-inspector"]')).toBeTruthy();
    // Raw identifiers stay inside the collapsed details block, not on the face.
    expect(container.textContent).toContain('rm_phase1_001');
    expect(container.textContent).toContain('collabRoom.inspector.detailsSummary');

    const close = container.querySelector(
      '[data-testid="collab-inspector-close"]',
    ) as HTMLButtonElement;
    await act(async () => {
      close.click();
    });
    expect(container.querySelector('[data-testid="collab-inspector"]')).toBeNull();
  });

  it('hoists the single-track topbar into the shared SceneTopBar when hosted', async () => {
    const { client } = createMockApi();
    await act(async () => {
      root.render(
        <SceneChromeProvider activeSceneId="collab-room">
          <SceneTopBar mainSceneId="collab-room" />
          <CollabRoomWorkspace api={client} />
        </SceneChromeProvider>,
      );
    });

    // The chrome contribution renders inside the SceneTopBar, not locally.
    expect(container.querySelector('.collab-room__topbar')).toBeNull();
    const shellTopBar = document.querySelector('.openbitfun-scene-top-bar');
    expect(shellTopBar?.textContent).toContain('Core Engine Room');
    expect(shellTopBar?.textContent).toContain('collabRoom.chrome.onlineCount');
    const hostedToggle = document.querySelector(
      '.openbitfun-scene-top-bar [data-testid="collab-inspector-toggle"]',
    ) as HTMLButtonElement;
    expect(hostedToggle).toBeTruthy();
    await act(async () => {
      hostedToggle.click();
    });
    expect(container.querySelector('[data-testid="collab-inspector"]')).toBeTruthy();
  });

  it('opens the create-room flow as a Portal modal in overlay-host and closes on Escape', async () => {
    const { client } = createMockApi();
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });

    const createBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('collabRoom.actions.createRoom'),
    )!;
    await act(async () => {
      createBtn.click();
    });
    const modal = document.querySelector('[data-testid="collab-room-modal"]');
    expect(modal).toBeTruthy();
    expect(modal?.closest('[data-openbitfun-overlay-host="true"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="collab-room-modal"]')).toBeNull();
    expect(
      document.querySelector('input[aria-label="collabRoom.forms.roomNameLabel"]'),
    ).toBeTruthy();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[data-testid="collab-room-modal"]')).toBeNull();
  });

  it('fills the mount form from the real local assistant list via the DS Select', async () => {
    const { client } = createMockApi();
    const workspaceValue = {
      allAssistantWorkspacesList: [
        {
          id: 'ws_potato',
          assistantId: 'assistant-potato',
          name: 'Poteto fallback name',
          workspaceKind: 'assistant',
          identity: { name: 'Poteto' },
        },
        {
          id: 'ws_generic',
          assistantId: null,
          name: 'Generic',
          workspaceKind: 'assistant',
        },
        {
          id: 'ws_project',
          name: 'ProjectRepo',
          workspaceKind: 'normal',
        },
      ],
    } as unknown as WorkspaceContextValue;

    await act(async () => {
      root.render(
        <WorkspaceContext.Provider value={workspaceValue}>
          <CollabRoomWorkspace api={client} />
        </WorkspaceContext.Provider>,
      );
    });
    await act(async () => {
      (container.querySelector('[data-testid="collab-inspector-toggle"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="collab-mount-expand"]') as HTMLButtonElement).click();
    });

    const picker = container.querySelector(
      'select[aria-label="collabRoom.forms.assistantPickerLabel"]',
    ) as HTMLSelectElement;
    expect(picker).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(
        picker,
        'assistant-potato',
      );
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Picking an assistant auto-fills the default display name.
    const nameInput = container.querySelector(
      'input[aria-label="collabRoom.forms.agentNameLabel"]',
    ) as HTMLInputElement;
    expect(nameInput.value).toBe('Poteto');

    const mountBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('collabRoom.actions.mountAgent'),
    )!;
    await act(async () => {
      mountBtn.closest('form')!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(client.mountAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: 'rm_phase1_001',
        assistantId: 'assistant-potato',
        displayName: 'Poteto',
      }),
    );
  });

  it('falls back to the raw assistant-id input when no workspace context exists', async () => {
    const { client } = createMockApi();
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    await act(async () => {
      (container.querySelector('[data-testid="collab-inspector-toggle"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="collab-mount-expand"]') as HTMLButtonElement).click();
    });

    expect(
      container.querySelector('select[aria-label="collabRoom.forms.assistantPickerLabel"]'),
    ).toBeNull();
    const idInput = container.querySelector(
      'input[aria-label="collabRoom.forms.assistantIdLabel"]',
    ) as HTMLInputElement;
    expect(idInput).toBeTruthy();
    await act(async () => {
      setNativeValue(idInput, 'assistant-manual-x');
    });
    const mountBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('collabRoom.actions.mountAgent'),
    )!;
    await act(async () => {
      mountBtn.closest('form')!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(client.mountAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        assistantId: 'assistant-manual-x',
      }),
    );
  });
});

describe('CollabRoomWorkspace (native Dot Webhook bridge & multi-Dot UI)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage?.removeItem('flint.collabRoom.drafts.v1');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    document.querySelectorAll('[data-openbitfun-overlay-host="true"]').forEach(node => node.remove());
  });

  it('toggles Dot Bridge HTTP service and creates/edits/deletes multiple Dot endpoints via OverlayLayer', async () => {
    const { client, dotEndpoints } = createMockApi();
    dotEndpoints.push({
      endpointSlug: 'dot1',
      displayName: 'Dot-1',
      rolePreset: 'builder',
      workspaceHint: 'ws-builder',
      branchHint: 'collab/dot-builder',
      maxHops: 6,
      bearerToken: 'tok_dot1',
      signingSecret: 'sig_dot1',
      enabled: true,
      updatedAt: 1797000100,
      localMcpUrl: 'http://127.0.0.1:18793/dot/dot1/mcp',
      publicMcpUrl: 'https://dot-bridge.example.com/dot/dot1/mcp',
      subscription: {
        endpointSlug: 'dot1',
        eventType: 'collab_room.mentioned',
        callbackUrl: 'https://cb.example.com/1',
        subscriptionId: 'sub_1',
        refreshBefore: 1797003600,
        status: 'active',
        liveness: 'expiring_soon',
        secondsUntilRefresh: 300,
        updatedAt: 1797000100,
      },
    });

    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    await act(async () => {
      (container.querySelector('[data-testid="collab-inspector-toggle"]') as HTMLButtonElement).click();
    });

    // Bridge status bar shows port and expiring-soon subscription pill.
    expect(container.querySelector('[data-testid="collab-dot-bridge-status"]')?.textContent).toContain(
      '127.0.0.1:18793',
    );
    expect(container.querySelector('[data-testid="dot-sub-status-dot1"]')?.textContent).toContain(
      'collabRoom.dot.subscription.expiringSoonMinutes',
    );

    // One-click start bridge.
    await act(async () => {
      (container.querySelector('[data-testid="collab-dot-bridge-toggle"]') as HTMLButtonElement).click();
    });
    expect(client.controlDotBridge).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'start', port: 18793 }),
    );

    // Add a second Dot endpoint (Dot-2 as Reviewer) via OverlayLayer modal.
    await act(async () => {
      (container.querySelector('[data-testid="collab-dot-add-endpoint"]') as HTMLButtonElement).click();
    });
    const editorModal = document.querySelector('[data-testid="collab-dot-editor-modal"]');
    expect(editorModal).toBeTruthy();
    expect(editorModal?.closest('[data-openbitfun-overlay-host="true"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="collab-dot-editor-modal"]')).toBeNull();
    const nameInput = document.querySelector(
      'input[aria-label="collabRoom.dot.forms.displayNameLabel"]',
    ) as HTMLInputElement;
    const slugInput = document.querySelector(
      'input[aria-label="collabRoom.dot.forms.slugLabel"]',
    ) as HTMLInputElement;
    const hopsInput = document.querySelector(
      'input[aria-label="collabRoom.dot.forms.maxHopsLabel"]',
    ) as HTMLInputElement;

    await act(async () => {
      setNativeValue(nameInput, 'Dot-2');
      setNativeValue(slugInput, 'dot2');
      setNativeValue(hopsInput, '8');
    });
    await act(async () => {
      nameInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(client.upsertDotEndpoint).toHaveBeenCalledWith(
      expect.objectContaining({
        endpointSlug: 'dot2',
        displayName: 'Dot-2',
        rolePreset: 'reviewer',
        maxHops: 8,
      }),
    );
    expect(container.querySelector('[data-testid="collab-dot-item-dot2"]')).toBeTruthy();

    // Delete Dot-2 (requires two-step inline confirmation to prevent accidental clicks).
    await act(async () => {
      (container.querySelector('[data-testid="collab-dot-delete-dot2"]') as HTMLButtonElement).click();
    });
    expect(client.deleteDotEndpoint).not.toHaveBeenCalled();
    await act(async () => {
      (container.querySelector('[data-testid="collab-dot-delete-confirm-dot2"]') as HTMLButtonElement).click();
    });
    expect(client.deleteDotEndpoint).toHaveBeenCalledWith({ endpointSlug: 'dot2' });
    expect(container.querySelector('[data-testid="collab-dot-item-dot2"]')).toBeNull();
  });

  it('mounts/unmounts a Dot endpoint into the room, updates @ mentions with role badge, and syncs live role switches + copy bundle', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const { client, dotEndpoints } = createMockApi();
    dotEndpoints.push({
      endpointSlug: 'dot1',
      displayName: 'Dot-1',
      rolePreset: 'builder',
      workspaceHint: 'flint-builder',
      branchHint: 'collab/dot-builder',
      maxHops: 6,
      bearerToken: 'tok_dot1_secret',
      signingSecret: 'sig_dot1_secret',
      enabled: true,
      updatedAt: 1797000100,
      localMcpUrl: 'http://127.0.0.1:18793/dot/dot1/mcp',
      publicMcpUrl: 'https://dot-bridge.example.com/dot/dot1/mcp',
      subscription: {
        endpointSlug: 'dot1',
        eventType: 'collab_room.mentioned',
        callbackUrl: 'https://cb.example.com/1',
        subscriptionId: 'sub_1',
        refreshBefore: 1797003600,
        status: 'active',
        liveness: 'active',
        secondsUntilRefresh: 3600,
        updatedAt: 1797000100,
      },
    });

    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    await act(async () => {
      (container.querySelector('[data-testid="collab-inspector-toggle"]') as HTMLButtonElement).click();
    });

    // 1. Mount Dot-1 into room -> appears in @ mention bar with External Dot + Builder badge.
    await act(async () => {
      (container.querySelector('[data-testid="collab-dot-mount-toggle-dot1"]') as HTMLButtonElement).click();
    });
    expect(client.mountAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: 'rm_phase1_001',
        assistantId: 'dot1',
        engineType: 'dot_webhook',
        rolePreset: 'builder',
        endpointSlug: 'dot1',
        accessTier: 'read_only',
        offlineAccessTier: 'observe',
        allowProjectMemoryRead: false,
      }),
    );

    const mentionBar = container.querySelector('[data-testid="collab-mention-chips"]');
    expect(mentionBar?.textContent).toContain('@Dot-1');
    expect(mentionBar?.textContent).toContain('collabRoom.dot.externalBadge');
    expect(mentionBar?.textContent).toContain('collabRoom.dot.roles.builder');

    // 2. Switch role preset from builder -> reviewer: updates endpoint AND re-syncs room mount metadata.
    const roleSelect = container.querySelector(
      'select[aria-label="collabRoom.dot.roleSelectAria"]',
    ) as HTMLSelectElement;
    expect(roleSelect).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(
        roleSelect,
        'reviewer',
      );
      roleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(client.upsertDotEndpoint).toHaveBeenCalledWith(
      expect.objectContaining({ endpointSlug: 'dot1', rolePreset: 'reviewer' }),
    );
    expect(client.mountAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        roomId: 'rm_phase1_001',
        endpointSlug: 'dot1',
        rolePreset: 'reviewer',
        roleTags: ['reviewer', 'dot'],
      }),
    );
    expect(container.querySelector('[data-testid="collab-mention-chips"]')?.textContent).toContain(
      'collabRoom.dot.roles.reviewer',
    );

    // 3. Open one-click setup bundle modal -> fetches reviewer prompt template and copies all three snippets.
    await act(async () => {
      (container.querySelector('[data-testid="collab-dot-bundle-dot1"]') as HTMLButtonElement).click();
    });
    const bundleModal = document.querySelector('[data-testid="collab-dot-bundle-modal"]');
    expect(bundleModal).toBeTruthy();
    expect(bundleModal?.closest('[data-openbitfun-overlay-host="true"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="collab-dot-bundle-modal"]')).toBeNull();
    expect(client.getDotPromptTemplates).toHaveBeenCalledWith(
      expect.objectContaining({ endpointSlug: 'dot1', rolePreset: 'reviewer' }),
    );
    expect(document.querySelector('[data-testid="collab-dot-template-preview"]')?.textContent).toContain(
      '# Role: reviewer',
    );
    await act(async () => {
      (document.querySelector('[data-testid="collab-dot-copy-connector"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (document.querySelector('[data-testid="collab-dot-copy-binding"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (document.querySelector('[data-testid="collab-dot-copy-instructions"]') as HTMLButtonElement).click();
    });
    expect(writeText).toHaveBeenCalledTimes(3);
    expect(writeText).toHaveBeenNthCalledWith(3, '# Role: reviewer\nSlug: dot1');

    // Close bundle modal via Escape.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[data-testid="collab-dot-bundle-modal"]')).toBeNull();

    // 4. Unmount Dot-1 from room -> demotes to observe and removes from @ mention selector.
    await act(async () => {
      (container.querySelector('[data-testid="collab-dot-mount-toggle-dot1"]') as HTMLButtonElement).click();
    });
    expect(client.updateAgentTier).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: 'rm_phase1_001',
        roomAgentId: 'dev_alic:dot1',
        accessTier: 'observe',
        offlineAccessTier: 'observe',
      }),
    );
    expect(container.querySelector('[data-testid="collab-mention-chips"]')?.textContent).not.toContain(
      '@Dot-1',
    );
  });

  it('shows per-room isolated hop circuit-breaker banner on trip and resets via collab_reset_thread_hops', async () => {
    const roomA = makeSummary({ roomId: 'rm_alpha', name: 'Room Alpha' });
    const roomB = makeSummary({ roomId: 'rm_beta', name: 'Room Beta' });
    const { client, emitDotProgress } = createMockApi([roomA, roomB]);

    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });

    expect(container.querySelector('[data-testid="collab-hop-breaker-banner"]')).toBeNull();

    // Trigger circuit breaker ONLY in Room Alpha's main thread.
    await act(async () => {
      emitDotProgress({
        taskId: 'task_1',
        endpointSlug: 'dot1',
        roomId: 'rm_alpha',
        threadKey: 'main',
        status: 'tripped',
        circuitTripped: true,
      });
    });
    expect(container.querySelector('[data-testid="collab-hop-breaker-banner"]')).toBeTruthy();

    // Switch to Room Beta -> Room Alpha's breaker MUST NOT leak into Room Beta (P1-R11).
    const roomBBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('Room Beta'),
    )!;
    await act(async () => {
      roomBBtn.click();
    });
    expect(container.querySelector('[data-testid="collab-hop-breaker-banner"]')).toBeNull();

    // Switch back to Room Alpha and click one-click reset.
    const roomABtn = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('Room Alpha'),
    )!;
    await act(async () => {
      roomABtn.click();
    });
    const resetBtn = container.querySelector(
      '[data-testid="collab-hop-breaker-reset"]',
    ) as HTMLButtonElement;
    expect(resetBtn).toBeTruthy();
    await act(async () => {
      resetBtn.click();
    });
    expect(client.resetThreadHops).toHaveBeenCalledWith({
      roomId: 'rm_alpha',
      threadKey: 'main',
    });
    expect(container.querySelector('[data-testid="collab-hop-breaker-banner"]')).toBeNull();
  });
});

describe('CollabRoomWorkspace (wave 2 & 3: live streaming, room lifecycle, incremental sync)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage?.removeItem('flint.collabRoom.drafts.v1');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    document.querySelectorAll('[data-openbitfun-overlay-host="true"]').forEach(node => node.remove());
  });

  it('streams live agent tokens, tool status, error feedback, and stops via cancelMention', async () => {
    const { client } = createMockApi();
    const statusListeners = new Set<(evt: import('./types').CollabAgentStatusEvent) => void>();
    client.onAgentStatus = vi.fn(cb => {
      statusListeners.add(cb);
      return () => statusListeners.delete(cb);
    });
    client.cancelMention = vi.fn(async () => ({ cancelled: 1 }));

    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });

    await act(async () => {
      for (const cb of statusListeners) {
        cb({
          roomId: 'rm_phase1_001',
          roomAgentId: 'dev_alic:arch-1',
          displayName: 'ArchBot',
          status: 'thinking',
        });
        cb({
          roomId: 'rm_phase1_001',
          roomAgentId: 'dev_alic:arch-1',
          displayName: 'ArchBot',
          status: 'streaming',
          delta: 'Analyzing ',
        });
        cb({
          roomId: 'rm_phase1_001',
          roomAgentId: 'dev_alic:arch-1',
          displayName: 'ArchBot',
          status: 'streaming',
          delta: 'protocol...',
        });
      }
    });

    expect(container.querySelector('[data-testid="collab-live-stream-body"]')?.textContent).toContain(
      'Analyzing protocol...',
    );

    await act(async () => {
      for (const cb of statusListeners) {
        cb({
          roomId: 'rm_phase1_001',
          roomAgentId: 'dev_alic:arch-1',
          displayName: 'ArchBot',
          status: 'tool',
          toolName: 'ReadFile',
        });
      }
    });
    expect(container.textContent).toContain('collabRoom.timeline.agentTool');

    const stopBtn = container.querySelector(
      '[data-testid="collab-stop-agent-dev_alic:arch-1"]',
    ) as HTMLButtonElement;
    expect(stopBtn).toBeTruthy();
    await act(async () => {
      stopBtn.click();
    });
    expect(client.cancelMention).toHaveBeenCalledWith({
      roomId: 'rm_phase1_001',
      roomAgentId: 'dev_alic:arch-1',
    });

    await act(async () => {
      for (const cb of statusListeners) {
        cb({
          roomId: 'rm_phase1_001',
          roomAgentId: 'dev_alic:arch-1',
          displayName: 'ArchBot',
          status: 'error',
          error: 'Model rate limited',
        });
      }
    });
    expect(container.querySelector('[data-testid="collab-agent-error"]')?.textContent).toContain(
      'Model rate limited',
    );
  });

  it('supports renaming room, unmounting local agent, deleting room, and incremental message append', async () => {
    const { client } = createMockApi();
    client.renameRoom = vi.fn(async ({ roomId, name }) => makeSummary({ roomId, name }));
    client.unmountAgent = vi.fn(async ({ roomId }) => makeSummary({ roomId }));
    client.deleteRoom = vi.fn(async ({ roomId }) => ({ deleted: true, roomId }));

    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });

    const initialGetRoomCalls = (client.getRoom as ReturnType<typeof vi.fn>).mock.calls.length;
    const composer = container.querySelector('textarea')!;
    await act(async () => {
      setNativeValue(composer, 'Incremental message check');
    });
    await act(async () => {
      composer.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    // Incremental merge appends message immediately without refetching 200 messages.
    expect((client.getRoom as ReturnType<typeof vi.fn>).mock.calls.length).toBe(initialGetRoomCalls);
    expect(container.textContent).toContain('Incremental message check');

    // Open inspector to test rename, unmount, and 2-step delete.
    await act(async () => {
      (container.querySelector('[data-testid="collab-inspector-toggle"]') as HTMLButtonElement).click();
    });

    await act(async () => {
      (container.querySelector('[data-testid="collab-room-rename"]') as HTMLButtonElement).click();
    });
    const renameInput = container.querySelector(
      '.collab-room__rename-form input',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeValue(renameInput, 'Renamed Engine Room');
    });
    await act(async () => {
      renameInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(client.renameRoom).toHaveBeenCalledWith({
      roomId: 'rm_phase1_001',
      name: 'Renamed Engine Room',
    });

    const unmountBtn = container.querySelector(
      '[data-testid="collab-unmount-agent-dev_alic:arch-1"]',
    ) as HTMLButtonElement;
    expect(unmountBtn).toBeTruthy();
    await act(async () => {
      unmountBtn.click();
    });
    expect(client.unmountAgent).toHaveBeenCalledWith({
      roomId: 'rm_phase1_001',
      roomAgentId: 'dev_alic:arch-1',
    });

    await act(async () => {
      (container.querySelector('[data-testid="collab-room-delete"]') as HTMLButtonElement).click();
    });
    expect(client.deleteRoom).not.toHaveBeenCalled();
    await act(async () => {
      (container.querySelector('[data-testid="collab-room-delete-confirm"]') as HTMLButtonElement).click();
    });
    expect(client.deleteRoom).toHaveBeenCalledWith({ roomId: 'rm_phase1_001' });
  });

  it('handles Phase 2 wire contracts cleanly (worktree array, RoomArtifactView publish, RoomItemView op, Autopilot state)', async () => {
    const flush = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    };
    const { client } = createMockApi();
    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });
    await flush();

    // P1-1: worktreeStatus returns an array -> Autopilot bar renders branch/dirty/ahead immediately.
    const chip = container.querySelector('[data-testid="collab-worktree-chip"]');
    expect(chip?.textContent).toContain('flint-collab/rm-phase1-001/builder');
    expect(chip?.textContent).toContain('collabRoom.autopilot.worktreeDirty');

    // P2-2: autopilotControl returns RoomAutopilotStateView -> updates status pill cleanly.
    await act(async () => {
      (container.querySelector('[data-testid="collab-autopilot-start"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="collab-autopilot-status"]')?.textContent).toBe(
      'collabRoom.autopilot.status.running',
    );

    // P1-3: publishArtifact returns RoomArtifactView (no payload) -> must NOT crash timeline render.
    await act(async () => {
      (container.querySelector('[data-testid="collab-publish-open"]') as HTMLButtonElement).click();
    });
    const summaryInput = container.querySelector(
      '[data-testid="collab-publish-summary"]',
    ) as HTMLTextAreaElement;
    await act(async () => {
      setNativeValue(summaryInput, 'Phase 2 delivery card');
    });
    await act(async () => {
      (container.querySelector('[data-testid="collab-publish-submit"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(client.publishArtifact).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="collab-autopilot-bar"]')).not.toBeNull();

    // P1-2 & P2-2: itemOp returns single RoomItemView -> merges into items tab without crashing.
    await act(async () => {
      (container.querySelector('[data-testid="collab-tab-items"]') as HTMLButtonElement).click();
    });
    const itemTitle = container.querySelector(
      '[data-testid="collab-items-new-title"]',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeValue(itemTitle, 'Ship Phase 2');
    });
    await act(async () => {
      (container.querySelector('[data-testid="collab-items-create"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="collab-item-itm_new"]')?.textContent).toContain(
      'Ship Phase 2',
    );
  });

  it('shows local mode for relay-less rooms, hides raw IDs/duplicate L1 badges, and resolves natural @mentions & default responder', async () => {
    window.localStorage?.removeItem('flint.collabRoom.defaultResponder.v1');
    const localRoom = makeSummary({ roomId: 'rm_local_only', name: 'Dot 协作间', relayUrls: [] });
    const { client } = createMockApi([localRoom]);
    client.getRoom = vi.fn(async ({ roomId }) => {
      const detail = makeDetail(roomId, 'Dot 协作间', []);
      detail.summary.relayUrls = [];
      detail.connection.connected = false;
      detail.connection.relayUrl = null;
      return detail;
    });

    await act(async () => {
      root.render(<CollabRoomWorkspace api={client} />);
    });

    // Relay-less room must show neutral Local Mode instead of warning Offline.
    expect(container.querySelector('[data-testid="collab-connection-local"]')?.textContent).toBe(
      'collabRoom.connection.localMode',
    );
    expect(container.querySelector('[data-testid="collab-room-chrome"]')?.textContent).not.toContain(
      'collabRoom.connection.disconnected',
    );

    // Roster hides raw roomAgentId text and avoids duplicate legacy agent-tier badges.
    const roster = container.querySelector('.collab-room__roster');
    expect(roster?.textContent).not.toContain('dev_alic:arch-1');
    expect(roster?.querySelectorAll('.collab-room__agent-tier').length).toBe(0);

    // Natural @mention in message text auto-resolves without clicking a chip.
    const composer = container.querySelector('textarea')!;
    await act(async () => {
      setNativeValue(composer, '@ArchBot please inspect');
    });
    await act(async () => {
      composer.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(client.sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        bodyMarkdown: '@ArchBot please inspect',
        mentions: [expect.objectContaining({ roomAgentId: 'dev_alic:arch-1' })],
      }),
    );

    // Pinning default responder routes plain messages without typing @.
    const defaultBtn = container.querySelector(
      '[data-testid="collab-default-responder-dev_alic:arch-1"]',
    ) as HTMLButtonElement;
    expect(defaultBtn).toBeTruthy();
    await act(async () => {
      defaultBtn.click();
    });
    expect(container.querySelector('[data-testid="collab-default-responder-pill"]')).toBeTruthy();
    await act(async () => {
      setNativeValue(composer, '你好，在吗');
    });
    await act(async () => {
      composer.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(client.sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        bodyMarkdown: '你好，在吗',
        mentions: [expect.objectContaining({ roomAgentId: 'dev_alic:arch-1' })],
      }),
    );
  });
});
