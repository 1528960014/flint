import { Card, type CardProps } from '../primitives/Card';
import { cn } from '../primitives/cn';

export interface SurfaceGlowCardProps extends CardProps { interactive?: boolean }
/** By default highlight cards containing a real action, never static content. */
export function SurfaceGlowCard({ interactive, className, ...props }: SurfaceGlowCardProps) {
  return <Card variant="outlined" data-slot="surface-glow-card" data-interactive={interactive}
    className={cn('flint-card-highlight relative', className)} {...props} />;
}
export const CardHighlight = SurfaceGlowCard;
export type CardHighlightProps = SurfaceGlowCardProps;
