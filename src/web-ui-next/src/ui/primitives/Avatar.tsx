import { Avatar as Base } from '@base-ui/react/avatar';
import type { ComponentPropsWithRef } from 'react';
import { cn } from './cn';
import { partClass } from './styles';

const sizes = { sm: 'size-5 text-[0.6875rem]', md: 'size-7 text-xs', lg: 'size-9 text-sm' } as const;
export type AvatarProps = ComponentPropsWithRef<typeof Base.Root> & { size?: keyof typeof sizes; label?: string };
export function Avatar({ size = 'md', label, className, ...props }: AvatarProps) {
  const named = label || props['aria-label'] || props['aria-labelledby'];
  return <Base.Root data-slot="avatar" data-size={size} role={named ? 'img' : undefined}
    aria-label={label} aria-hidden={named ? undefined : true}
    className={partClass(cn('inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-selection text-text', sizes[size]), className)} {...props} />;
}

export type AvatarImageProps = Omit<ComponentPropsWithRef<typeof Base.Image>, 'alt' | 'src'> & { src: string };
export function AvatarImage({ className, ...props }: AvatarImageProps) {
  return <Base.Image data-slot="avatar-image" alt="" className={partClass('size-full object-cover data-[loading]:hidden data-[error]:hidden', className)} {...props} />;
}

export type AvatarFallbackProps = Omit<ComponentPropsWithRef<typeof Base.Fallback>, 'delay'> & { delayMs?: number };
export function AvatarFallback({ delayMs = 0, className, ...props }: AvatarFallbackProps) {
  return <Base.Fallback data-slot="avatar-fallback" aria-hidden delay={delayMs}
    className={partClass('max-w-full truncate text-center font-semibold', className)} {...props} />;
}
