/**
 * Clean display names for external agent engines shown in the composer footer.
 *
 * External engines display only what they are (e.g. "OMP", "Antigravity",
 * "Claude Code") without appending an "ACP" protocol suffix.
 */

const CANONICAL_ENGINE_NAMES: Readonly<Record<string, string>> = {
  freehand: 'Freehand',
  omp: 'OMP',
  'oh-my-pi': 'OMP',
  antigravity: 'Antigravity',
  agy: 'Antigravity',
  'claude-code': 'Claude Code',
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  dsh: 'DeepSeek',
  pi: 'Pi',
  grok: 'Grok',
  hermes: 'Hermes',
  zcode: 'ZCode',
  zcode_cn: 'ZCode',
};

function stripAcpProtocolSuffix(value: string): string {
  const cleaned = value
    .replace(/\s*\(acp\)\s*$/i, '')
    .replace(/[\s_-]+acp\s*$/i, '')
    .trim();
  return /^acp$/i.test(cleaned) ? '' : cleaned;
}

function formatFallbackEngineId(clientId: string): string {
  return clientId
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function resolveExternalEngineDisplayName(
  clientId: string | null | undefined,
  configuredName?: string | null,
): string {
  const normalizedId = (clientId ?? '').trim().replace(/^acp:/i, '').trim();
  const lookupKey = normalizedId.toLowerCase();

  if (lookupKey && Object.prototype.hasOwnProperty.call(CANONICAL_ENGINE_NAMES, lookupKey)) {
    return CANONICAL_ENGINE_NAMES[lookupKey];
  }

  const cleanedConfigured = stripAcpProtocolSuffix((configuredName ?? '').trim());
  if (cleanedConfigured) {
    return cleanedConfigured;
  }

  if (normalizedId) {
    const cleanedId = stripAcpProtocolSuffix(normalizedId);
    if (cleanedId) {
      return formatFallbackEngineId(cleanedId);
    }
  }

  return '';
}
