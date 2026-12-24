// @vitest-environment jsdom

import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Button, Disclosure, Input, Switch } from '@openbitfun/ui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigActionBar,
  ConfigDisclosureGroup,
  ConfigPageContent,
  ConfigPageLayout,
  ConfigPageRow,
  ConfigPageSection,
  ConfigPageSearchProvider,
} from './index';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function SampleSettingsPage({
  query,
  mode = 'filter',
  onClear,
}: {
  query: string;
  mode?: 'filter' | 'highlight';
  onClear?: () => void;
}) {
  const [controlledOpen, setControlledOpen] = useState(false);

  return (
    <ConfigPageSearchProvider query={query} mode={mode} onClear={onClear}>
      <ConfigPageLayout>
        <ConfigPageContent>
          <ConfigPageSection title="网络代理">
            <ConfigPageRow label="启用代理" description="全局代理总开关">
              <Switch aria-label="启用代理" />
            </ConfigPageRow>
            <ConfigPageRow label="代理地址" description="支持 HTTP / SOCKS5">
              <Input aria-label="代理地址" placeholder="http://127.0.0.1:7890" />
            </ConfigPageRow>
            <ConfigPageRow label="应用更改" data-settings-search-preserve="true">
              <span role="status">未保存</span>
              <Button size="sm" variant="primary">保存更改</Button>
            </ConfigPageRow>
            <ConfigActionBar
              status="unsaved"
              onSave={() => {}}
              onDiscard={() => {}}
            />
          </ConfigPageSection>

          <Disclosure summary="高级：向量检索配置">
            <ConfigPageSection bodySurface={false} title="Chief 向量">
              <ConfigPageRow label="向量维度" description="设置 Embedding 维度">
                <Input aria-label="向量维度" placeholder="1024" />
              </ConfigPageRow>
              <ConfigPageRow label="服务地址" description="本地 Ollama 地址">
                <Input aria-label="服务地址" placeholder="http://127.0.0.1:11434/v1" />
              </ConfigPageRow>
            </ConfigPageSection>
          </Disclosure>

          <ConfigDisclosureGroup
            title="高级超时设置"
            open={controlledOpen}
            onOpenChange={setControlledOpen}
          >
            <ConfigPageSection bodySurface={false} title="流式超时">
              <ConfigPageRow label="首字节超时 (TTFT)" description="等待首包的最大秒数">
                <Input aria-label="首字节超时" placeholder="60" />
              </ConfigPageRow>
            </ConfigPageSection>
          </ConfigDisclosureGroup>
        </ConfigPageContent>
      </ConfigPageLayout>
    </ConfigPageSearchProvider>
  );
}

describe('ConfigPageLayout row-level search filter & Disclosure auto-expand', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('filters non-matching rows, highlights matching rows, auto-expands Disclosure, and restores on clear', () => {
    act(() => root.render(<SampleSettingsPage query="" />));

    const disclosures = container.querySelectorAll<HTMLElement>('[data-openbitfun-component="disclosure"]');
    expect(disclosures).toHaveLength(2);
    expect(disclosures[0].getAttribute('data-open')).toBe('false');
    expect(disclosures[1].getAttribute('data-open')).toBe('false');

    // 搜索位于未受控 Disclosure 内部的「向量维度」
    act(() => root.render(<SampleSettingsPage query="向量维度" />));

    expect(disclosures[0].getAttribute('data-open')).toBe('true');
    expect(disclosures[1].getAttribute('data-open')).toBe('false');
    expect(disclosures[1].getAttribute('data-settings-search-hidden')).toBe('true');

    const rows = Array.from(container.querySelectorAll<HTMLElement>('.openbitfun-config-page-row'));
    const vectorDimRow = rows.find((row) => row.textContent?.includes('向量维度'))!;
    const proxyRow = rows.find((row) => row.textContent?.includes('启用代理'))!;
    expect(vectorDimRow.getAttribute('data-settings-search-match')).toBe('true');
    expect(vectorDimRow.getAttribute('data-settings-search-hidden')).toBeNull();
    expect(proxyRow.getAttribute('data-settings-search-hidden')).toBe('true');
    expect(container.querySelector('[data-testid="config-page-search-banner"]')).not.toBeNull();

    // 清空搜索后，所有行恢复可见，自动展开的 Disclosure 自动还原为折叠态
    act(() => root.render(<SampleSettingsPage query="" />));
    expect(disclosures[0].getAttribute('data-open')).toBe('false');
    expect(container.querySelectorAll('[data-settings-search-hidden="true"]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-settings-search-match="true"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="config-page-search-banner"]')).toBeNull();
  });

  it('auto-expands controlled ConfigDisclosureGroup when a nested row matches and invokes clear callback', () => {
    const onClear = vi.fn();
    act(() => root.render(<SampleSettingsPage query="TTFT" onClear={onClear} />));

    const disclosures = container.querySelectorAll<HTMLElement>('[data-openbitfun-component="disclosure"]');
    expect(disclosures[1].getAttribute('data-open')).toBe('true');
    expect(disclosures[0].getAttribute('data-open')).toBe('false');

    const ttftRow = Array.from(container.querySelectorAll<HTMLElement>('.openbitfun-config-page-row'))
      .find((row) => row.textContent?.includes('TTFT'))!;
    expect(ttftRow.getAttribute('data-settings-search-match')).toBe('true');

    const clearBtn = container.querySelector<HTMLButtonElement>('[data-testid="config-page-search-clear"]')!;
    act(() => clearBtn.click());
    expect(onClear).toHaveBeenCalledOnce();
  });

  it('preserves sibling rows in highlight mode while still auto-expanding matching Disclosure', () => {
    act(() => root.render(<SampleSettingsPage query="向量维度" mode="highlight" />));

    const disclosures = container.querySelectorAll<HTMLElement>('[data-openbitfun-component="disclosure"]');
    expect(disclosures[0].getAttribute('data-open')).toBe('true');
    expect(container.querySelectorAll('[data-settings-search-hidden="true"]')).toHaveLength(0);
    const matchedRows = container.querySelectorAll('[data-settings-search-match="true"]');
    expect(matchedRows.length).toBeGreaterThanOrEqual(1);
  });

  it('preserves form action rows and ConfigActionBar when any sibling row in the section matches (P2-03)', () => {
    act(() => root.render(<SampleSettingsPage query="代理地址" />));

    const rows = Array.from(container.querySelectorAll<HTMLElement>('.openbitfun-config-page-row'));
    const proxyUrlRow = rows.find((row) => row.textContent?.includes('代理地址'))!;
    const enableProxyRow = rows.find((row) => row.textContent?.includes('启用代理'))!;
    const applyRow = rows.find((row) => row.textContent?.includes('应用更改'))!;
    const actionBar = container.querySelector<HTMLElement>('.openbitfun-config-action-bar')!;

    expect(proxyUrlRow.getAttribute('data-settings-search-match')).toBe('true');
    expect(enableProxyRow.getAttribute('data-settings-search-hidden')).toBe('true');
    expect(applyRow.getAttribute('data-settings-search-hidden')).toBeNull();
    expect(actionBar.getAttribute('data-settings-search-hidden')).toBeNull();
  });

  it('reveals nested sections and rows when search matches only a Disclosure summary title (P2-04)', () => {
    act(() => root.render(<SampleSettingsPage query="向量检索配置" />));

    const disclosures = container.querySelectorAll<HTMLElement>('[data-openbitfun-component="disclosure"]');
    expect(disclosures[0].getAttribute('data-open')).toBe('true');
    expect(disclosures[0].getAttribute('data-settings-search-hidden')).toBeNull();

    const nestedSection = disclosures[0].querySelector<HTMLElement>('.openbitfun-config-page-section')!;
    const nestedRows = Array.from(disclosures[0].querySelectorAll<HTMLElement>('.openbitfun-config-page-row'));
    expect(nestedSection.getAttribute('data-settings-search-hidden')).toBeNull();
    expect(nestedRows).toHaveLength(2);
    for (const row of nestedRows) {
      expect(row.getAttribute('data-settings-search-hidden')).toBeNull();
    }
  });
});
