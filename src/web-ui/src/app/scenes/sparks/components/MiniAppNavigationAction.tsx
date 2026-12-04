import { Button, Icon } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { useSparkLibraryPin } from '../useSparkLibraryPin';

export function MiniAppNavigationAction({ appId }: { appId: string }) {
  const { t } = useI18n('scenes/spark');
  const { pinned, toggle } = useSparkLibraryPin(appId);
  return <Button variant="outline" size="sm" aria-pressed={pinned}
    leadingIcon={<Icon name="pin" size="sm" />}
    onClick={toggle}>
    {t(pinned ? 'navigation.remove' : 'navigation.add')}
  </Button>;
}
