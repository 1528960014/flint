import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativePath, import.meta.url)),
    'utf8',
  ).replace(/\r\n?/g, '\n');
}

describe('Runtime settings information architecture', () => {
  it('keeps concurrency input limits bounded and aligned', () => {
    const source = readSource('../ai/ExecutionSettingsPage.tsx');
    expect(source).toContain('const SUBAGENT_MAX_CONCURRENCY_LIMIT = 16;');
    expect(source).toContain('max={SUBAGENT_MAX_CONCURRENCY_LIMIT}');
    // Dead legacy assembly/core controls must stay removed from ExecutionSettingsPage.
    expect(source).not.toContain('toolPresentation.mode');
    expect(source).not.toContain('swarmMaxConcurrency');
    expect(source).not.toContain('ToolJsonRepairSection');
    expect(source).not.toContain('ReviewCapacitySection');
  });

  it('keeps the current subagent contract: 1-16 clamp, visible gear, and save status', () => {
    const source = readSource('../ai/ExecutionSettingsPage.tsx');
    const styles = readSource('./RuntimeSettings.scss');
    expect(source).toContain('const DEFAULT_SUBAGENT_MAX_CONCURRENCY = 4;');
    expect(source).toContain('Math.min(SUBAGENT_MAX_CONCURRENCY_LIMIT, Math.max(1, Math.round(input)))');
    expect(source).toContain('min={1}');
    expect(source).toContain('aria-label={tTools(\'config.subagentModelSettings\')}');
    expect(source).toContain("useSceneStore.getState().openScene('agents')");
    expect(source).toContain('<span role="status">');
    expect(styles).not.toContain('&__subagent-model-settings {\n      opacity: 0;');
    expect(styles).not.toContain('pointer-events: none;');
  });

  it('gives permissions and execution independent owners without nested views', () => {
    const execution = readSource('../ai/ExecutionSettingsPage.tsx');
    const permissions = readSource('../ai/PermissionsSettingsPage.tsx');
    const control = readSource('../tools/DeviceControlSettingsPage.tsx');
    expect(execution).not.toContain('permissionPolicy.sectionTitle');
    expect(execution).toContain('ChiefOrchestrationSection');
    expect(execution).toContain('ExecutionBudgetSection');
    expect(execution).toContain('SubagentModelOverrideSection');
    expect(permissions).toContain('permissionPolicy.sectionTitle');
    expect(permissions).not.toContain('toolExecution.sectionTitle');
    expect(permissions).not.toContain('toolPresentation.mode');
    expect(control).toContain("title={t('computerUse.sectionTitle')}");
    expect(control).not.toContain('browser_control_');
    for (const source of [execution, permissions, control]) {
      expect(source).not.toContain('SettingsViewPage');
      expect(source).not.toContain('<Tabs');
    }
  });

  it('keeps the desktop-control platform note aligned as a distinct card footer', () => {
    const source = readSource('../tools/DeviceControlSettingsPage.tsx');
    const styles = readSource('./RuntimeSettings.scss');

    expect(source).toContain('className="openbitfun-runtime-settings__platform-note-icon"');
    expect(source).toContain('className="openbitfun-runtime-settings__platform-note-copy"');
    expect(source).not.toContain("padding: '8px 0 4px'");
    expect(styles).toContain('padding: var(--openbitfun-space-3) var(--openbitfun-space-5);');
    expect(styles).toContain('border-top: 1px solid var(--openbitfun-component-config-page-divider);');
    expect(styles).toContain('padding-inline: var(--openbitfun-space-4);');
  });
});
