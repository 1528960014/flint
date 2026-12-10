import type { ReactNode } from 'react';
import { NativeSelect, cn, type NativeSelectProps } from '@/ui';

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-text"><span>{label}</span>{children}</label>;
}
export function Choice({ className, ...props }: NativeSelectProps) {
  return <NativeSelect {...props} className={cn('w-full', className)} />;
}
