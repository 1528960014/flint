import { ChevronDown, FolderKanban } from 'lucide-react';
import { getDesktopHostBridge, type WorkspaceInfo } from '@/daemon-sdk';
import type { SettingsTabId } from '@/domains/contracts/navigation';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/ui';
import { RailMenu } from './SidebarContext';

export interface SidebarWorkspaceMenuProps {
  activeWorkspace: WorkspaceInfo | null | undefined;
  workspaceChoices: readonly WorkspaceInfo[];
  openedIds: readonly string[];
  onSwitchWorkspace: (workspaceId: string) => Promise<void>;
  onOpenSettings: (tab?: SettingsTabId) => void;
  onNavigate?: () => void;
  onReportError: (error: unknown) => void;
}

export function SidebarWorkspaceMenu({
  activeWorkspace,
  workspaceChoices,
  openedIds,
  onSwitchWorkspace,
  onOpenSettings,
  onNavigate,
  onReportError,
}: SidebarWorkspaceMenuProps) {
  const activeWsId = activeWorkspace?.id ?? null;

  const openLocalFolder = async () => {
    const path = await getDesktopHostBridge()?.dialog?.open({ directory: true, multiple: false });
    if (typeof path === 'string' && path) {
      await useWorkspaceStore.getState().openWorkspace(path);
    }
  };

  return (
    <RailMenu>
      <MenuTrigger
        aria-label="切换工作区"
        className="flint-focus flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border-[length:var(--flint-hairline)] border-control-edge bg-surface-elevated/75 px-2.5 py-1.5 text-left text-label font-medium text-text shadow-control transition-colors hover:border-control-hover hover:bg-surface-elevated"
      >
        <span className="flex min-w-0 items-center gap-2">
          <FolderKanban className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span className="truncate">{activeWorkspace?.name ?? '选择工作区'}</span>
        </span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-text-muted" />
      </MenuTrigger>
      <MenuContent className="w-56">
        {workspaceChoices.length === 0 ? (
          <MenuItem disabled>暂无已打开工作区</MenuItem>
        ) : (
          workspaceChoices.map(ws => (
            <MenuItem
              key={ws.id}
              onClick={() => {
                void onSwitchWorkspace(ws.id).catch(onReportError);
              }}
            >
              <FolderKanban className="h-3.5 w-3.5 shrink-0 text-text-muted" />
              <span className="truncate">{ws.name}</span>
            </MenuItem>
          ))
        )}
        <MenuSeparator />
        <MenuItem
          disabled={!getDesktopHostBridge()?.dialog?.open}
          onClick={() => {
            void openLocalFolder().catch(onReportError);
          }}
        >
          打开本机文件夹…
        </MenuItem>
        <MenuItem onClick={() => { onNavigate?.(); onOpenSettings('remote'); }}>
          管理 SSH 工作区…
        </MenuItem>
        <MenuItem onClick={() => { onNavigate?.(); onOpenSettings('devices'); }}>
          设备与手机配对…
        </MenuItem>
        {activeWsId && openedIds.includes(activeWsId) && activeWorkspace?.kind !== 'assistant' && (
          <MenuItem
            onClick={() => {
              void useWorkspaceStore.getState().closeWorkspace(activeWsId).catch(onReportError);
            }}
          >
            关闭当前工作区
          </MenuItem>
        )}
      </MenuContent>
    </RailMenu>
  );
}
