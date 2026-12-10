import { Progress as Base } from '@base-ui/react/progress';
import type { ComponentPropsWithRef } from 'react';
import { partClass } from './styles';

export type ProgressProps = Omit<ComponentPropsWithRef<typeof Base.Root>, 'min'>;
export function Progress({ value, max = 100, children, className, ...props }: ProgressProps) {
  return <Base.Root data-slot="progress" value={value} min={0} max={Number.isFinite(max) && max > 0 ? max : 100}
    className={partClass('grid min-w-0 gap-1.5', className)} {...props}>
    {children ?? <ProgressTrack><ProgressIndicator /></ProgressTrack>}
  </Base.Root>;
}

export type ProgressLabelProps = ComponentPropsWithRef<typeof Base.Label>;
export function ProgressLabel({ className, ...props }: ProgressLabelProps) {
  return <Base.Label data-slot="progress-label" className={partClass('min-w-0 text-sm text-text [overflow-wrap:anywhere]', className)} {...props} />;
}

export type ProgressTrackProps = ComponentPropsWithRef<typeof Base.Track>;
export function ProgressTrack({ className, ...props }: ProgressTrackProps) {
  return <Base.Track data-slot="progress-track" className={partClass('h-1.5 overflow-hidden rounded-full bg-control-edge/30', className)} {...props} />;
}

export type ProgressIndicatorProps = ComponentPropsWithRef<typeof Base.Indicator>;
export function ProgressIndicator({ className, ...props }: ProgressIndicatorProps) {
  return <Base.Indicator data-slot="progress-indicator" className={partClass('h-full rounded-full not-data-[indeterminate]:bg-accent data-[indeterminate]:w-full data-[indeterminate]:bg-[repeating-linear-gradient(120deg,var(--flint-accent)_0_3px,transparent_3px_7px)]', className)} {...props} />;
}
