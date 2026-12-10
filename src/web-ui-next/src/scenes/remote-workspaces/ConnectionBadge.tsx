import { Badge, type BadgeProps } from '@/ui/primitives';
import { SpringPresence } from '@/ui/motion';

interface Props extends Pick<BadgeProps, 'tone' | 'icon'> {
  label: string;
  announce?: boolean;
}

/** A receipt changes the text immediately. Only its badge gets an exit ghost;
 * actions, connection ownership and the device subtree are never duplicated. */
export function ConnectionBadge({ label, tone, icon, announce }: Props) {
  return <div className="relative min-w-0" aria-live={announce ? 'polite' : undefined} aria-atomic={announce}>
    <SpringPresence present presenceKey={label} preset="thought"
      className="flex min-w-0 aria-[hidden=true]:absolute aria-[hidden=true]:inset-s-0 aria-[hidden=true]:top-0">
      <Badge tone={tone} icon={icon}>{label}</Badge>
    </SpringPresence>
  </div>;
}
