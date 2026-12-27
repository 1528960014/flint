import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk, type HostWindowSummary } from '@/daemon-sdk';
import { SparkRuntimeGrid } from './SparkRuntimeGrid';
import { SparksScene } from './SparksScene';
import { McpTools } from './McpTools';
import { PackageImport } from './PackageImport';
import { SkillMarketPanel } from './SkillMarketPanel';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { marketCopy } from './skillMarketCopy';
import { openSparkWindow } from './sparkWindows';
import { useSparkPip } from './useSparkPip';
import { inspectPackage } from './sparkPackages';
import { canRemove, FAVORITES_STORAGE_KEY, installSkill, readInventory, removeSkill, safeGithubUrl, safeMarketUrl, searchMarket, type SkillReceipt } from './skillMarket';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const file = '/fixtures/clock.spark';
const inspection = { reviewId:'rev-1', review:{archivePath:file, archiveSha256:'abc',
  manifest:{id:'clock', name:'Clock',version:'1',permissions:['net']},
  permissions:[{permission:'net',description:'Outbound network access'}], files:[{path:'index.html',bytes:12}],
  totalBytes:12, warnings:[] }};
const marketId = 'skills-sh:https://example.test#org/repo@clock';
const item = { installId:marketId, name:'Clock',description:'Time helper',source:'org/repo' };
const record: SkillReceipt = { key:'user::openbitfun::clock', name:'Clock', level:'user',sourceSlot:'openbitfun',
  isBuiltin:false, installationId:marketId };

let root: Root;
let el: HTMLDivElement;
let closed: (() => void) | undefined;
let receipt: () => Promise<Partial<HostWindowSummary>>;
let visible: boolean;
beforeEach(() => {
  el = document.createElement('div'); document.body.appendChild(el); root = createRoot(el);
  visible = true;
  receipt = async () => ({label:'spark-pip',kind:'spark-pip',visible});
  vi.stubGlobal('__FLINT_DESKTOP_HOST__',{host:'electron',dialog:{open:vi.fn().mockResolvedValue(file)},
    transport:{listen:(ev: string, fn: () => void) => { if (ev === 'spark-pip-closed') closed=fn; return () => {}; }},
    window:{openAuxiliaryWindow:() => receipt(), listOpenWindows:async () => visible ? [{label:'spark-pip',kind:'spark-pip',visible:true}] : [],
      closeWindowByLabel:async () => { visible=false; closed?.(); return true; }}});
});
afterEach(async () => {
  await act(async () => root.unmount()); el.remove();
  vi.unstubAllGlobals(); vi.restoreAllMocks(); closed=undefined;
});
const render = (ui: ReactNode) => act(async () => { root.render(ui); });
const click = (label: string) => act(async () => {
  const btn = [...document.body.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
  if (!btn) throw new Error('Missing button: ' + label);
  btn.click();
});

describe('Spark permissions and native navigation', () => {
  it('inspects without installing; cancel consumes no approval; confirm sends only the reviewed grant and handle', async () => {
    const invoke = vi.spyOn(daemonSdk.rpc,'invoke').mockResolvedValue(inspection);
    const refresh = vi.fn().mockResolvedValue(undefined);
    await render(<PackageImport onChanged={refresh} />);
    await click('导入 .spark包');
    expect(document.body.textContent).toContain('Outbound network access');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]?.slice(0,2)).toEqual(['flint_spark_bundle_inspect',{request:{archivePath:file}}]);
    await click('取消');
    expect(invoke).toHaveBeenCalledTimes(1);
    await click('导入 .spark包');
    invoke.mockResolvedValueOnce({sparkId:'clock',archiveSha256:'abc'});
    await click('批准以上权限并导入');
    expect(invoke.mock.lastCall?.slice(0,2)).toEqual(['flint_spark_bundle_import',{request:{reviewId:'rev-1',approved:['net']}}]);
    expect(refresh).toHaveBeenCalledOnce();
  });
  it('opens a separate stage surface, renders source as text, and deletes only after a named confirmation', async () => {
    const calls = vi.fn(async (options:{label:string; kind:string}) => ({label:options.label,kind:options.kind,visible:false}));
    const closeWindow = vi.fn().mockResolvedValue(false);
    const listeners = new Map<string,(p: unknown) => void>();
    vi.stubGlobal('__FLINT_DESKTOP_HOST__',{host:'electron',window:{openAuxiliaryWindow:calls,closeWindowByLabel:closeWindow},
      transport:{listen:(ev:string, fn:(p:unknown)=>void) => { listeners.set(ev,fn); return () => listeners.delete(ev); }}});
    const rpc = vi.spyOn(daemonSdk.rpc,'invoke').mockImplementation(async cmd => {
      if (cmd === 'flint_spark_list') return [{id:'clock',icon:'⏱'}];
      if (cmd === 'flint_spark_get') return {id:'clock',name:'Clock',source:{html:'<iframe src="about:blank"></iframe>',css:'body {}'}};
      if (cmd === 'flint_spark_delete') return null;
      throw new Error('Unexpected '+cmd);
    });
    const refresh = vi.fn().mockResolvedValue(undefined);
    const noop = async () => {};
    await render(<SparkRuntimeGrid sparks={[{sparkId:'clock',name:'Clock',status:'idle',pinned:false,pipOpen:false,description:''}]}
      activePipSparkId={null} pipCorner="br" onStart={noop} onStop={noop} onOpenPip={noop} onClosePip={noop} onSnapPip={noop} onChanged={refresh} />);
    await click('独立窗口');
    expect(calls).toHaveBeenCalledWith(expect.objectContaining({label:'spark-window-clock',kind:'auxiliary',alwaysOnTop:false,
      url:'spark://clock.localhost/?surface=stage'}));
    expect(el.querySelector('[data-testid="active-pip-banner"]')).toBeNull();
    await click('源码 / 日志');
    expect(document.querySelector('[role="dialog"] pre')?.textContent).toContain('<iframe');
    expect(document.querySelector('[role="dialog"] iframe')).toBeNull();
    await click('运行日志');
    await act(async () => listeners.get('spark://worker-event:clock')?.({appId:'clock',event:'timer',data:{message:'timer ready'}}));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('timer ready');
    await click('删除Spark');
    expect(rpc.mock.calls.some(([cmd])=>cmd==='flint_spark_delete')).toBe(false);
    await click('取消');
    await click('源码 / 日志'); await click('删除Spark'); await click('确认永久删除');
    expect(rpc.mock.lastCall?.slice(0,2)).toEqual(['flint_spark_delete',{request:{sparkId:'clock'}}]);
    expect(refresh).toHaveBeenCalledOnce();
  });
  it('does not send SSH workspace paths to a local runtime or marketplace', async () => {
    const rpc=vi.spyOn(daemonSdk.rpc,'invoke');
    await render(<SparksScene sessionId={null} workspaceKind="remote" workspacePath="/remote/project" />);
    expect(el.textContent).toContain('远程工作区不支持本机扩展管理');
    expect(rpc).not.toHaveBeenCalled();
  });
  it('refuses an incomplete permission review rather than approving an empty list', async () => {
    vi.spyOn(daemonSdk.rpc,'invoke').mockResolvedValue({...inspection,review:{...inspection.review,permissions:[]}});
    await expect(inspectPackage(file)).rejects.toThrow('权限审阅不完整');
  });
  it('publishes only after the native load and clears a rejected reuse, including invisible receipts', async () => {
    function WindowProbe() {
      const api = useSparkPip();
      return <><button onClick={() => void api.open('clock','Clock').catch(() => {})}>open</button>
        <output>{api.pip?.id || 'none'}</output></>;
    }
    let resolve!: (r: Partial<HostWindowSummary>) => void;
    receipt = () => new Promise(r => { resolve=r; });
    await render(<WindowProbe />); await click('open');
    expect(el.querySelector('output')?.textContent).toBe('none');
    await act(async () => resolve({label:'spark-pip',kind:'spark-pip',visible:true}));
    expect(el.querySelector('output')?.textContent).toBe('clock');
    receipt = async () => { throw new Error('did-fail-load'); };
    await click('open'); expect(el.querySelector('output')?.textContent).toBe('none');
    receipt = async () => ({label:'spark-pip',kind:'spark-pip',visible:false});
    await expect(openSparkWindow('clock','Clock','pip')).rejects.toThrow(/未确认/);
    await expect(openSparkWindow('not/an/id','Bad','window')).rejects.toThrow(/ID/);
    vi.stubGlobal('__FLINT_DESKTOP_HOST__',{host:'electron',window:{}});
    await expect(openSparkWindow('clock','Clock','pip')).rejects.toThrow(/不支持/);
  });
});

describe('marketplace receipts and per-server MCP discovery', () => {
  it('uses qualified source + scope rather than a matching display name, and reports indeterminate installation on timeout', async () => {
    const invoke = vi.spyOn(daemonSdk.rpc,'invoke');
    invoke.mockResolvedValueOnce({skills:[item],sources:[{id:'mirror',name:'Mirror'}],sourceErrors:['Mirror: private-host-error']});
    await render(<SkillMarketPanel scope={{ workspaceId:'ws' }} inventory={{safeRemoval:true,
      skills:[{...record,installationId:'skillhub:https://other.test#clock'}]}} onChanged={async () => {}} />);
    expect(invoke.mock.calls[0]?.slice(0,2)).toEqual(['list_skill_market',{request:{query:'',limit:36,includeDiagnostics:true}}]);
    expect(el.textContent).toContain('Mirror: 来源暂时不可用');
    expect(el.textContent).not.toContain('private-host-error');
    let reject!: (e: Error) => void;
    invoke.mockImplementationOnce(() => new Promise((_,no) => {reject=no;}));
    await click('安装');
    const progress = el.querySelector('[role="progressbar"][aria-label="安装中"]');
    expect(progress).not.toBeNull();
    expect(progress!.hasAttribute('aria-valuenow')).toBe(false);
    expect(invoke.mock.lastCall?.slice(0,2)).toEqual(['download_skill_market',{request:{packageId:marketId,level:'user'}}]);
    await act(async () => reject(new Error('RPC timed out')));
    expect(el.textContent).toContain('后台可能仍在处理');
    expect(el.textContent).not.toContain('已安装');
    await render(<SkillMarketPanel scope={{workspaceId:'ws'}} inventory={{skills:[record],safeRemoval:true}} onChanged={async () => {}} />);
    expect(el.textContent).toContain('已安装');
  });
  it('auto-loads recommendations, filters multiple sources via pills, refreshes, and renders safe detail links', async () => {
    const kejikeItem = {
      installId: 'skillhub:https://skill.kejike.top#kejike--image',
      name: 'Kejike 生图',
      description: '高质量中英文生图技能',
      source: 'https://skill.kejike.top',
      marketName: 'Kejike Skill 库',
      sourceId: 'kejike-skill',
      url: 'https://skill.kejike.top/space/kejike/image',
    };
    const skillsShItem = {
      installId: marketId,
      name: 'Clock',
      description: 'Time helper',
      source: 'org/repo',
      marketName: 'skills.sh',
      sourceId: 'skills-sh',
      url: 'javascript:alert(1)',
    };
    const invoke = vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async (method, params) => {
      if (method === 'get_skill_market_categories') {
        return {
          stats: { total: 11718, featured: 306, primaryCategories: 10 },
          categories: [{ code: 'frontend-design', name: '前端与 UI 设计', color: '#7ef2ff', count: 1106 }],
          hotTags: [{ tag: '前端美化', count: 2215 }],
        };
      }
      if (method === 'get_skill_market_collections') {
        return { collections: [] };
      }
      const req = (params as { request?: { sourceId?: string } })?.request;
      if (req?.sourceId === 'kejike-skill') {
        return { skills: [kejikeItem], sourceErrors: [] };
      }
      if (req?.sourceId === 'skills-sh') {
        return { skills: [skillsShItem], sourceErrors: [] };
      }
      const listCalls = invoke.mock.calls.filter(c => c[0] === 'list_skill_market' && !(c[1] as { request?: { sourceId?: string } })?.request?.sourceId);
      if (listCalls.length <= 1) {
        return { skills: [kejikeItem, skillsShItem], sourceErrors: [] };
      }
      return { skills: [kejikeItem], sourceErrors: [] };
    });
    await render(<SkillMarketPanel scope={{ workspaceId: 'ws' }} inventory={{ safeRemoval: true, skills: [] }} onChanged={async () => {}} />);
    expect(el.textContent).toContain('Kejike 生图');
    expect(el.textContent).toContain('Clock');
    // Raw installId is tucked into title rather than cluttering card text
    expect(el.textContent).not.toContain(kejikeItem.installId);
    expect(el.querySelector(`[title="${kejikeItem.installId}"]`)).not.toBeNull();
    // Safe external detail link renders for https:// URL and is omitted for javascript: URL
    const detailLink = el.querySelector<HTMLAnchorElement>('a[aria-label="查看 Kejike 生图 详情"]');
    expect(detailLink?.getAttribute('href')).toBe('https://skill.kejike.top/space/kejike/image');
    expect(detailLink?.getAttribute('rel')).toContain('noopener');
    expect(el.querySelector('a[aria-label="查看 Clock 详情"]')).toBeNull();
    expect(safeMarketUrl('javascript:alert(1)')).toBeNull();
    expect(safeMarketUrl('https://skill.kejike.top/space/global/demo')).toBe('https://skill.kejike.top/space/global/demo');
    // Source filter pills re-request server with sourceId; switching to skills-sh hides SkillHub filters
    await click('Kejike Skill 库');
    expect(el.textContent).toContain('Kejike 生图');
    expect(el.textContent).not.toContain('Clock');
    expect(el.textContent).toContain('前端与 UI 设计');
    await click('skills.sh');
    expect(el.textContent).toContain('Clock');
    expect(el.textContent).not.toContain('前端与 UI 设计');
    expect(el.textContent).not.toContain('场景装机必备包');
    await click('全部');
    expect(el.textContent).toContain('Kejike 生图');
    // Refresh re-fetches the marketplace
    await click('刷新');
    expect(invoke.mock.calls.some(c => c[0] === 'list_skill_market' && (c[1] as { request?: { sourceId?: string } })?.request?.sourceId === 'skills-sh')).toBe(true);
    expect(invoke.mock.calls.filter(c => c[0] === 'list_skill_market' && !(c[1] as { request?: { sourceId?: string } })?.request?.sourceId).length).toBeGreaterThanOrEqual(2);
    expect(el.textContent).toContain('Kejike 生图');
    expect(el.textContent).not.toContain('Clock');
  });
  it('supports ranking boards, primary category & scene tag filters, featured toggle, IME-safe search, and rich usage guide modal', async () => {
    const richSkill = {
      installId: 'skillhub:https://skill.kejike.top#affaan-m--mailtrap-email-integration',
      name: 'mailtrap-email-integration',
      description: 'Mailtrap 事务邮件集成助手',
      oneLiner: 'Mailtrap 事务邮件集成助手，覆盖沙箱测试与域名核验。',
      author: 'affaan-m',
      stars: 253169,
      featured: true,
      globalRank: 303,
      categoryRank: 30,
      primaryCategory: 'backend-arch',
      primaryCategoryName: '后端与架构',
      useCaseTags: ['后端API', 'API集成'],
      source: 'https://skill.kejike.top',
      marketName: 'Kejike Skill 库',
      sourceId: 'kejike-skill',
      url: 'https://skill.kejike.top/skill/affaan-m--mailtrap-email-integration.html',
    };
    const invoke = vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async (method) => {
      if (method === 'get_skill_market_categories') {
        return {
          stats: { total: 11718, featured: 306, primaryCategories: 10 },
          categories: [{ code: 'backend-arch', name: '后端与架构', color: '#5b8cff', count: 1651 }],
          hotTags: [{ tag: '后端API', count: 2175 }],
        };
      }
      if (method === 'get_skill_market_collections') {
        return { collections: [] };
      }
      if (method === 'get_skill_market_detail') {
        return {
          slug: 'affaan-m--mailtrap-email-integration',
          displayName: 'mailtrap-email-integration',
          author: 'affaan-m',
          repo: 'affaan-m/ecc',
          stars: 253169,
          featured: true,
          globalRank: 303,
          categoryRank: 30,
          primaryCategoryName: '后端与架构',
          oneLiner: 'Mailtrap 事务邮件集成助手，覆盖沙箱测试与域名核验。',
          summaryZh: '由 affaan-m 维护的 Mailtrap 专项技能。',
          installCmd: 'npx skills add affaan-m/ecc --skill mailtrap-email-integration',
          detailUrl: 'https://skill.kejike.top/space/affaan-m/mailtrap-email-integration',
          githubUrl: 'https://github.com/affaan-m/ecc',
          guide: {
            whenToUse: ['需要集成事务邮件发送与沙箱测试时'],
            highlights: ['覆盖域名核验与 API 鉴权'],
            quickStart: ['执行 `npx skills add affaan-m/ecc --skill mailtrap-email-integration` 安装'],
            samplePrompt: '请使用 mailtrap 技能帮我接入事务邮件发送。',
          },
          relatedSkills: [{ slug: 'openclaw--acp-router', displayName: 'acp-router', stars: 389000, categoryRank: 2 }],
        };
      }
      return { skills: [richSkill], sourceErrors: [] };
    });

    await render(<SkillMarketPanel scope={{ workspaceId: 'ws' }} inventory={{ safeRemoval: true, skills: [] }} onChanged={async () => {}} />);
    expect(el.textContent).toContain('11,718 技能 · 10 大分类');
    expect(el.textContent).toContain('后端与架构');
    expect(el.textContent).toContain('#30');

    const clickContaining = (label: string) => act(async () => {
      const btn = [...document.body.querySelectorAll('button')].find(b => b.textContent?.includes(label));
      if (!btn) throw new Error('Missing button containing: ' + label);
      btn.click();
    });

    // Switch ranking board to featured
    await clickContaining('官方精选');
    expect(invoke.mock.calls.some(c => c[0] === 'list_skill_market' && (c[1] as { request?: { featured?: boolean } })?.request?.featured === true)).toBe(true);

    // Filter by category
    await clickContaining('后端与架构');
    expect(invoke.mock.calls.some(c => c[0] === 'list_skill_market' && (c[1] as { request?: { category?: string } })?.request?.category === 'backend-arch')).toBe(true);

    // Filter by scene tag
    await clickContaining('后端API');
    expect(invoke.mock.calls.some(c => c[0] === 'list_skill_market' && (c[1] as { request?: { tag?: string } })?.request?.tag === '后端API')).toBe(true);

    // Open rich detail guide modal (Base UI Dialog portals into document.body)
    await clickContaining('使用介绍');
    expect(document.body.textContent).toContain('什么时候用它');
    expect(document.body.textContent).toContain('需要集成事务邮件发送与沙箱测试时');
    expect(document.body.textContent).toContain('示例提问词（复制即用）');
    expect(document.body.textContent).toContain('请使用 mailtrap 技能帮我接入事务邮件发送。');
    expect(document.body.textContent).toContain('同类 Top 推荐');
    expect(document.body.textContent).toContain('acp-router');
    const ghLink = [...document.body.querySelectorAll('a')].find(a => a.textContent?.includes('GitHub 源码'));
    expect(ghLink?.getAttribute('href')).toBe('https://github.com/affaan-m/ecc');

    // Cross-scope installed hint when installed at project level while viewing user level
    await render(
      <SkillMarketPanel
        scope={{ workspaceId: 'ws' }}
        inventory={{ safeRemoval: true, skills: [{ ...record, level: 'project', installationId: richSkill.installId }] }}
        onChanged={async () => {}}
      />,
    );
    expect(el.textContent).toContain('项目级已装');
  });
  it('supports single-source pagination load-more, starter packs batch install abort on timeout, and favorites persistence', async () => {
    const first = {
      installId: 'skillhub:https://skill.kejike.top#vercel-labs--find-skills',
      name: 'find-skills',
      description: '发现并安装 Agent 技能',
      source: 'https://skill.kejike.top',
      marketName: 'Kejike Skill 库',
      sourceId: 'kejike-skill',
      stars: 3300000,
      globalRank: 1,
    };
    const second = {
      installId: 'skillhub:https://skill.kejike.top#anthropics--frontend-design',
      name: 'frontend-design',
      description: '前端精工设计技能',
      source: 'https://skill.kejike.top',
      marketName: 'Kejike Skill 库',
      sourceId: 'kejike-skill',
      stars: 866800,
      globalRank: 4,
    };
    let downloadCalls = 0;
    const invoke = vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async (method, params) => {
      if (method === 'get_skill_market_categories') {
        return {
          stats: { total: 11718, featured: 306, primaryCategories: 10 },
          categories: [{ code: 'automation-tools', name: '效率与自动化', color: '#8ac5c0', count: 1356 }],
          hotTags: [{ tag: 'AI智能体', count: 1848 }],
        };
      }
      if (method === 'get_skill_market_collections') {
        return {
          collections: [{
            id: 'starter-essentials',
            name: '新机必装 5 件套',
            badge: '入门推荐',
            color: '#7ef2ff',
            desc: '覆盖找技能与代码审查',
            count: 2,
            skills: [
              { slug: 'vercel-labs--find-skills', displayName: 'find-skills', oneLiner: '智能找技能', stars: 3300000 },
              { slug: 'anthropics--frontend-design', displayName: 'frontend-design', oneLiner: '前端设计', stars: 866800 },
            ],
          }],
        };
      }
      if (method === 'download_skill_market') {
        downloadCalls += 1;
        throw new Error('RPC timed out');
      }
      const req = (params as { request?: { page?: number } })?.request;
      if (req?.page === 1) {
        return { skills: [second], sourceErrors: [], sources: [{ id: 'kejike-skill', name: 'Kejike Skill 库' }], total: 2, page: 1, hasMore: false };
      }
      return { skills: [first], sourceErrors: [], sources: [{ id: 'kejike-skill', name: 'Kejike Skill 库' }], total: 2, page: 0, hasMore: true };
    });

    await render(<SkillMarketPanel scope={{ workspaceId: 'ws' }} inventory={{ safeRemoval: true, skills: [] }} onChanged={async () => {}} />);
    // Selecting a single SkillHub source must keep Load More available
    await click('Kejike Skill 库');
    expect(el.textContent).toContain('新机必装 5 件套');
    expect(el.textContent).toContain('加载更多');

    const loadMoreBtn = [...el.querySelectorAll('button')].find(b => b.textContent?.includes('加载更多'));
    expect(loadMoreBtn).toBeDefined();
    await act(async () => { loadMoreBtn!.click(); });
    expect(invoke.mock.calls.some(c =>
      c[0] === 'list_skill_market' &&
      (c[1] as { request?: { page?: number; sourceId?: string } })?.request?.page === 1 &&
      (c[1] as { request?: { page?: number; sourceId?: string } })?.request?.sourceId === 'kejike-skill',
    )).toBe(true);
    expect(el.textContent).toContain('find-skills');
    expect(el.textContent).toContain('frontend-design');

    // Toggle favorite on first card
    const favBtn = el.querySelector<HTMLButtonElement>('button[aria-label="收藏 find-skills"]');
    expect(favBtn).not.toBeNull();
    await act(async () => { favBtn!.click(); });
    expect(window.localStorage?.getItem(FAVORITES_STORAGE_KEY)).toContain('find-skills');

    // Starter pack batch install aborts on timeout and sets uncertain state
    const colBtn = [...el.querySelectorAll('button')].find(b => b.textContent?.includes('新机必装 5 件套'));
    expect(colBtn).toBeDefined();
    await act(async () => { colBtn!.click(); });
    const batchBtn = [...document.body.querySelectorAll('button')].find(b => b.textContent?.includes('一键安装未装技能 (2)'));
    expect(batchBtn).toBeDefined();
    await act(async () => { batchBtn!.click(); });
    expect(downloadCalls).toBe(1);
    expect(el.textContent).toContain('后台可能仍在处理');
    expect(el.textContent).toContain('核实安装清单');
    window.localStorage?.removeItem(FAVORITES_STORAGE_KEY);
  });
  it('validates GitHub links strictly with safeGithubUrl', () => {
    expect(safeGithubUrl('https://github.com/acme/repo')).toBe('https://github.com/acme/repo');
    expect(safeGithubUrl('https://github.com/acme/repo/tree/main/skill')).toBe('https://github.com/acme/repo/tree/main/skill');
    for (const bad of [
      'http://github.com/acme/repo',
      'https://evil.com/acme/repo',
      'https://user:pass@github.com/acme/repo',
      'https://github.com/acme/repo?tab=readme',
      'https://github.com/acme/../other',
      'https://github.com/acme/%2e%2e/other',
      'https://github.com/only-one-segment',
    ]) {
      expect(safeGithubUrl(bad)).toBeNull();
    }
  });
  it('keeps the source scoped on empty results and never replays a private query when switching back', async () => {
    const sources = [{ id: 'private', name: 'Private' }, { id: 'public', name: 'Public' }];
    const invoke = vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async (method, params) => {
      const req = (params as { request?: { sourceId?: string; query?: string } })?.request;
      if (method === 'search_skill_market' && req?.sourceId === 'private' && req?.query === 'private-query') {
        const searchCalls = invoke.mock.calls.filter(c => c[0] === 'search_skill_market');
        return searchCalls.length >= 2
          ? { sources, skills: [], sourceErrors: ['Private: private-query'] }
          : { sources, skills: [], sourceErrors: [] };
      }
      if (method === 'list_skill_market' && req?.sourceId === 'private') {
        return { sources, skills: [], sourceErrors: [] };
      }
      if (method === 'list_skill_market' && !req?.sourceId) {
        return { sources, skills: [{ ...item, sourceId: 'public' }], sourceErrors: [] };
      }
      return { sources, skills: [], sourceErrors: [] };
    });
    await render(<SkillMarketPanel scope={{}} inventory={null} onChanged={async () => {}} />);
    await click('Private');
    const input = el.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'private-query');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('搜索市场');
    await click('刷新');
    const searchCalls = invoke.mock.calls.filter(c => c[0] === 'search_skill_market');
    expect(searchCalls).toHaveLength(2);
    for (const call of searchCalls) {
      expect(call.slice(0, 2)).toEqual(['search_skill_market', {request: {
        sourceId: 'private', query: 'private-query', limit: 36, includeDiagnostics: true,
      }}]);
    }
    expect(el.textContent).not.toContain('private-query');
    expect(el.textContent).not.toContain('没有匹配');
    await click('全部');
    expect(invoke.mock.lastCall?.slice(0, 2)).toEqual(['list_skill_market', {request: {
      query: '', limit: 36, includeDiagnostics: true,
    }}]);
    expect(input.value).toBe('');
  });
  it('rejects credentialed, off-origin and out-of-root links and malformed result fields', async () => {
    const id = 'skillhub:https://hub.example/root#team--review';
    for (const url of ['https://user:pass@hub.example/root/a', 'https://other.example/root/a',
      'https://hub.example/root/../a', 'https://hub.example/root2/a', 'https://hub.example/root/a?token=x']) {
      expect(safeMarketUrl(url, id)).toBeNull();
    }
    const invoke = vi.spyOn(daemonSdk.rpc, 'invoke').mockResolvedValue({ skills: [{ ...item, marketName: {} }], sourceErrors: [] });
    await expect(searchMarket('test', { sourceId: ' ' })).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    await expect(searchMarket('test')).rejects.toThrow(/无效/);
  });
  it('keeps complete locale keys and accessible labels with skill names', () => {
    for (const copy of Object.values(marketCopy)) {
      expect(Object.keys(copy).sort()).toEqual(Object.keys(marketCopy['en-US']).sort());
      for (const entry of Object.values(copy)) {
        if (typeof entry === 'string') expect(entry.trim()).not.toBe('');
      }
      expect(copy.detailLabel('Clock')).toContain('Clock');
      expect(copy.received('Clock')).toContain('Clock');
      expect(copy.favoriteLabel('Clock')).toContain('Clock');
      expect(copy.unfavoriteLabel('Clock')).toContain('Clock');
      expect(copy.keywordLabel('Clock')).toContain('Clock');
      expect(copy.batchInstallDone('Clock', 1, 2)).toContain('Clock');
      expect(copy.skillsSummary('10')).toContain('10');
      expect(copy.matchedCount('5')).toContain('5');
      expect(copy.itemCount(3)).toContain('3');
      expect(copy.globalRankBadge(7)).toContain('7');
      expect(copy.loadMoreProgress('12', '24')).toContain('12');
      expect(copy.targetLocation('User')).toContain('User');
      expect(copy.installMissingCount(2)).toContain('2');
      expect(copy.subTabInstalled(4)).toContain('4');
      expect(copy.installSelectedCount(3)).toContain('3');
      expect(copy.packProgress(1, 5)).toContain('1');
      expect(copy.backToPrevSkill('Clock')).toContain('Clock');
      expect(copy.categoryRankBadge(2)).toContain('2');
      expect(copy.featuredRankBadge(4)).toContain('4');
      expect(copy.resultsHeading('18')).toContain('18');
      expect(copy.subCategoryCount(6)).toContain('6');
      expect(copy.featuredCountBadge(9)).toContain('9');
    }
  });
  it('does not confuse a real source named all with the all-sources control', async () => {
    const sources = [{ id: 'all', name: 'Private' }];
    const invoke = vi.spyOn(daemonSdk.rpc, 'invoke').mockResolvedValue({ sources, skills: [], sourceErrors: [] });
    await render(<SkillMarketPanel scope={{}} inventory={null} onChanged={async () => {}} />);
    await click('Private');
    await click('刷新');
    expect(invoke.mock.lastCall?.[1]).toEqual({ request: { query: '', limit: 36, includeDiagnostics: true, sourceId: 'all' } });
    await click('全部');
    expect(invoke.mock.lastCall?.[1]).toEqual({ request: { query: '', limit: 36, includeDiagnostics: true } });
  });
  it('localizes loading failures in all three locales without leaking raw errors or refetching', async () => {
    const invoke = vi.spyOn(daemonSdk.rpc, 'invoke').mockRejectedValue(new Error('sensitive-host-error'));
    const previous = useSettingsConfigStore.getState().locale;
    try {
      await render(<SkillMarketPanel scope={{}} inventory={null} onChanged={async () => {}} />);
      expect(el.textContent).toContain('市场暂时不可用');
      await act(async () => useSettingsConfigStore.setState({ locale: 'en-US' }));
      expect(el.textContent).toContain('Marketplace unavailable');
      await act(async () => useSettingsConfigStore.setState({ locale: 'zh-TW' }));
      expect(el.textContent).toContain('市集暫時無法使用');
      expect(el.textContent).not.toContain('sensitive-host-error');
      expect(invoke).toHaveBeenCalledOnce();
    } finally {
      await act(async () => useSettingsConfigStore.setState({ locale: previous }));
    }
  });
  it('forwards optional sourceId to list_skill_market and search_skill_market when provided', async () => {
    const invoke = vi.spyOn(daemonSdk.rpc, 'invoke').mockResolvedValue({ skills: [], sourceErrors: [] });
    await searchMarket('', { sourceId: 'kejike-skill' });
    expect(invoke.mock.calls[0]?.slice(0, 2)).toEqual([
      'list_skill_market',
      { request: { query: '', limit: 36, includeDiagnostics: true, sourceId: 'kejike-skill' } },
    ]);
    await searchMarket('生图', { sourceId: 'kejike-skill' });
    expect(invoke.mock.calls[1]?.slice(0, 2)).toEqual([
      'search_skill_market',
      { request: { query: '生图', limit: 36, includeDiagnostics: true, sourceId: 'kejike-skill' } },
    ]);
  });
  it('requires a provider-qualified package, sends the exact project scope and checks the installation receipt', async () => {
    const invoke = vi.spyOn(daemonSdk.rpc,'invoke').mockResolvedValue({package:marketId,level:'project',installedSkills:['clock']});
    const scope = {workspacePath:'/fixture',workspaceId:'ws'};
    await expect(installSkill({...item,installId:'/untrusted/path'},'project',scope)).rejects.toThrow(/来源/);
    await expect(installSkill(item,'project',{})).rejects.toThrow(/目标项目/);
    expect(invoke).not.toHaveBeenCalled();
    await installSkill(item,'project',scope);
    expect(invoke.mock.lastCall?.slice(0,2)).toEqual(['download_skill_market',{request:{level:'project',packageId:marketId,...scope}}]);
    invoke.mockResolvedValue({package:'different',level:'project',installedSkills:['clock']});
    await expect(installSkill(item,'project',scope)).rejects.toThrow(/安装回执/);
  });
  it('disables removal on old hosts, builtins and unowned files; rechecks import identity at confirmation', async () => {
    expect(canRemove(record,false)).toBe(false);
    expect(canRemove({...record,isBuiltin:true},true)).toBe(false);
    expect(canRemove({...record,installationId:undefined},true)).toBe(false);
    const invoke = vi.spyOn(daemonSdk.rpc,'invoke').mockResolvedValueOnce([record]);
    expect((await readInventory({})).safeRemoval).toBe(false);
    const imported = {...record,installationId:undefined, importOrigin:{importId:'import-A'}};
    invoke.mockResolvedValueOnce({importOperationsVersion:3,skills:[{...imported,importOrigin:{importId:'import-B'}}]});
    await expect(removeSkill(imported,{})).rejects.toThrow(/来源已变化/);
    expect(invoke.mock.calls.some(([cmd]) => cmd === 'delete_skill')).toBe(false);
    invoke.mockResolvedValueOnce({importOperationsVersion:3,skills:[imported]}).mockResolvedValueOnce('deleted');
    await removeSkill(imported,{workspaceId:'ws'});
    expect(invoke.mock.lastCall?.slice(0,2)).toEqual(['delete_skill',{request:{skillKey:imported.key,expectedImportId:'import-A',workspaceId:'ws'}}]);
  });
  it('requests live tools for the selected connected server, labels cached tools and ignores replaced reads', async () => {
    let resolve!: (value: unknown) => void;
    const invoke = vi.spyOn(daemonSdk.rpc,'invoke').mockImplementationOnce(() => new Promise(r => {resolve=r;}));
    await render(<McpTools id="first" connected />);
    expect(invoke.mock.calls[0]?.[1]).toEqual({request:{serverId:'first',refresh:true}});
    invoke.mockResolvedValueOnce([{serverId:'second',name:'docs-list'}]);
    await render(<McpTools id="second" connected={false} />);
    await act(async () => resolve([{serverId:'first',name:'stale-tool'}]));
    expect(el.textContent).toContain('离线缓存');
    expect(el.textContent).toContain('docs-list'); expect(el.textContent).not.toContain('stale-tool');
  });
  it('triggers debounced search after IME compositionEnd without duplicate requests during composition', async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.spyOn(daemonSdk.rpc, 'invoke').mockResolvedValue({ skills: [], sourceErrors: [] });
      await render(<SkillMarketPanel scope={{}} inventory={null} onChanged={async () => {}} />);
      const input = el.querySelector('input')!;
      await act(async () => {
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '生图');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(invoke.mock.calls.filter(c => c[0] === 'search_skill_market')).toHaveLength(0);

      await act(async () => {
        input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '生图' }));
      });
      expect(invoke.mock.calls.filter(c => c[0] === 'search_skill_market')).toHaveLength(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(320);
      });
      expect(invoke.mock.calls.filter(c => c[0] === 'search_skill_market')).toHaveLength(1);
      expect(invoke.mock.lastCall?.slice(0, 2)).toEqual([
        'search_skill_market',
        { request: { query: '生图', limit: 36, includeDiagnostics: true } },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('re-fetches categories and collections when returning to a source after another source failed', async () => {
    const hubA = {
      installId: 'skillhub:https://hub-a.example#team--alpha',
      name: 'Alpha',
      description: 'Alpha skill',
      source: 'https://hub-a.example',
      marketName: 'Hub A',
      sourceId: 'hub-a',
    };
    const hubB = {
      installId: 'skillhub:https://hub-b.example#team--beta',
      name: 'Beta',
      description: 'Beta skill',
      source: 'https://hub-b.example',
      marketName: 'Hub B',
      sourceId: 'hub-b',
    };
    const sources = [
      { id: 'hub-a', name: 'Hub A' },
      { id: 'hub-b', name: 'Hub B' },
    ];
    let catCallsA = 0;
    let colCallsA = 0;
    vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async (method, params) => {
      const req = (params as { request?: { sourceId?: string } })?.request;
      if (method === 'get_skill_market_categories') {
        if (req?.sourceId === 'hub-b') throw new Error('hub-b categories down');
        catCallsA += 1;
        return {
          stats: { total: 10, featured: 2, primaryCategories: 1 },
          categories: [{ code: 'ops', name: '运维自动化', color: '#5b8cff', count: 10 }],
          hotTags: [],
        };
      }
      if (method === 'get_skill_market_collections') {
        if (req?.sourceId === 'hub-b') throw new Error('hub-b collections down');
        colCallsA += 1;
        return {
          collections: [{
            id: 'pack-a',
            name: '运维必备包',
            count: 1,
            skills: [{ slug: 'team--alpha', displayName: 'Alpha' }],
          }],
        };
      }
      if (req?.sourceId === 'hub-a') return { skills: [hubA], sourceErrors: [], sources };
      if (req?.sourceId === 'hub-b') return { skills: [hubB], sourceErrors: [], sources };
      return { skills: [hubA, hubB], sourceErrors: [], sources };
    });

    await render(<SkillMarketPanel scope={{ workspaceId: 'ws' }} inventory={{ safeRemoval: true, skills: [] }} onChanged={async () => {}} />);
    await click('Hub A');
    expect(el.textContent).toContain('运维自动化');
    expect(el.textContent).toContain('运维必备包');
    const prevCatA = catCallsA;
    const prevColA = colCallsA;

    await click('Hub B');
    expect(el.textContent).not.toContain('运维自动化');
    expect(el.textContent).not.toContain('运维必备包');

    await click('Hub A');
    expect(catCallsA).toBe(prevCatA + 1);
    expect(colCallsA).toBe(prevColA + 1);
    expect(el.textContent).toContain('运维自动化');
    expect(el.textContent).toContain('运维必备包');
  });
  it('preserves featuredOnly when switching from featured board to stars board', async () => {
    const rich = {
      installId: 'skillhub:https://skill.kejike.top#team--starred',
      name: 'Starred',
      description: 'Top starred',
      source: 'https://skill.kejike.top',
      marketName: 'Kejike',
      sourceId: 'kejike',
      featured: true,
      stars: 100,
    };
    const invoke = vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async (method) => {
      if (method === 'get_skill_market_categories') {
        return {
          stats: { total: 5, featured: 2, primaryCategories: 1 },
          categories: [{ code: 'backend-arch', name: '后端与架构', color: '#5b8cff', count: 5 }],
          hotTags: [],
        };
      }
      if (method === 'get_skill_market_collections') return { collections: [] };
      return { skills: [rich], sourceErrors: [] };
    });

    await render(<SkillMarketPanel scope={{ workspaceId: 'ws' }} inventory={{ safeRemoval: true, skills: [] }} onChanged={async () => {}} />);
    const clickContaining = (label: string) => act(async () => {
      const btn = [...el.querySelectorAll('button')].find(b => b.textContent?.includes(label));
      if (!btn) throw new Error('Missing button containing: ' + label);
      btn.click();
    });

    await clickContaining('官方精选');
    await clickContaining('星标人气');
    await clickContaining('后端与架构');
    expect(invoke.mock.lastCall?.slice(0, 2)).toEqual([
      'list_skill_market',
      { request: { query: '', limit: 36, includeDiagnostics: true, category: 'backend-arch', sort: 'stars', featured: true } },
    ]);
  });
  it('unions source pills when appending pagination results', async () => {
    const first = {
      installId: 'skillhub:https://hub.example#team--one',
      name: 'One',
      description: 'First',
      source: 'https://hub.example',
      marketName: 'Hub One',
      sourceId: 'hub-1',
    };
    const second = {
      installId: 'skillhub:https://hub.example#team--two',
      name: 'Two',
      description: 'Second',
      source: 'https://hub.example',
      marketName: 'Hub Two',
      sourceId: 'hub-2',
    };
    vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async (method, params) => {
      if (method === 'get_skill_market_categories') return { categories: [], hotTags: [] };
      if (method === 'get_skill_market_collections') return { collections: [] };
      const req = (params as { request?: { page?: number } })?.request;
      if (req?.page === 1) {
        return {
          skills: [second],
          sourceErrors: [],
          sources: [{ id: 'hub-2', name: 'Hub Two' }],
          total: 2,
          page: 1,
          hasMore: false,
        };
      }
      return {
        skills: [first],
        sourceErrors: [],
        sources: [
          { id: 'hub-1', name: 'Hub One' },
          { id: 'skills-sh', name: 'skills.sh' },
        ],
        total: 2,
        page: 0,
        hasMore: true,
      };
    });

    await render(<SkillMarketPanel scope={{ workspaceId: 'ws' }} inventory={{ safeRemoval: true, skills: [] }} onChanged={async () => {}} />);
    const loadMoreBtn = [...el.querySelectorAll('button')].find(b => b.textContent?.includes('加载更多'));
    expect(loadMoreBtn).toBeDefined();
    await act(async () => { loadMoreBtn!.click(); });
    const filterGroup = el.querySelector('[aria-label="按市场来源筛选"]');
    expect(filterGroup?.textContent).toContain('Hub One');
    expect(filterGroup?.textContent).toContain('skills.sh');
    expect(filterGroup?.textContent).toContain('Hub Two');
  });
  it('supports Skill Store v2 channels, sub-category drill-down, full-width detail navigation stack, selective pack install, and hide-installed filter', async () => {
    const skills = [1, 2, 3, 4].map(n => ({
      installId: `skillhub:https://skill.kejike.top#acme--skill-${n}`,
      name: `skill-${n}`,
      description: `Skill ${n} description`,
      oneLiner: `技能 ${n} 一句话简介`,
      author: 'acme',
      stars: 5000 - n * 500,
      featured: n <= 2,
      globalRank: n,
      categoryRank: n,
      primaryCategory: 'frontend-design',
      primaryCategoryName: '前端与 UI 设计',
      subCategory: 'smp_frontend',
      subCategoryName: '前端工程',
      source: 'https://skill.kejike.top',
      marketName: 'Kejike Skill 库',
      sourceId: 'kejike-skill',
    }));
    const installedIds: string[] = [];
    const invoke = vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async (method, params) => {
      if (method === 'get_skill_market_categories') {
        return {
          stats: { total: 11718, featured: 306, primaryCategories: 10, subCategories: 44 },
          categories: [{
            code: 'frontend-design',
            name: '前端与 UI 设计',
            color: '#7ef2ff',
            desc: 'React / Vue / CSS / UI 系统',
            count: 1106,
            featuredCount: 5,
            subCategories: [
              { code: 'smp_frontend', name: '前端工程', count: 357 },
              { code: 'smp_design', name: 'UI 设计系统', count: 210 },
            ],
            topSkills: [
              { slug: 'acme--skill-1', displayName: 'skill-1', oneLiner: '技能 1 简介', stars: 4500, globalRank: 1, categoryRank: 1, featured: true },
            ],
          }],
          hotTags: [{ tag: '前端美化', count: 2215 }],
        };
      }
      if (method === 'get_skill_market_collections') {
        return {
          collections: [{
            id: 'fe-pack',
            name: '前端精工套件',
            badge: '前端必装',
            color: '#7ef2ff',
            desc: '覆盖前端开发与组件设计',
            count: 2,
            skills: [
              { slug: 'acme--skill-1', displayName: 'skill-1', oneLiner: '技能 1 简介', stars: 4500 },
              { slug: 'acme--skill-2', displayName: 'skill-2', oneLiner: '技能 2 简介', stars: 4000 },
            ],
          }],
        };
      }
      if (method === 'get_skill_market_detail') {
        const req = (params as { request?: { installId?: string } })?.request;
        if (req?.installId?.endsWith('#acme--skill-2')) {
          return {
            slug: 'acme--skill-2',
            displayName: 'skill-2',
            author: 'acme',
            stars: 4000,
            globalRank: 2,
            primaryCategory: 'frontend-design',
            primaryCategoryName: '前端与 UI 设计',
            oneLiner: '技能 2 详情简介',
            guide: { whenToUse: ['需要技能 2 时'], samplePrompt: '请使用 skill-2' },
            relatedSkills: [],
          };
        }
        return {
          slug: 'acme--skill-1',
          displayName: 'skill-1',
          author: 'acme',
          stars: 4500,
          globalRank: 1,
          categoryRank: 1,
          primaryCategory: 'frontend-design',
          primaryCategoryName: '前端与 UI 设计',
          oneLiner: '技能 1 详情简介',
          guide: {
            whenToUse: ['构建现代前端界面时'],
            highlights: ['支持暗黑模式与高刷屏'],
            quickStart: ['一键安装后直接对话触发'],
            samplePrompt: '请用 skill-1 设计一个商店界面。',
          },
          relatedSkills: [{ slug: 'acme--skill-2', displayName: 'skill-2', stars: 4000, oneLiner: '技能 2' }],
        };
      }
      if (method === 'download_skill_market') {
        const req = (params as { request?: { packageId?: string; level?: string } })?.request;
        if (req?.packageId) installedIds.push(req.packageId);
        return { package: req?.packageId, level: req?.level ?? 'user', installedSkills: ['ok'] };
      }
      return { skills, sourceErrors: [], total: 4, page: 0, hasMore: false };
    });

    await render(
      <SkillMarketPanel
        scope={{ workspaceId: 'ws' }}
        inventory={{ safeRemoval: true, skills: [{ ...record, level: 'user', installationId: skills[0]!.installId }] }}
        onChanged={async () => {}}
      />,
    );

    // 1. Discover home renders Top Podium, 10 Domains map & Starter Packs
    expect(el.textContent).toContain('全站热榜 Top 速览');
    expect(el.textContent).toContain('10 大领域能力地图');
    expect(el.textContent).toContain('前端精工套件');

    // 2. Toggle "仅看未装" hides already-installed skill-1 from catalog
    const hideInstalledBtn = el.querySelector<HTMLButtonElement>('button[role="switch"]');
    expect(hideInstalledBtn).not.toBeNull();
    await act(async () => { hideInstalledBtn!.click(); });
    expect(el.querySelector(`[data-market-item="${skills[0]!.installId}"]`)).toBeNull();
    expect(el.querySelector(`[data-market-item="${skills[1]!.installId}"]`)).not.toBeNull();
    await act(async () => { hideInstalledBtn!.click(); });

    const clickContaining = (label: string) => act(async () => {
      const btn = [...el.querySelectorAll('button')].find(b => b.textContent?.includes(label));
      if (!btn) throw new Error('Missing button containing: ' + label);
      btn.click();
    });

    // 3. Rankings Arena + Category Leaders (zero extra RPCs)
    await clickContaining('排行榜专场');
    expect(el.querySelector('[data-testid="rankings-arena-view"]')).not.toBeNull();
    const callsBeforeLeaders = invoke.mock.calls.length;
    await clickContaining('各领域冠军');
    expect(invoke.mock.calls.length).toBe(callsBeforeLeaders);
    expect(el.textContent).toContain('skill-1');

    // 4. Category Hub + 44 Sub-Categories drill-down forwards subCategory to RPC
    await clickContaining('前端与 UI 设计');
    expect(el.querySelector('[data-testid="category-hub-view"]')).not.toBeNull();
    await clickContaining('前端工程');
    expect(invoke.mock.calls.some(c =>
      c[0] === 'list_skill_market' &&
      (c[1] as { request?: { category?: string; subCategory?: string } })?.request?.category === 'frontend-design' &&
      (c[1] as { request?: { subCategory?: string } })?.request?.subCategory === 'smp_frontend',
    )).toBe(true);

    // 5. Independent Full-Width Detail View + Related Skill Navigation Stack + Back
    await clickContaining('使用介绍');
    expect(el.querySelector('[data-testid="skill-detail-page"]')).not.toBeNull();
    expect(el.textContent).toContain('构建现代前端界面时');
    await clickContaining('skill-2');
    expect(el.textContent).toContain('需要技能 2 时');
    expect(el.textContent).toContain('返回 skill-1');
    await clickContaining('返回 skill-1');
    expect(el.textContent).toContain('构建现代前端界面时');
    await clickContaining('返回列表');
    expect(el.querySelector('[data-testid="skill-detail-page"]')).toBeNull();

    // 6. Starter Packs Workbench selective checkbox install (only skill-2 is missing; skill-1 already installed)
    await clickContaining('装机必备包');
    expect(el.querySelector('[data-testid="starter-packs-view"]')).not.toBeNull();
    expect(el.textContent).toContain('一键安装未装技能 (1)');
    const checkbox2 = el.querySelector<HTMLButtonElement>('button[role="checkbox"][aria-label="skill-2"]');
    expect(checkbox2?.getAttribute('aria-checked')).toBe('true');
    await act(async () => { checkbox2!.click(); });
    expect(el.textContent).toContain('安装选中技能 (0)');
    await act(async () => { checkbox2!.click(); });
    await clickContaining('一键安装未装技能 (1)');
    expect(installedIds).toEqual([skills[1]!.installId]);
  });
});
