import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function readSource(): string {
  return readFileSync(
    fileURLToPath(new URL('./MemorySettingsSection.tsx', import.meta.url)),
    'utf8',
  ).replace(/\r\n/g, '\n');
}

describe('Memory settings presentation', () => {
  it('keeps legacy Standard auto-memory and Codex rollout knobs out of the Memory 2.0 UI', () => {
    const source = readSource();

    expect(source).not.toContain("import '@/infrastructure/config/components/MemoriesConfig.scss';");
    expect(source).not.toContain('<details');
    expect(source).not.toContain('fields.maxRolloutsPerStartup.label');
    expect(source).not.toContain('fields.extractModel.label');
    expect(source).not.toContain('fields.generateForBtwSessions.label');
    expect(source).not.toContain("title={t('sections.basic.title')}");
    expect(source).not.toContain("label={t('fields.memoryEnabled.label')}");
    expect(source).not.toContain("label={t('fields.memoryActions.label')}");
  });

  it('keeps cloud embedding and workbench inside native grouped settings cards', () => {
    const source = readSource();
    const embeddingStart = source.indexOf("title={t('sections.embedding.title')}");
    const embeddingEnd = source.indexOf('</ConfigPageSection>', embeddingStart);
    const embeddingSection = source.slice(embeddingStart, embeddingEnd);
    const embeddingPanel = readFileSync(
      fileURLToPath(new URL('../../../../../features/memory-workbench/MemoryEmbeddingSettings.tsx', import.meta.url)),
      'utf8',
    );
    const workbenchPanel = readFileSync(
      fileURLToPath(new URL('../../../../../features/memory-workbench/MemoryWorkbenchPanel.tsx', import.meta.url)),
      'utf8',
    );
    const workbenchStyles = readFileSync(
      fileURLToPath(new URL('../../../../../features/memory-workbench/MemoryWorkbenchPanel.scss', import.meta.url)),
      'utf8',
    );

    expect(embeddingStart).toBeGreaterThan(-1);
    expect(embeddingSection).not.toContain("description={t('sections.embedding.description')}");
    expect(embeddingPanel).toContain('<ConfigPageRow');
    expect(embeddingPanel).not.toContain('embedding.notes.');
    expect(workbenchPanel).not.toContain('workbench.silentBadge');
    expect(workbenchPanel).not.toContain('workbench.silentNote');
    expect(workbenchStyles).not.toContain('dashed');
  });
});
