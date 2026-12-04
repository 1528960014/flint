import { z } from 'zod';
import { isFlintModuleId } from './moduleRegistry';

const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const label = z.string().min(1).max(160);
const paragraph = z.string().max(4_000);
const textValues = z.array(paragraph).max(50);
const scalar = z.union([paragraph, z.boolean(), z.number().finite(), z.null()]);

const panelBlock = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('metrics'), entries: z.array(z.strictObject({ label, value: paragraph })).min(1).max(20) }),
  z.strictObject({ type: z.literal('markdown'), text: paragraph }),
  z.strictObject({ type: z.literal('code'), text: paragraph, language: label.optional() }),
  z.strictObject({ type: z.literal('list'), items: textValues.min(1) }),
  z.strictObject({ type: z.literal('table'), columns: z.array(label).min(1).max(8), rows: z.array(z.array(paragraph).max(8)).max(50) }),
  z.strictObject({ type: z.literal('status'), label, tone: z.enum(['neutral', 'success', 'warning', 'danger']) }),
  z.strictObject({ type: z.literal('text'), id: identifier, label, initial: paragraph.optional() }),
  z.strictObject({ type: z.literal('toggle'), id: identifier, label, initial: z.boolean().optional() }),
  z.strictObject({ type: z.literal('action'), id: identifier, label, effect: z.enum(['save-form', 'reset-form', 'dispatch']) }),
]);

const panelSpecSchema = z.strictObject({
  version: z.literal(1),
  title: label,
  summary: paragraph.optional(),
  blocks: z.array(panelBlock).min(1).max(40),
}).superRefine((spec, ctx) => {
  const ids = new Set<string>();
  spec.blocks.forEach((block, index) => {
    if ('id' in block) {
      if (ids.has(block.id)) ctx.addIssue({ code: 'custom', path: ['blocks', index, 'id'], message: 'Duplicate control ID' });
      ids.add(block.id);
    }
    if (block.type === 'table' && block.rows.some(row => row.length !== block.columns.length)) {
      ctx.addIssue({ code: 'custom', path: ['blocks', index, 'rows'], message: 'Every row must match the column count' });
    }
  });
});

export type FlintDeclarativePanelSpec = z.infer<typeof panelSpecSchema>;
export type FlintPanelFormValues = Record<string, string | boolean>;
export type FlintPanelBlock = FlintDeclarativePanelSpec['blocks'][number];
export type FlintPanelAction = { id: string; effect: Extract<FlintPanelBlock, { type: 'action' }>['effect']; values: FlintPanelFormValues };

export function validateFlintPanelSpec(value: unknown) {
  return panelSpecSchema.safeParse(value);
}

const pluginDeclarationSchema = z.strictObject({
  pluginId: z.string().refine(id => id.startsWith('plugin.') && isFlintModuleId(id), 'Invalid plugin ID'),
  placement: z.enum(['rail', 'workbench-tab', 'drawer']).default('workbench-tab'),
  panel: panelSpecSchema,
});

export type FlintPluginDeclaration = z.infer<typeof pluginDeclarationSchema>;
export const MAX_PLUGIN_DECLARATION_BYTES = 64 * 1024;

export function parseFlintPluginDeclaration(source: string): FlintPluginDeclaration {
  if (new TextEncoder().encode(source).length > MAX_PLUGIN_DECLARATION_BYTES) throw new Error('Plugin declaration exceeds byte limit');
  return pluginDeclarationSchema.parse(JSON.parse(source));
}

export function panelFormValues(spec: FlintDeclarativePanelSpec, saved: unknown): FlintPanelFormValues {
  const record = z.record(identifier, scalar).safeParse(saved);
  return Object.fromEntries(spec.blocks.flatMap((block): [string, string | boolean][] => {
    if (block.type !== 'text' && block.type !== 'toggle') return [];
    const value = record.success && Object.prototype.hasOwnProperty.call(record.data, block.id) ? record.data[block.id] : undefined;
    return [[block.id, block.type === 'text'
      ? (typeof value === 'string' ? value : block.initial ?? '')
      : (typeof value === 'boolean' ? value : block.initial ?? false)]];
  }));
}
