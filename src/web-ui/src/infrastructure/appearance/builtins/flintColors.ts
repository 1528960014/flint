import obsidian from './flint-obsidian.json';
import paper from './flint-paper.json';
import type { SkinColors } from '../flint/skinTypes';
import type { AppearanceMode } from '../types';

export const flintColors: Readonly<Record<AppearanceMode, SkinColors>> = {
  dark: obsidian.colors,
  light: paper.colors,
};
