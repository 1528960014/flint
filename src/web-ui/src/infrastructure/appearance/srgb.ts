export interface RgbaColor {
  red: number;
  green: number;
  blue: number;
  alpha: number;
}

/** WCAG relative luminance of an already composited sRGB color. */
export function relativeLuminance({ red, green, blue }: RgbaColor): number {
  const linear = (byte: number) => {
    const s = byte / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return linear(red) * 0.2126 + linear(green) * 0.7152 + linear(blue) * 0.0722;
}

function parseHexColor(value: string, allowBareHex: boolean): RgbaColor | null {
  const match = (allowBareHex
    ? /^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
    : /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
  ).exec(value);
  if (!match) return null;

  const raw = match[1];
  const expanded = raw.length <= 4
    ? raw.split('').map(channel => channel + channel).join('')
    : raw;
  return {
    red: Number.parseInt(expanded.slice(0, 2), 16),
    green: Number.parseInt(expanded.slice(2, 4), 16),
    blue: Number.parseInt(expanded.slice(4, 6), 16),
    alpha: expanded.length === 8
      ? Number.parseInt(expanded.slice(6, 8), 16) / 255
      : 1,
  };
}

function parseRgbColor(value: string): RgbaColor | null {
  const match = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(value);
  if (!match) return null;

  const channels = match.slice(1, 4).map(Number);
  const alpha = match[4] === undefined ? 1 : Number(match[4]);
  if (channels.some(channel => !Number.isFinite(channel) || channel < 0 || channel > 255)
    || !Number.isFinite(alpha)
    || alpha < 0
    || alpha > 1) {
    return null;
  }

  return {
    red: channels[0],
    green: channels[1],
    blue: channels[2],
    alpha,
  };
}

export function parseColor(value: string, allowBareHex: boolean): RgbaColor | null {
  return parseHexColor(value, allowBareHex) ?? parseRgbColor(value);
}

function hexChannel(value: number): string {
  return Math.round(value).toString(16).padStart(2, '0');
}

export function formatHex(color: RgbaColor, preserveAlpha: boolean): string {
  const rgb = `${hexChannel(color.red)}${hexChannel(color.green)}${hexChannel(color.blue)}`;
  return preserveAlpha && color.alpha < 1
    ? `#${rgb}${hexChannel(color.alpha * 255)}`
    : `#${rgb}`;
}

export function compositeOver(foreground: RgbaColor, background: RgbaColor): RgbaColor {
  const alpha = foreground.alpha + background.alpha * (1 - foreground.alpha);
  if (alpha === 0) return { red: 0, green: 0, blue: 0, alpha: 0 };

  const compositeChannel = (foregroundChannel: number, backgroundChannel: number): number => (
    foregroundChannel * foreground.alpha
    + backgroundChannel * background.alpha * (1 - foreground.alpha)
  ) / alpha;
  return {
    red: compositeChannel(foreground.red, background.red),
    green: compositeChannel(foreground.green, background.green),
    blue: compositeChannel(foreground.blue, background.blue),
    alpha,
  };
}
