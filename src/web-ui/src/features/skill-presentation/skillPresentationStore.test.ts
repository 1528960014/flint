// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildSkillSourceHash,
  inferSkillCategory,
  isLikelyEnglishText,
  normalizeSkillIdentity,
  recordSkillUsage,
  resolveSkillPresentation,
  useSkillPresentationStore,
} from './index';

describe('skillPresentationStore', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useSkillPresentationStore.getState().resetAllForTest();
  });

  it('normalizes skill slugs and full skill keys consistently', () => {
    expect(normalizeSkillIdentity('browser-use')).toBe('browser use');
    expect(normalizeSkillIdentity('Browser_Use')).toBe('browser use');
    expect(normalizeSkillIdentity('user::claude-code::nested/browser-use')).toBe('browser use');
  });

  it('resolves curated Chinese metadata for known skills in zh-CN locale', () => {
    const state = useSkillPresentationStore.getState();
    const resolved = resolveSkillPresentation(
      {
        name: 'browser-use',
        description: 'Direct browser control via CDP for web automation',
      },
      'zh-CN',
      state.localizedByIdentity,
      state.usageByIdentity,
    );

    expect(resolved.title).toBe('浏览器操控');
    expect(resolved.subtitleSlug).toBe('browser-use');
    expect(resolved.category).toBe('browser');
    expect(resolved.isLocalized).toBe(true);
    expect(resolved.localizationSource).toBe('builtin');
    expect(resolved.needsLocalization).toBe(false);
    expect(resolved.examplePrompts.length).toBeGreaterThan(0);
  });

  it('provides curated Chinese presentation for all 9 Flint built-in skills', () => {
    const state = useSkillPresentationStore.getState();
    const builtinNames = [
      'commit-push-pr',
      'fingerprint-browser',
      'plan-work',
      'ppt-design',
      'spark-dev',
      'systematic-debugging',
      'test-and-review',
      'verify-before-completion',
      'writing-skills',
    ];

    for (const name of builtinNames) {
      const resolved = resolveSkillPresentation(
        { name, description: 'Built-in skill description' },
        'zh-CN',
        state.localizedByIdentity,
        state.usageByIdentity,
      );
      expect(resolved.localizationSource, name).toBe('builtin');
      expect(resolved.isLocalized, name).toBe(true);
      expect(resolved.needsLocalization, name).toBe(false);
      expect(resolved.title, name).not.toBe(name);
    }
  });

  it('keeps English original text in en-US locale while inferring category', () => {
    const state = useSkillPresentationStore.getState();
    const resolved = resolveSkillPresentation(
      {
        name: 'devops-cicd',
        description: 'CI/CD pipelines and deployment workflows',
      },
      'en-US',
      state.localizedByIdentity,
      state.usageByIdentity,
    );

    expect(resolved.title).toBe('devops-cicd');
    expect(resolved.subtitleSlug).toBeUndefined();
    expect(resolved.category).toBe('devops');
    expect(resolved.needsLocalization).toBe(false);
  });

  it('marks uncurated English skills as needing localization in zh-CN and applies AI + user overrides by precedence', () => {
    const skill = {
      name: 'custom-k8s-helper',
      description: 'Inspects Kubernetes pods and cluster events',
    };
    const hash = buildSkillSourceHash(skill.name, skill.description);

    const before = resolveSkillPresentation(
      skill,
      'zh-CN',
      useSkillPresentationStore.getState().localizedByIdentity,
      useSkillPresentationStore.getState().usageByIdentity,
    );
    expect(before.needsLocalization).toBe(true);
    expect(before.category).toBe('devops');

    useSkillPresentationStore.getState().mergeAiLocalizations([
      {
        identity: 'custom-k8s-helper',
        displayName: 'K8s 集群排障',
        summary: '查看 Kubernetes Pod 状态与集群异常事件',
        whenToUse: '排查线上容器重启或调度失败时',
        examplePrompts: ['帮我查一下默认命名空间里崩溃的 Pod'],
        category: 'devops',
        locale: 'zh-CN',
        sourceHash: hash,
      },
    ]);

    const afterAi = resolveSkillPresentation(
      skill,
      'zh-CN',
      useSkillPresentationStore.getState().localizedByIdentity,
      useSkillPresentationStore.getState().usageByIdentity,
    );
    expect(afterAi.title).toBe('K8s 集群排障');
    expect(afterAi.localizationSource).toBe('ai');
    expect(afterAi.needsLocalization).toBe(false);

    useSkillPresentationStore.getState().setUserOverride('custom-k8s-helper', {
      displayName: '我的容器助手',
      summary: '日常查集群日志',
      locale: 'zh-CN',
      sourceHash: hash,
    });

    // AI merge must never clobber an explicit user override.
    useSkillPresentationStore.getState().mergeAiLocalizations([
      {
        identity: 'custom-k8s-helper',
        displayName: '应该被忽略的 AI 名字',
        summary: '应该被忽略',
        locale: 'zh-CN',
        sourceHash: hash,
      },
    ]);

    const afterUser = resolveSkillPresentation(
      skill,
      'zh-CN',
      useSkillPresentationStore.getState().localizedByIdentity,
      useSkillPresentationStore.getState().usageByIdentity,
    );
    expect(afterUser.title).toBe('我的容器助手');
    expect(afterUser.localizationSource).toBe('user');
  });

  it('tracks skill usage count and lastUsedAt across invocations', () => {
    recordSkillUsage('browser-use', 1_000);
    recordSkillUsage('Browser_Use', 2_500);

    const state = useSkillPresentationStore.getState();
    const resolved = resolveSkillPresentation(
      { name: 'browser-use', description: 'Direct browser control' },
      'zh-CN',
      state.localizedByIdentity,
      state.usageByIdentity,
    );

    expect(resolved.usage).toEqual({
      count: 2,
      lastUsedAt: 2_500,
      lastSkillName: 'Browser_Use',
    });
  });

  it('detects English-only text accurately and infers categories', () => {
    expect(isLikelyEnglishText('Diagnoses SQL queries')).toBe(true);
    expect(isLikelyEnglishText('SQL 性能诊断')).toBe(false);
    expect(inferSkillCategory('color-system', 'brand palette')).toBe('design');
    expect(inferSkillCategory('something-unknown', 'random', 'office')).toBe('office');
  });
});
