import type { AppearanceThemeTokenName } from '../types';
import type { AppearancePalette } from './AppearancePalette';
import { rgbFromHex } from './paletteHelpers';

const SUBAGENT_DEFAULT_PALETTE: ReadonlyArray<{ id: string; shades: readonly string[] }> = [
  { id: 'robot-01', shades: ['#F4D57A', '#B67D43', '#D5AB57', '#714B30'] },
  { id: 'robot-02', shades: ['#62CDE3', '#25718F', '#509DB6', '#1C455B'] },
  { id: 'robot-03', shades: ['#BF9DE0', '#754BA0', '#A479C4', '#4D2A5D'] },
  { id: 'robot-04', shades: ['#323540', '#62CEB7', '#CCD9D2', '#FBF5EB'] },
  { id: 'robot-05', shades: ['#F3B3A0', '#C87362', '#DB9887', '#78463D'] },
  { id: 'robot-06', shades: ['#A9DABC', '#4F9775', '#7ABD99', '#34624C'] },
  { id: 'robot-07', shades: ['#F1A554', '#BB6035', '#D18A49', '#703E27'] },
  { id: 'robot-08', shades: ['#AD5675', '#EEA6B9', '#CB8199', '#FBF5EB'] },
  { id: 'robot-09', shades: ['#9ED7DA', '#548F9D', '#78B5BD', '#245D66'] },
  { id: 'robot-10', shades: ['#91B57B', '#536F3E', '#739857', '#34472D'] },
  { id: 'robot-11', shades: ['#ECE16A', '#8C9945', '#BFC064', '#626637'] },
  { id: 'robot-12', shades: ['#725086', '#C9AEDB', '#9D7CB4', '#FBF5EB'] },
  { id: 'robot-13', shades: ['#E98275', '#B75356', '#CD6862', '#65383A'] },
  { id: 'robot-14', shades: ['#8DBBDE', '#426C9C', '#6597BF', '#2B4A70'] },
  { id: 'robot-15', shades: ['#956951', '#E8B88A', '#BA9170', '#FBF5EB'] },
  { id: 'robot-16', shades: ['#B6C3D2', '#637B9B', '#8D9FB5', '#405369'] },
  { id: 'robot-17', shades: ['#C9D887', '#7E994F', '#A4BA69', '#4E6439'] },
  { id: 'robot-18', shades: ['#E8AFC6', '#B9658E', '#D493B0', '#713F58'] },
  { id: 'robot-19', shades: ['#425887', '#9EBDE9', '#718DB8', '#FBF5EB'] },
  { id: 'robot-20', shades: ['#D9C4A6', '#A07E54', '#BDA17E', '#675039'] },
];

function channels(hex: string): number[] {
  return rgbFromHex(hex).match(/\d+/g)!.map(Number);
}

function luminance(channels: number[]): number {
  return channels.reduce((sum, channel, index) => {
    const value = channel / 255;
    const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    return sum + linear * [0.2126, 0.7152, 0.0722][index];
  }, 0);
}

/** Identity text uses an authored shade, selected for the conversation surface. */
export function createSubagentAvatarTokens(
  palette: AppearancePalette,
): Record<AppearanceThemeTokenName, string> {
  const background = luminance(channels(palette.colors.background.scene));
  const contrast = (color: number[]) => {
    const foreground = luminance(color);
    return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
  };
  return Object.fromEntries(SUBAGENT_DEFAULT_PALETTE.map(character => {
    let accent = character.shades.find(shade => contrast(channels(shade)) >= 4.5);
    if (!accent) {
      const strongest = character.shades.reduce((best, shade) => (
        contrast(channels(shade)) > contrast(channels(best)) ? shade : best
      ));
      const authored = channels(strongest);
      const text = channels(palette.colors.text.primary);
      for (let step = 1; step <= 20; step += 1) {
        const mixed = authored.map((value, index) => Math.round(value + (text[index] - value) * step / 20));
        accent = `rgb(${mixed.join(', ')})`;
        if (contrast(mixed) >= 4.5) break;
      }
    }
    return [`--openbitfun-domain-subagent-${character.id}`, accent];
  })) as Record<AppearanceThemeTokenName, string>;
}
