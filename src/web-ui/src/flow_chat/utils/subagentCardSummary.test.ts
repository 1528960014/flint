import { describe, expect, it } from 'vitest';
import type { FlowChatState, FlowToolItem, Session } from '../types/flow-chat';
import {
  deriveSubagentCardTelemetry,
  extractSubagentTaskTitle,
  findSiblingSubagentBatch,
  formatCompactModelName,
  formatSubagentDuration,
} from './subagentCardSummary';

describe('subagentCardSummary', () => {
  it('extracts a clean task title from markdown-heavy description or prompt', () => {
    expect(
      extractSubagentTaskTitle('## 核对主修选题与学院 2026 开题要求。同时补充参考文献年份核验。'),
    ).toBe('核对主修选题与学院 2026 开题要求');
    expect(
      extractSubagentTaskTitle('', 'Inspect **parser** error paths\nSecond line details'),
    ).toBe('Inspect parser error paths');
    expect(extractSubagentTaskTitle('Not provided', '')).toBe('');
  });

  it('compacts verbose model names without losing identity', () => {
    expect(formatCompactModelName('openai/gpt-5.4-preview')).toBe('gpt-5.4');
    expect(formatCompactModelName('anthropic/claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5');
    expect(formatCompactModelName('deepseek-chat')).toBe('deepseek-chat');
    expect(formatCompactModelName('fast-model')).toBe('fast-model');
  });

  it('derives live ticker, step/search/read counts, and final snippet from subagent turns', () => {
    const subSession = {
      sessionId: 'child-1',
      createdAt: 1000,
      dialogTurns: [
        {
          id: 't1',
          status: 'completed',
          startTime: 1000,
          endTime: 173000,
          modelRounds: [
            {
              id: 'r1',
              index: 0,
              startTime: 1000,
              status: 'completed',
              isComplete: true,
              isStreaming: false,
              items: [
                {
                  id: 'tool-1',
                  type: 'tool',
                  toolName: 'WebSearch',
                  status: 'completed',
                  timestamp: 1100,
                  toolCall: { id: 'c1', input: { query: '行业数据统计口径 2024' } },
                },
                {
                  id: 'tool-2',
                  type: 'tool',
                  toolName: 'ReadPdf',
                  status: 'running',
                  timestamp: 1200,
                  toolCall: { id: 'c2', input: { path: '/docs/学院2026开题规范.pdf' } },
                },
                {
                  id: 'text-1',
                  type: 'text',
                  status: 'completed',
                  timestamp: 1300,
                  isStreaming: false,
                  content: '### 结论\n\n已核对 4 份年报，2024 Q1 起将配套云服务并入主口径。',
                },
              ],
            },
          ],
        },
      ],
    } as unknown as Session;

    const telemetry = deriveSubagentCardTelemetry(subSession);
    expect(telemetry.stepCount).toBe(2);
    expect(telemetry.searchCount).toBe(1);
    expect(telemetry.readCount).toBe(1);
    expect(telemetry.liveActivity).toContain('学院2026开题规范.pdf');
    expect(telemetry.resultSnippet).toContain('已核对 4 份年报');
    expect(telemetry.startedAtMs).toBe(1000);
    expect(telemetry.endedAtMs).toBe(173000);
  });

  it('discovers sibling subagents launched in the same parent turn', () => {
    const parent = {
      sessionId: 'parent-1',
      dialogTurns: [
        {
          id: 'turn-1',
          modelRounds: [
            {
              id: 'round-1',
              items: [
                {
                  id: 'spawn-1',
                  type: 'tool',
                  toolName: 'AgentSpawn',
                  status: 'completed',
                  subagentSessionId: 'child-a',
                  toolCall: { id: 'call-a', input: { agent: 'ResearchSpecialist', description: '核对开题要求' } },
                } as FlowToolItem,
                {
                  id: 'spawn-2',
                  type: 'tool',
                  toolName: 'AgentSpawn',
                  status: 'completed',
                  subagentSessionId: 'child-b',
                  toolCall: { id: 'call-b', input: { agent: 'ResearchSpecialist', description: '梳理行业口径' } },
                } as FlowToolItem,
              ],
            },
          ],
        },
      ],
    } as unknown as Session;

    const childA = {
      sessionId: 'child-a',
      parentSessionId: 'parent-1',
      parentToolCallId: 'call-a',
      sessionKind: 'subagent',
      subagentType: 'ResearchSpecialist',
      dialogTurns: [{ id: 'ta', status: 'processing', modelRounds: [] }],
    } as unknown as Session;
    const childB = {
      sessionId: 'child-b',
      parentSessionId: 'parent-1',
      parentToolCallId: 'call-b',
      sessionKind: 'subagent',
      subagentType: 'ResearchSpecialist',
      dialogTurns: [{ id: 'tb', status: 'completed', modelRounds: [] }],
    } as unknown as Session;

    const state = {
      sessions: new Map<string, Session>([
        ['parent-1', parent],
        ['child-a', childA],
        ['child-b', childB],
      ]),
    } as unknown as FlowChatState;

    const batch = findSiblingSubagentBatch(state, 'parent-1', 'child-a');
    expect(batch).not.toBeNull();
    expect(batch?.batchKey).toBe('subagent-batch-parent-1-turn-1');
    expect(batch?.siblings.map((s) => s.sessionId)).toEqual(['child-a', 'child-b']);
    expect(batch?.siblings.map((s) => s.title)).toEqual(['核对开题要求', '梳理行业口径']);
  });

  it('formats live and settled durations cleanly', () => {
    expect(formatSubagentDuration(102_000, true)).toBe('01:42');
    expect(formatSubagentDuration(172_000, false)).toBe('2m 52s');
    expect(formatSubagentDuration(8_000, false)).toBe('8s');
  });
});
