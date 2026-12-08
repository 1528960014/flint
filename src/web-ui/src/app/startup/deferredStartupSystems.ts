import {
  backgroundTaskScheduler,
  type BackgroundTaskHandle,
  type BackgroundTaskScheduler,
} from '@/shared/utils/backgroundTaskScheduler';
import { createLogger } from '@/shared/utils/logger';
import { startupTrace } from '@/shared/utils/startupTrace';

const log = createLogger('DeferredStartupSystems');

interface DeferredStartupLog {
  debug: (message: string, data?: unknown) => void;
  warn: (message: string, data?: unknown) => void;
  error: (message: string, data?: unknown) => void;
}

interface DeferredStartupTrace {
  markPhase: (phase: string, data?: Record<string, unknown>) => void;
}

export interface DeferredStartupSystemsDependencies {
  scheduler?: Pick<BackgroundTaskScheduler, 'schedule'>;
  log?: DeferredStartupLog;
  trace?: DeferredStartupTrace;
  initializeIdeControl?: () => Promise<void>;
  initializeMcpServers?: () => Promise<void>;
  initializeAcpClients?: () => Promise<void>;
  preloadDeferredRenderers?: () => Promise<void>;
  checkAppUpdates?: () => Promise<void>;
}

async function initializeIdeControlDefault(): Promise<void> {
  const { initializeIdeControl } = await import('@/shared/services/ide-control');
  await initializeIdeControl();
}

async function initializeMcpServersDefault(): Promise<void> {
  const { MCPAPI } = await import('@/infrastructure/api/service-api/MCPAPI');
  await MCPAPI.initializeServers();
}

async function initializeAcpClientsDefault(): Promise<void> {
  const { ACPClientAPI } = await import('@/infrastructure/api/service-api/ACPClientAPI');
  await ACPClientAPI.initializeClients();
}

async function preloadDeferredRenderersDefault(): Promise<void> {
  const [
    { preloadMarkdownMathRenderer },
    { preloadTerminalOutputRenderer },
  ] = await Promise.all([
    import('@/infrastructure/markdown/MarkdownMathRenderer.preload'),
    import('@/tools/terminal/components/TerminalOutputRenderer.preload'),
  ]);

  await Promise.all([
    preloadMarkdownMathRenderer(),
    preloadTerminalOutputRenderer(),
  ]);
}

async function checkAppUpdatesDefault(): Promise<void> {
  const { isDesktopRuntime } = await import('@/infrastructure/runtime');
  if (!isDesktopRuntime()) {
    return;
  }
  const [{ appUpdateAPI }, { notificationService }, { i18nService }] = await Promise.all([
    import('@/infrastructure/api/service-api/AppUpdateAPI'),
    import('@/shared/notification-system'),
    import('@/infrastructure/i18n/core/I18nService'),
  ]);

  const status = await appUpdateAPI.getStatus();
  if (status.staged) {
    notificationService.info(
      i18nService.t('settings/application:updates.messages.stagedReady'),
      {
        title: i18nService.t('settings/application:updates.title'),
        duration: 12000,
        actions: [
          {
            label: i18nService.t('settings/application:updates.actions.restartAndApply'),
            variant: 'primary',
            onClick: () => {
              void appUpdateAPI.applyStagedAndRestart().catch(error => {
                notificationService.error(
                  i18nService.t('settings/application:updates.messages.applyFailed', {
                    detail: error instanceof Error ? error.message : String(error),
                  })
                );
              });
            },
          },
        ],
      }
    );
    return;
  }

  let checked;
  try {
    checked = await appUpdateAPI.checkForUpdates();
  } catch {
    // Offline or GitHub API unreachable: stay completely silent on background startup check.
    return;
  }

  if (checked.updateAvailable && checked.latestRelease) {
    const releaseTag = checked.latestRelease.tagName;
    notificationService.info(
      i18nService.t('settings/application:updates.messages.updateFound', { tag: releaseTag }),
      {
        title: i18nService.t('settings/application:updates.title'),
        duration: 12000,
        actions: checked.canSelfUpdate
          ? [
              {
                label: i18nService.t('settings/application:updates.actions.download', {
                  size: `${Math.max(1, Math.round(checked.latestRelease.assetSize / (1024 * 1024)))} MB`,
                }),
                variant: 'primary',
                onClick: () => {
                  void appUpdateAPI
                    .downloadUpdate(releaseTag)
                    .then(() => {
                      notificationService.success(
                        i18nService.t('settings/application:updates.messages.downloadComplete'),
                        {
                          title: i18nService.t('settings/application:updates.title'),
                          duration: 0,
                          actions: [
                            {
                              label: i18nService.t(
                                'settings/application:updates.actions.restartAndApply'
                              ),
                              variant: 'primary',
                              onClick: () => {
                                void appUpdateAPI.applyStagedAndRestart();
                              },
                            },
                          ],
                        }
                      );
                    })
                    .catch(error => {
                      notificationService.error(
                        i18nService.t('settings/application:updates.messages.downloadFailed', {
                          detail: error instanceof Error ? error.message : String(error),
                        })
                      );
                    });
                },
              },
            ]
          : undefined,
      }
    );
  }
}

export function scheduleDeferredStartupSystems(
  dependencies: DeferredStartupSystemsDependencies = {}
): BackgroundTaskHandle<void> {
  const scheduler = dependencies.scheduler ?? backgroundTaskScheduler;
  const logger = dependencies.log ?? log;
  const trace = dependencies.trace ?? startupTrace;
  const initializeIdeControl = dependencies.initializeIdeControl ?? initializeIdeControlDefault;
  const initializeMcpServers = dependencies.initializeMcpServers ?? initializeMcpServersDefault;
  const initializeAcpClients = dependencies.initializeAcpClients ?? initializeAcpClientsDefault;
  const preloadDeferredRenderers = dependencies.preloadDeferredRenderers ?? preloadDeferredRenderersDefault;
  const checkAppUpdates = dependencies.checkAppUpdates ?? checkAppUpdatesDefault;

  return scheduler.schedule(async signal => {
    if (signal.aborted) {
      return;
    }

    trace.markPhase('deferred_startup_systems_start');

    const runStep = async (name: string, step: () => Promise<void>) => {
      if (signal.aborted) {
        return;
      }
      try {
        await step();
        logger.debug('Deferred startup system initialized', { system: name });
      } catch (error) {
        logger.error('Deferred startup system failed', { system: name, error });
      }
    };

    await runStep('ide_control', initializeIdeControl);
    await runStep('mcp_servers', initializeMcpServers);
    await runStep('acp_clients', initializeAcpClients);
    await runStep('renderer_preloads', preloadDeferredRenderers);
    await runStep('app_updates', checkAppUpdates);

    if (!signal.aborted) {
      trace.markPhase('deferred_startup_systems_end');
    }
  }, {
    idle: true,
    priority: 'low',
    inFlightKey: 'startup:deferred-systems',
  });
}
