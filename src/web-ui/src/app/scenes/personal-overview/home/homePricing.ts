export interface ModelRateCard {
  /** USD per 1M fresh input tokens */
  inputPerM: number;
  /** USD per 1M output tokens */
  outputPerM: number;
  /** USD per 1M cache-read tokens */
  cacheReadPerM: number;
  /** USD per 1M cache-write tokens */
  cacheWritePerM: number;
}

const SELF_HOSTED_PATTERNS = [
  /localhost/i,
  /127\.0\.0\.1/,
  /\bollama\b/i,
  /\bvllm\b/i,
  /\blmstudio\b/i,
  /\blocal\b/i,
  /\bgpu\d+\b/i,
  /\bself[-_ ]?host/i,
  /自建/,
  /本地/,
  /\bfree\b/i,
  /免费/,
];

const MODEL_RATE_RULES: Array<{ pattern: RegExp; rate: ModelRateCard }> = [
  { pattern: /claude[-_.\s]*(opus|4\.5[-_.\s]*opus|4[-_.\s]*opus)/i, rate: { inputPerM: 15, outputPerM: 75, cacheReadPerM: 1.5, cacheWritePerM: 18.75 } },
  { pattern: /claude[-_.\s]*(sonnet|3\.7|3\.5|4)/i, rate: { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 } },
  { pattern: /claude[-_.\s]*haiku/i, rate: { inputPerM: 0.8, outputPerM: 4, cacheReadPerM: 0.08, cacheWritePerM: 1.0 } },
  { pattern: /gemini[-_.\s]*(3|2\.5|4)[-_.\s]*(pro|neon|ultra)/i, rate: { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.31, cacheWritePerM: 1.25 } },
  { pattern: /gemini[-_.\s]*flash/i, rate: { inputPerM: 0.15, outputPerM: 0.6, cacheReadPerM: 0.0375, cacheWritePerM: 0.15 } },
  { pattern: /gemini/i, rate: { inputPerM: 1.25, outputPerM: 5, cacheReadPerM: 0.31, cacheWritePerM: 1.25 } },
  { pattern: /(gpt[-_.\s]*5|codex)/i, rate: { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.125, cacheWritePerM: 1.25 } },
  { pattern: /(gpt[-_.\s]*4\.1|gpt[-_.\s]*4o)/i, rate: { inputPerM: 2.5, outputPerM: 10, cacheReadPerM: 1.25, cacheWritePerM: 2.5 } },
  { pattern: /(mini|nano|o4[-_.\s]*mini|o3[-_.\s]*mini)/i, rate: { inputPerM: 0.4, outputPerM: 1.6, cacheReadPerM: 0.1, cacheWritePerM: 0.4 } },
  { pattern: /\bo3\b|\bo1\b/i, rate: { inputPerM: 10, outputPerM: 40, cacheReadPerM: 2.5, cacheWritePerM: 10 } },
  { pattern: /deepseek/i, rate: { inputPerM: 0.27, outputPerM: 1.1, cacheReadPerM: 0.07, cacheWritePerM: 0.27 } },
  { pattern: /glm|zhipu|qwen|kimi|moonshot|minimax|doubao/i, rate: { inputPerM: 0.35, outputPerM: 1.4, cacheReadPerM: 0.09, cacheWritePerM: 0.35 } },
];

const DEFAULT_RATE: ModelRateCard = {
  inputPerM: 1.5,
  outputPerM: 6.0,
  cacheReadPerM: 0.25,
  cacheWritePerM: 1.5,
};

export function isUnpricedChannel(channelName: string, modelNames: string[] = []): boolean {
  const haystack = `${channelName} ${modelNames.join(' ')}`;
  return SELF_HOSTED_PATTERNS.some((pattern) => pattern.test(haystack));
}

export function resolveModelRate(modelName: string, providerName?: string | null): ModelRateCard {
  const combined = `${modelName} ${providerName ?? ''}`;
  for (const rule of MODEL_RATE_RULES) {
    if (rule.pattern.test(combined)) {
      return rule.rate;
    }
  }
  return DEFAULT_RATE;
}

export interface TokenMixRatios {
  cacheReadRatio: number;
  cacheWriteRatio: number;
  freshInputRatio: number;
  outputRatio: number;
}

export function estimateTokensCostUsd(
  totalTokens: number,
  modelName: string,
  providerName: string | null | undefined,
  ratios: TokenMixRatios,
  priced: boolean,
): number {
  if (!priced || totalTokens <= 0) return 0;
  const rate = resolveModelRate(modelName, providerName);
  const millions = totalTokens / 1_000_000;
  return (
    millions * ratios.freshInputRatio * rate.inputPerM
    + millions * ratios.outputRatio * rate.outputPerM
    + millions * ratios.cacheReadRatio * rate.cacheReadPerM
    + millions * ratios.cacheWriteRatio * rate.cacheWritePerM
  );
}
