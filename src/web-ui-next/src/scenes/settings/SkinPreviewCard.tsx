import { Palette, Trash2 } from 'lucide-react';
import { memo, useMemo } from 'react';
import { resolveSkinColors, resolveSkinMode, type FlintSkin } from '@/tokens';
import { Badge, Button } from '@/ui';

export interface SkinPreviewCardProps {
  id: string;
  skin: FlintSkin;
  builtin: boolean;
  active: boolean;
  resolvedMode: 'light' | 'dark';
  onSelect: (id: string) => void;
  onRemove?: (id: string) => void;
}

export const SkinPreviewCard = memo(function SkinPreviewCard({
  id,
  skin,
  builtin,
  active,
  resolvedMode,
  onSelect,
  onRemove,
}: SkinPreviewCardProps) {
  const previewColors = useMemo(
    () => resolveSkinColors(skin, resolveSkinMode(skin, resolvedMode)),
    [skin, resolvedMode],
  );
  const swatches = [
    previewColors.canvas,
    previewColors.sidebar,
    previewColors.surface,
    previewColors.accent,
    previewColors.text,
  ];

  return (
    <div
      className={`flex items-start gap-2 rounded-xl border-[length:var(--flint-hairline)] p-3.5 transition-colors ${active ? 'border-accent bg-surface-elevated ring-1 ring-accent/25' : 'border-border bg-surface hover:border-control-hover'}`}
    >
      <button
        type="button"
        onClick={() => onSelect(id)}
        data-skin-id={id}
        aria-label={'预览 ' + skin.name}
        aria-pressed={active}
        className="flint-focus grid min-w-0 flex-1 cursor-pointer gap-2.5 text-start"
      >
        <span className="flex min-h-6 items-center gap-2">
          <Palette aria-hidden className="size-3.5 shrink-0 text-accent" />
          <span className="min-w-0 flex-1 break-words text-sm font-medium text-text">{skin.name}</span>
          <Badge tone={active ? 'accent' : 'neutral'}>
            {active ? '已选 · ' : ''}
            {builtin ? '内置' : '自定义'}
          </Badge>
        </span>
        <span aria-hidden className="flex items-center gap-1.5">
          {swatches.map((color, idx) => (
            <span
              key={idx}
              style={{ backgroundColor: color }}
              className="h-5 flex-1 rounded-md border-[length:var(--flint-hairline)] border-border"
            />
          ))}
        </span>
      </button>
      {!builtin && onRemove && (
        <Button
          variant="ghost"
          size="icon"
          aria-label={`移除皮肤 ${skin.name}`}
          onClick={() => onRemove(id)}
          className="size-6 text-text-muted hover:text-danger"
        >
          <Trash2 size={14} />
        </Button>
      )}
    </div>
  );
});
