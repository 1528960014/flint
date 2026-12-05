/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MiniAppMeta } from '@/infrastructure/api/service-api/MiniAppAPI';
import { isEmojiIcon, isSkeuoIcon, renderMiniAppIcon } from './miniAppIcons';
import { resolveSparkIconKind } from './sparkCardVisuals';
import {
  formatSkeuoIconValue,
  getSkeuoIconUrl,
  parseSkeuoIconId,
  recommendSkeuoIcons,
  searchSkeuoIcons,
  SPARK_SKEUO_CATEGORIES,
  SPARK_SKEUO_ICONS,
} from './sparkSkeuoIconCatalog';
import { SparkIconPickerDialog } from '../components/SparkIconPickerDialog';

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, currentLanguage: 'zh-CN' }),
}));

describe('sparkSkeuoIconCatalog', () => {
  it('exposes 437 unique curated icons across 9 categories', () => {
    expect(SPARK_SKEUO_CATEGORIES).toHaveLength(9);
    expect(SPARK_SKEUO_ICONS).toHaveLength(437);
    const ids = new Set(SPARK_SKEUO_ICONS.map((item) => item.id));
    expect(ids.size).toBe(SPARK_SKEUO_ICONS.length);
  });

  it('distinguishes skeuo, emoji, and glyph icon identifiers cleanly', () => {
    expect(isSkeuoIcon('skeuo:weiqi_gomoku')).toBe(true);
    expect(isSkeuoIcon('skeuo:nonexistent_xyz')).toBe(false);
    expect(isEmojiIcon('skeuo:weiqi_gomoku')).toBe(false);
    expect(isEmojiIcon('🍅')).toBe(true);
    expect(isEmojiIcon('terminal')).toBe(false);

    expect(parseSkeuoIconId('skeuo:bilibili')).toBe('bilibili');
    expect(formatSkeuoIconValue('bilibili')).toBe('skeuo:bilibili');
    expect(getSkeuoIconUrl('bilibili')).toMatch(/\/spark-icons\/skeuo\/bilibili\.webp$/);

    expect(resolveSparkIconKind('skeuo:pomodoro_todo')).toBe('skeuo');
    expect(resolveSparkIconKind('🍅')).toBe('emoji');
    expect(resolveSparkIconKind('terminal')).toBe('glyph');
  });

  it('recommends contextually relevant icons for Spark titles', () => {
    expect(recommendSkeuoIcons('五子棋对战').map((i) => i.id)).toContain('weiqi_gomoku');
    expect(recommendSkeuoIcons('今日番茄钟').map((i) => i.id)).toContain('pomodoro_todo');
    expect(recommendSkeuoIcons('陆军棋').map((i) => i.id)).toContain('junqi');
    expect(recommendSkeuoIcons('局域网接力板').map((i) => i.id)).toContain('fing_network');
    expect(recommendSkeuoIcons('PPT 工作台').map((i) => i.id)).toContain('ms_ppt');
  });

  it('filters icons by query and category', () => {
    const videoResults = searchSkeuoIcons('bilibili', 'video');
    expect(videoResults.some((item) => item.id === 'bilibili')).toBe(true);
    const zhResults = searchSkeuoIcons('计算器');
    expect(zhResults.some((item) => item.id === 'calculator')).toBe(true);
  });
});

describe('renderMiniAppIcon and SparkIconPickerDialog', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('renders an img element for skeuo icons', async () => {
    await act(async () => {
      root.render(<div>{renderMiniAppIcon('skeuo:weiqi_gomoku', 44)}</div>);
    });
    const img = container.querySelector<HTMLImageElement>('img.miniapp-icon-skeuo');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toMatch(/spark-icons\/skeuo\/weiqi_gomoku\.webp$/);
    expect(img?.style.width).toBe('44px');
  });

  it('lets the user select and apply a skeuo icon from SparkIconPickerDialog', async () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    const demoApp = {
      id: 'gomoku',
      name: '五子棋对战',
      description: '15x15 五子棋',
      icon: '⚫',
    } as MiniAppMeta;

    await act(async () => {
      root.render(
        <SparkIconPickerDialog
          app={demoApp}
          onClose={onClose}
          onConfirm={onConfirm}
        />,
      );
    });

    const targetBtn = document.querySelector<HTMLButtonElement>('[data-icon-id="weiqi_gomoku"]');
    expect(targetBtn).not.toBeNull();

    await act(async () => {
      targetBtn!.click();
    });

    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-testid="spark-icon-picker-confirm"]');
    expect(confirmBtn).not.toBeNull();
    expect(confirmBtn!.disabled).toBe(false);

    await act(async () => {
      confirmBtn!.click();
    });

    expect(onConfirm).toHaveBeenCalledWith('gomoku', 'skeuo:weiqi_gomoku');
  });
});
