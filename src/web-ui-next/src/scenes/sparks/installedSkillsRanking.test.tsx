// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import type { SkillItemView } from '@/domains/stores/orchestrationStore';
import { SkillsManagePanel } from './SkillsManagePanel';
import {
  classifyInstalledSkill,
  rankInstalledSkillsNext,
} from './installedSkillsRanking';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let el: HTMLDivElement | null = null;

async function render(node: ReactElement) {
  if (!el) {
    el = document.createElement('div');
    document.body.append(el);
    root = createRoot(el);
  }
  await act(async () => root!.render(node));
}

afterEach(async () => {
  await act(async () => root?.unmount());
  el?.remove();
  el = null;
  root = null;
  vi.restoreAllMocks();
});

describe('installed skills ranking and categorization (web-ui-next)', () => {
  const sampleSkills: SkillItemView[] = [
    {
      key: 'user:find-skills',
      name: 'find-skills',
      description: 'Discover and install agent skills for LLM workflows',
      level: 'user',
      disabled: false,
    },
    {
      key: 'project:frontend-design',
      name: 'frontend-design',
      description: 'Modern React UI and Tailwind design system',
      level: 'project',
      disabled: false,
    },
    {
      key: 'user:docker-ops',
      name: 'docker-ops',
      description: 'Docker deployment and Kubernetes cluster audit',
      level: 'user',
      disabled: true,
    },
  ];

  it('classifies installed skills into the 10 capability domains and ranks enabled project skills first', () => {
    expect(classifyInstalledSkill(sampleSkills[0]!)).toBe('ai-agents');
    expect(classifyInstalledSkill(sampleSkills[1]!)).toBe('frontend-design');
    expect(classifyInstalledSkill(sampleSkills[2]!)).toBe('ops-security');

    const ranked = rankInstalledSkillsNext(sampleSkills, new Map(), 'comprehensive');
    expect(ranked.map(r => r.skill.key)).toEqual([
      'project:frontend-design',
      'user:find-skills',
      'user:docker-ops',
    ]);
    expect(ranked[0]?.globalRank).toBe(1);
    expect(ranked[1]?.globalRank).toBe(2);
    expect(ranked[2]?.globalRank).toBe(3);

    const byName = rankInstalledSkillsNext(sampleSkills, new Map(), 'name');
    expect(byName.map(r => r.skill.name)).toEqual(['docker-ops', 'find-skills', 'frontend-design']);
  });

  it('renders category filter pills, rank badges, status filter, and grouped view in SkillsManagePanel', async () => {
    vi.spyOn(daemonSdk.rpc, 'invoke').mockResolvedValue({
      importOperationsVersion: 3,
      skills: [],
      sourceErrors: [],
    });

    await render(
      <SkillsManagePanel
        skills={sampleSkills}
        workspaceId="ws"
        onChanged={async () => {}}
        onToggleSkill={async () => {}}
      />,
    );

    const clickContaining = (label: string) =>
      act(async () => {
        const btn = [...el!.querySelectorAll('button')].find(b => b.textContent?.includes(label));
        if (!btn) throw new Error('Missing button containing: ' + label);
        btn.click();
      });

    await clickContaining('已安装管理 (3)');

    // Rank badges and category pills visible
    expect(el!.textContent).toContain('#1');
    expect(el!.textContent).toContain('AI 与智能体');
    expect(el!.textContent).toContain('前端与 UI 设计');
    expect(el!.textContent).toContain('运维与安全');

    // Filter by category pill
    await clickContaining('AI 与智能体');
    expect(el!.querySelectorAll('[data-skill-row]').length).toBe(1);
    expect(el!.textContent).toContain('find-skills');

    // Reset to all categories and switch to grouped view
    await clickContaining('全部分类');
    await clickContaining('按分类分组');
    expect(el!.querySelector('[data-testid="installed-grouped-shelves"]')).not.toBeNull();
    expect(el!.querySelectorAll('[data-skill-row]').length).toBe(3);
  });
});
