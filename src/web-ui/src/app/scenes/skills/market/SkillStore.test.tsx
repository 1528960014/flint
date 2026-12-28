// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SkillMarketCategoriesResponse,
  SkillMarketCollectionsResponse,
  SkillMarketDetail,
  SkillMarketItem,
} from '@/infrastructure/config/types';
import { SkillStore } from './SkillStore';
import { safeExternalUrl, safeGithubUrl, safeMarketUrl } from './marketHelpers';

const querySkillMarketsFilteredMock = vi.hoisted(() => vi.fn());
const getSkillMarketCategoriesMock = vi.hoisted(() => vi.fn());
const getSkillMarketCollectionsMock = vi.hoisted(() => vi.fn());
const getSkillMarketDetailMock = vi.hoisted(() => vi.fn());
const downloadSkillMarketMock = vi.hoisted(() => vi.fn());
const setClipboardMock = vi.hoisted(() => vi.fn());
const notificationMocks = vi.hoisted(() => ({
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@/infrastructure/i18n/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    formatNumber: (n: number) => String(n),
    currentLanguage: 'zh-CN',
  }),
}));

vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: { onConfigChange: () => () => {} },
}));

vi.mock('@/infrastructure/hooks/useWorkspaceManagerSync', () => ({
  useWorkspaceManagerSync: () => ({
    workspace: { id: 'ws-1', rootPath: '/repo' },
    hasWorkspace: true,
    isRemoteWorkspace: false,
  }),
}));

vi.mock('@/shared/notification-system', () => ({
  useNotification: () => notificationMocks,
}));

vi.mock('@/infrastructure/api', () => ({
  configAPI: {
    querySkillMarketsFiltered: querySkillMarketsFilteredMock,
    getSkillMarketCategories: getSkillMarketCategoriesMock,
    getSkillMarketCollections: getSkillMarketCollectionsMock,
    getSkillMarketDetail: getSkillMarketDetailMock,
    downloadSkillMarket: downloadSkillMarketMock,
  },
  systemAPI: {
    setClipboard: setClipboardMock,
  },
}));

const BASE_PREFIX = 'skillhub:https://skillhub.tencent.com#';

const SAMPLE_ITEMS: SkillMarketItem[] = [
  {
    id: 'react-best',
    installId: `${BASE_PREFIX}react-best`,
    name: 'React Best Practices',
    source: 'SkillHub',
    marketName: 'SkillHub',
    sourceId: 'skillhub-official',
    description: 'React performance guidelines',
    oneLiner: 'React 性能最佳实践',
    installs: 1200,
    stars: 4200,
    featured: true,
    globalRank: 1,
    primaryCategory: 'dev',
    primaryCategoryName: '开发工程',
    url: 'https://skillhub.tencent.com/skills/react-best',
  },
  {
    id: 'unsafe-link-skill',
    installId: `${BASE_PREFIX}unsafe-link-skill`,
    name: 'Unsafe Link Skill',
    source: 'SkillHub',
    marketName: 'SkillHub',
    sourceId: 'skillhub-official',
    description: 'Has unsafe javascript URL',
    installs: 300,
    stars: 900,
    globalRank: 2,
    primaryCategory: 'dev',
    primaryCategoryName: '开发工程',
    url: 'javascript:alert(1)',
  },
];

const SAMPLE_CATEGORIES: SkillMarketCategoriesResponse = {
  stats: { total: 420, primaryCategories: 10, subCategories: 44 },
  categories: [
    {
      code: 'dev',
      name: '开发工程',
      desc: '前后端与代码质量',
      count: 120,
      featuredCount: 18,
      subCategories: [
        { code: 'frontend', name: '前端框架', count: 48 },
        { code: 'rust', name: 'Rust 开发', count: 22 },
      ],
      topSkills: [
        { slug: 'react-best', displayName: 'React Best Practices', stars: 4200, globalRank: 1 },
      ],
    },
  ],
  hotTags: [{ tag: 'react', count: 55 }],
};

const SAMPLE_COLLECTIONS: SkillMarketCollectionsResponse = {
  collections: [
    {
      id: 'frontend-pack',
      name: '前端装机包',
      badge: '必备',
      desc: '现代前端效率组合',
      count: 2,
      skills: [
        { slug: 'react-best', displayName: 'React Best Practices', stars: 4200 },
        { slug: 'ts-strict', displayName: 'TypeScript Strict', stars: 1800 },
      ],
    },
  ],
};

const SAMPLE_DETAIL: SkillMarketDetail = {
  slug: 'react-best',
  displayName: 'React Best Practices',
  stars: 4200,
  featured: true,
  globalRank: 1,
  primaryCategory: 'dev',
  primaryCategoryName: '开发工程',
  guide: {
    whenToUse: ['排查 React 渲染性能瓶颈'],
    highlights: ['覆盖 memo 与并发特性'],
    quickStart: ['安装技能后在对话中引用'],
    samplePrompt: '请帮我优化这个 React 列表组件的重复渲染问题',
  },
  installCmd: 'npx skills add react-best',
  detailUrl: 'https://skillhub.tencent.com/skills/react-best',
  githubUrl: 'https://github.com/vercel/react-best',
  relatedSkills: [
    { slug: 'ts-strict', displayName: 'TypeScript Strict', stars: 1800, oneLiner: 'TS 严格类型规范' },
  ],
};

async function flushPromises() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Skill Store v2 URL safety helpers', () => {
  it('blocks non-http protocols, userinfo, traversal and non-github URLs', () => {
    expect(safeExternalUrl('https://skillhub.tencent.com/skills/a')).toBe('https://skillhub.tencent.com/skills/a');
    expect(safeExternalUrl('http://example.com/page')).toBe('http://example.com/page');
    expect(safeExternalUrl('javascript:alert(1)')).toBeNull();
    expect(safeExternalUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeExternalUrl('https://user:pass@example.com/x')).toBeNull();

    expect(safeMarketUrl('https://skillhub.tencent.com/skills/a', `${BASE_PREFIX}a`)).toBe('https://skillhub.tencent.com/skills/a');
    expect(safeMarketUrl('https://evil.example/skills/a', `${BASE_PREFIX}a`)).toBeNull();
    expect(safeMarketUrl('https://skillhub.tencent.com/skills/%2e%2e/admin')).toBeNull();

    expect(safeGithubUrl('https://github.com/owner/repo')).toBe('https://github.com/owner/repo');
    expect(safeGithubUrl('https://github.com/owner/repo/../evil')).toBeNull();
    expect(safeGithubUrl('https://evil.com/owner/repo')).toBeNull();
  });
});

describe('SkillStore interactions', () => {
  let container: HTMLDivElement;
  let root: Root;
  const onInstalledChanged = vi.fn();
  const onOpenSettings = vi.fn();

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    querySkillMarketsFilteredMock.mockReset().mockResolvedValue({
      skills: SAMPLE_ITEMS,
      sourceErrors: [],
      sources: [{ id: 'skillhub-official', name: 'SkillHub' }],
      total: 2,
      page: 1,
      hasMore: false,
    });
    getSkillMarketCategoriesMock.mockReset().mockResolvedValue(SAMPLE_CATEGORIES);
    getSkillMarketCollectionsMock.mockReset().mockResolvedValue(SAMPLE_COLLECTIONS);
    getSkillMarketDetailMock.mockReset().mockResolvedValue(SAMPLE_DETAIL);
    downloadSkillMarketMock.mockReset().mockResolvedValue({
      package: `${BASE_PREFIX}ts-strict`,
      level: 'project',
      installedSkills: ['ts-strict'],
      output: 'ok',
    });
    setClipboardMock.mockReset().mockResolvedValue(undefined);
    onInstalledChanged.mockReset();
    onOpenSettings.mockReset();
    notificationMocks.success.mockReset();
    notificationMocks.warning.mockReset();
    notificationMocks.error.mockReset();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('renders Discover home, switches to Rankings, and filters by subCategory', async () => {
    await act(async () => {
      root.render(
        <SkillStore
          installedMarketIds={new Set([`${BASE_PREFIX}react-best`])}
          onInstalledChanged={onInstalledChanged}
          onOpenSettings={onOpenSettings}
        />,
      );
    });
    await flushPromises();

    expect(container.querySelector('[data-testid="skill-store-discover"]')).not.toBeNull();

    // 切换「仅看未装」应隐藏已安装的 react-best
    const hideBtn = container.querySelector('[data-testid="skill-store-hide-installed"]') as HTMLButtonElement;
    await act(async () => { hideBtn.click(); });
    const cardsAfterHide = container.querySelectorAll('[data-testid="skills-market-card"]');
    expect(cardsAfterHide).toHaveLength(1);
    expect(cardsAfterHide[0].getAttribute('data-skill-install-id')).toBe(`${BASE_PREFIX}unsafe-link-skill`);

    // 切换到 Rankings 并点选星标榜
    await act(async () => {
      (container.querySelector('[data-testid="skill-store-nav-rankings"]') as HTMLButtonElement).click();
    });
    await flushPromises();
    await act(async () => {
      (container.querySelector('[data-testid="skill-store-board-stars"]') as HTMLButtonElement).click();
    });
    await flushPromises();
    expect(querySkillMarketsFilteredMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ sort: 'stars' }),
    );

    // 点击左侧分类 -> 再点击二级子分类，应将 category 与 subCategory 传给后端
    await act(async () => {
      (container.querySelector('[data-testid="skill-store-cat-dev"]') as HTMLButtonElement).click();
    });
    await flushPromises();
    await act(async () => {
      (container.querySelector('[data-testid="skill-store-subcat-frontend"]') as HTMLButtonElement).click();
    });
    await flushPromises();
    expect(querySkillMarketsFilteredMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ category: 'dev', subCategory: 'frontend' }),
    );
  });

  it('supports Starter Packs checkbox selection and sequential batch install', async () => {
    await act(async () => {
      root.render(
        <SkillStore
          installedMarketIds={new Set([`${BASE_PREFIX}react-best`])}
          onInstalledChanged={onInstalledChanged}
          onOpenSettings={onOpenSettings}
        />,
      );
    });
    await flushPromises();

    await act(async () => {
      (container.querySelector('[data-testid="skill-store-nav-packs"]') as HTMLButtonElement).click();
    });
    await flushPromises();

    const installedCheck = container.querySelector('[data-testid="skill-store-pack-check-react-best"]') as HTMLInputElement;
    const missingCheck = container.querySelector('[data-testid="skill-store-pack-check-ts-strict"]') as HTMLInputElement;
    expect(installedCheck.disabled).toBe(true);
    expect(missingCheck.checked).toBe(true);

    await act(async () => {
      (container.querySelector('[data-testid="skill-store-pack-install-btn"]') as HTMLButtonElement).click();
    });
    await flushPromises();

    expect(downloadSkillMarketMock).toHaveBeenCalledTimes(1);
    expect(downloadSkillMarketMock).toHaveBeenCalledWith({
      packageId: `${BASE_PREFIX}ts-strict`,
      level: 'project',
      workspaceId: 'ws-1',
    });
    expect(container.querySelector('[data-testid="skill-store-pack-notice"]')).not.toBeNull();
  });

  it('opens full-width detail page, blocks unsafe links, and pops browse stack on back', async () => {
    getSkillMarketDetailMock.mockImplementation(async (installId: string) => {
      if (installId === `${BASE_PREFIX}unsafe-link-skill`) return null;
      if (installId === `${BASE_PREFIX}ts-strict`) {
        return { slug: 'ts-strict', displayName: 'TypeScript Strict', stars: 1800 };
      }
      return SAMPLE_DETAIL;
    });

    await act(async () => {
      root.render(
        <SkillStore
          installedMarketIds={new Set()}
          onInstalledChanged={onInstalledChanged}
          onOpenSettings={onOpenSettings}
        />,
      );
    });
    await flushPromises();

    // 打开有不安全链接的技能卡片，确认阻止渲染外链
    const unsafeCardBody = container
      .querySelector(`[data-skill-install-id="${BASE_PREFIX}unsafe-link-skill"] .store-card__body`) as HTMLButtonElement;
    await act(async () => { unsafeCardBody.click(); });
    await flushPromises();

    expect(container.querySelector('[data-testid="skill-detail-page"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="skills-detail-external-link"]')).toBeNull();
    expect(container.querySelector('[data-testid="skills-detail-link-blocked"]')).not.toBeNull();

    // 返回列表
    await act(async () => {
      (container.querySelector('[data-testid="skill-detail-back-btn"]') as HTMLButtonElement).click();
    });
    await flushPromises();
    expect(container.querySelector('[data-testid="skill-detail-page"]')).toBeNull();

    // 打开 react-best -> 点击相关推荐压栈 -> 返回回到 react-best -> 再返回回到列表
    const safeCardBody = container
      .querySelector(`[data-skill-install-id="${BASE_PREFIX}react-best"] .store-card__body`) as HTMLButtonElement;
    await act(async () => { safeCardBody.click(); });
    await flushPromises();
    expect(container.querySelector('[data-testid="skills-detail-external-link"]')?.getAttribute('href'))
      .toBe('https://skillhub.tencent.com/skills/react-best');

    const relatedBtn = container.querySelector('.skill-detail-page__related-card') as HTMLButtonElement;
    expect(relatedBtn).not.toBeNull();
    await act(async () => { relatedBtn.click(); });
    await flushPromises();
    expect(container.querySelector('.skill-detail-page__title')?.textContent).toBe('TypeScript Strict');

    await act(async () => {
      (container.querySelector('[data-testid="skill-detail-back-btn"]') as HTMLButtonElement).click();
    });
    await flushPromises();
    expect(container.querySelector('.skill-detail-page__title')?.textContent).toBe('React Best Practices');

    await act(async () => {
      (container.querySelector('[data-testid="skill-detail-back-btn"]') as HTMLButtonElement).click();
    });
    await flushPromises();
    expect(container.querySelector('[data-testid="skill-detail-page"]')).toBeNull();
  });

  it('uses 0-based pagination on initial load, loadMore, and filter resets', async () => {
    const page1Item: SkillMarketItem = {
      id: 'page1-skill',
      installId: `${BASE_PREFIX}page1-skill`,
      name: 'Page 1 Skill',
      source: 'SkillHub',
      marketName: 'SkillHub',
      sourceId: 'skillhub-official',
      description: 'Second page result',
      installs: 100,
      url: 'https://skillhub.tencent.com/skills/page1-skill',
    };
    querySkillMarketsFilteredMock
      .mockResolvedValueOnce({
        skills: SAMPLE_ITEMS,
        sourceErrors: [],
        sources: [{ id: 'skillhub-official', name: 'SkillHub' }],
        total: 3,
        page: 0,
        hasMore: true,
      })
      .mockResolvedValueOnce({
        skills: [SAMPLE_ITEMS[0], page1Item],
        sourceErrors: [],
        sources: [{ id: 'skillhub-official', name: 'SkillHub' }],
        total: 3,
        page: 1,
        hasMore: false,
      })
      .mockResolvedValueOnce({
        skills: SAMPLE_ITEMS,
        sourceErrors: [],
        sources: [{ id: 'skillhub-official', name: 'SkillHub' }],
        total: 3,
        page: 0,
        hasMore: true,
      });

    await act(async () => {
      root.render(
        <SkillStore
          installedMarketIds={new Set()}
          onInstalledChanged={onInstalledChanged}
          onOpenSettings={onOpenSettings}
        />,
      );
    });
    await flushPromises();

    expect(querySkillMarketsFilteredMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ page: 0 }),
    );
    expect(container.querySelectorAll('[data-testid="skills-market-card"]')).toHaveLength(2);

    const loadMoreBtn = container.querySelector('.skill-store__load-more button') as HTMLButtonElement;
    expect(loadMoreBtn).not.toBeNull();
    await act(async () => { loadMoreBtn.click(); });
    await flushPromises();
    expect(querySkillMarketsFilteredMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ page: 1 }),
    );
    expect(container.querySelectorAll('[data-testid="skills-market-card"]')).toHaveLength(3);

    await act(async () => {
      (container.querySelector('[data-testid="skill-store-nav-rankings"]') as HTMLButtonElement).click();
    });
    await flushPromises();
    expect(querySkillMarketsFilteredMock).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ page: 0, sort: 'hot' }),
    );
  });

  it('guides users to marketplace source settings when no SkillHub source is available', async () => {
    querySkillMarketsFilteredMock.mockResolvedValue({
      skills: [],
      sourceErrors: [],
      sources: [{ id: 'skills-sh', name: 'skills.sh' }],
      total: 0,
      page: 0,
      hasMore: false,
    });
    getSkillMarketCategoriesMock.mockResolvedValue(null);
    getSkillMarketCollectionsMock.mockResolvedValue(null);

    await act(async () => {
      root.render(
        <SkillStore
          installedMarketIds={new Set()}
          onInstalledChanged={onInstalledChanged}
          onOpenSettings={onOpenSettings}
        />,
      );
    });
    await flushPromises();

    const bannerBtn = container.querySelector('[data-testid="skill-store-no-skillhub-settings-btn"]') as HTMLButtonElement;
    expect(container.querySelector('[data-testid="skill-store-no-skillhub-banner"]')).not.toBeNull();
    expect(bannerBtn).not.toBeNull();
    await act(async () => { bannerBtn.click(); });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    await act(async () => {
      (container.querySelector('[data-testid="skill-store-nav-packs"]') as HTMLButtonElement).click();
    });
    await flushPromises();
    const packsSettingsBtn = container.querySelector('[data-testid="skill-store-packs-settings-btn"]') as HTMLButtonElement;
    expect(packsSettingsBtn).not.toBeNull();
    await act(async () => { packsSettingsBtn.click(); });
    expect(onOpenSettings).toHaveBeenCalledTimes(2);
  });
});
