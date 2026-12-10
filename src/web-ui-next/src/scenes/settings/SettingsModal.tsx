import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { compactUiLabel, spaceThemeStyle } from '@/tokens';
import { Cpu, Info, Keyboard, Palette, SlidersHorizontal, Wrench, X } from 'lucide-react';
import { useSceneSlots } from '@/domains/contracts/sceneSlots';
import { destinationFor, surfaceSettings } from '@/domains/contracts/extraSettings';
import { memo, Suspense, useEffect, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { SettingsTabId } from '@/domains/contracts/navigation';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogCancel, AlertDialogAction, SlidingPill, EmptyState, Skeleton, Button, DialogDescription, DialogTitle, ModalShell, Tabs, TabsList, TabsPanel, TabsTrigger } from '@/ui';
import { AppearanceSettingsTab } from './AppearanceSettingsTab';
import { EngineSettingsTab } from './EngineSettingsTab';
import { GeneralSettingsTab } from './GeneralSettingsTab';
import { ModelsSettingsTab } from './ModelsSettingsTab';
import { AboutSettingsTab, ShortcutsSettingsTab } from './ShortcutsAndAboutTabs';

interface SettingsNavItem {
  id: SettingsTabId;
  label: string;
  icon: ReactNode;
}

const SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = [
  { id: 'appearance', label: '外观与皮肤', icon: <Palette className="h-4 w-4" /> },
  { id: 'general', label: '常规与行为', icon: <SlidersHorizontal className="h-4 w-4" /> },
  { id: 'shortcuts', label: '快捷键', icon: <Keyboard className="h-4 w-4" /> },
  { id: 'models', label: '模型与供应商', icon: <Cpu className="h-4 w-4" /> },
  { id: 'acp', label: '引擎与工具', icon: <Wrench className="h-4 w-4" /> },
  ...surfaceSettings.map(([id,label]) => ({id,label,icon:<Wrench className="size-4" />})),
  { id: 'about', label: '关于与双轨', icon: <Info className="h-4 w-4" /> },
];

// One tablist, one roving focus path. Headings group destinations without
// introducing extra Tab stops, nested tablists or separate selection state.
function groupName(id: SettingsTabId) {
  if (id === 'about') return '帮助';
  if (id.startsWith('data.')) return '数据';
  if (id.startsWith('development.') || id === 'remote' || id === 'devices') return '工作区';
  if (id.startsWith('tools.') || id === 'acp' || id === 'cards' || id === 'voice') return '工具';
  if (id.startsWith('ai.') || id === 'models') return '智能';
  return '应用';
}
const GROUPS = ['应用', '智能', '工作区', '工具', '数据', '帮助'].map(label => ({
  label, items: SETTINGS_NAV_ITEMS.filter(item => groupName(item.id) === label),
}));
// Tab selection is owned by Base Tabs. Reuse the built-in shared pill and
// keep all the other tab faces intact while the destination or a draft changes.
const SettingsNavigation = memo(function SettingsNavigation() {
  const workspace = useWorkspaceStore(selectActiveWorkspace);
  const dirtyTabs = useSettingsConfigStore(useShallow(state =>
    Object.keys(state.dirtySections).map(key => key.split(':')[0])));
  return (
    <div style={spaceThemeStyle(workspace?.id, workspace?.metadata?.spaceColor)}
      className="flint-space flint-space-rail flex min-h-full flex-col gap-3 p-3 max-[580px]:p-2">
      <div className="px-2 pt-1">
        <DialogTitle className="text-sm font-semibold text-text">设置</DialogTitle>
        <DialogDescription className="mt-0.5 text-meta text-text-muted">
          Flint Desktop Next
        </DialogDescription>
      </div>

      <TabsList aria-label="设置分组" className="flex flex-col items-stretch gap-3 border-0 bg-transparent p-0">
        <SlidingPill className="bg-selection" />
        {GROUPS.map(group => <div key={group.label} role="group" aria-label={group.label}
          className="grid gap-1 max-[580px]:grid-cols-2">
          <span aria-hidden="true" className="col-span-full px-2 text-meta font-semibold text-text-muted">{group.label}</span>
          {group.items.map(item => (
          <TabsTrigger
            key={item.id}
            value={item.id}
            className="flint-focus-inset isolate flex items-center justify-start gap-2 rounded-lg px-2 py-1 text-start text-control font-medium text-text-muted hover:bg-hover hover:text-text data-[active]:bg-transparent data-[active]:text-text"
          >
            <span aria-hidden="true" className="shrink-0">{item.icon}</span>
            <span className="min-w-0 break-words">{compactUiLabel(item.label)}</span>
            {dirtyTabs.includes(item.id) ? (
              <span
                aria-label="有未保存更改"
                className="ml-auto h-1.5 w-1.5 rounded-full bg-warning"
              />
            ) : null}
          </TabsTrigger>
          ))}
        </div>)}
      </TabsList>
    </div>
  );
});

function ReadingPanel() {
  return <div role="status" aria-busy="true" className="grid gap-3">
    <p className="text-label text-text-muted">正在读取设置…</p><Skeleton className="h-16" /><Skeleton className="h-16" />
  </div>;
}

function DraftPanel({ id, active, children }: { id: SettingsTabId; active: SettingsTabId; children: ReactNode }) {
  const [visited, setVisited] = useState(false);
  useEffect(() => { if (id === active) setVisited(true); }, [id, active]);
  return visited || id === active ? <TabsPanel value={id} keepMounted>{children}</TabsPanel> : null;
}

export interface SettingsModalProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function SettingsModal({ open: controlledOpen, onOpenChange }: SettingsModalProps) {
  const { settings: Extension } = useSceneSlots();
  const { settingsOpen, activeSettingsTab, closeSettings, setSettingsTab } = useAppShellStore(
    useShallow(s => ({
      settingsOpen: s.settingsOpen,
      activeSettingsTab: s.activeSettingsTab,
      closeSettings: s.closeSettings,
      setSettingsTab: s.setSettingsTab,
    })),
  );

  const { dirtySections, clearDirtySections } = useSettingsConfigStore(
    useShallow(s => ({
      dirtySections: s.dirtySections,
      clearDirtySections: s.clearDirtySections,
    })),
  );

  const [pendingClosePrompt, setPendingClosePrompt] = useState(false);

  const saving = Object.keys(dirtySections).some(id => id.endsWith(':saving'));
  const isOpen = controlledOpen ?? settingsOpen;
  const hasUnsavedChanges = Object.values(dirtySections).some(Boolean);
  const resolvedTab = SETTINGS_NAV_ITEMS.find(item => item.id === destinationFor(activeSettingsTab))?.id ?? 'appearance';

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setPendingClosePrompt(false);
      closeSettings();
    }
    onOpenChange?.(nextOpen);
  };

  const canClose = (): boolean => {
    if (saving) return false;
    if (!hasUnsavedChanges) return true;
    setPendingClosePrompt(true);
    return false;
  };

  const handleDiscardAndClose = () => {
    clearDirtySections();
    setPendingClosePrompt(false);
    closeSettings();
    onOpenChange?.(false);
  };

  return (
    <Tabs
      value={resolvedTab}
      orientation="vertical"
      onValueChange={next => {
        if (typeof next === 'string') {
          setSettingsTab(next as SettingsTabId);
        }
      }}
    >
      <ModalShell
        open={isOpen}
        onOpenChange={handleOpenChange}
        canClose={canClose}
        sidebarLabel="设置导航" className="flint-space [&_[data-slot=modal-shell-nav]]:[contain:layout] [&_[data-slot=modal-shell-nav]]:p-0 [&_[data-slot=modal-shell-body]]:[contain:layout]"
        sidebar={<SettingsNavigation />}
      >
        <div className="flex h-full flex-col">
          <div className="mb-4 flex items-center justify-end gap-3">
            <AlertDialog open={pendingClosePrompt} busy={saving} onOpenChange={setPendingClosePrompt}>
              <AlertDialogContent className="max-w-md space-y-3 p-5">
                <AlertDialogTitle>放弃设置更改？</AlertDialogTitle>
                <AlertDialogDescription>当前有未保存的配置草稿，关闭后不会保留这些修改。</AlertDialogDescription>
                <div className="flex justify-end gap-2">
                  <AlertDialogCancel>继续编辑</AlertDialogCancel>
                  <AlertDialogAction size="sm" onConfirm={handleDiscardAndClose}>放弃并关闭</AlertDialogAction>
                </div>
              </AlertDialogContent>
            </AlertDialog>
            <Button
              variant="ghost"
              size="icon"
              aria-label="关闭设置"
              disabled={saving}
              onClick={() => {
                if (canClose()) {
                  handleOpenChange(false);
                }
              }}
            >
              <X className="h-4 w-4" />
            </Button>
          </div>

          <div className="min-h-0 flex-1" data-active-settings-page={resolvedTab}>
            <DraftPanel id="appearance" active={resolvedTab}><AppearanceSettingsTab /></DraftPanel>
            <DraftPanel id="general" active={resolvedTab}><GeneralSettingsTab /></DraftPanel>
            <DraftPanel id="models" active={resolvedTab}><ModelsSettingsTab /></DraftPanel>
            <DraftPanel id="acp" active={resolvedTab}><EngineSettingsTab /></DraftPanel>
            {isOpen && surfaceSettings.map(([id]) => {
              const panel = Extension ? <Suspense fallback={<ReadingPanel />}><Extension tab={id} /></Suspense>
                : <EmptyState icon={<Wrench size={20} />} title="此宿主未提供这组设置" description="切换到支持此功能的桌面工作区。" />;
              // Live transport/media leases are released when their page is left.
              return ['remote','devices','voice','cards'].includes(id)
                ? <TabsPanel key={id} value={id}>{resolvedTab === id && panel}</TabsPanel>
                : <DraftPanel key={id} id={id} active={resolvedTab}>{panel}</DraftPanel>;
            })}
            <TabsPanel value="shortcuts">
              <ShortcutsSettingsTab />
            </TabsPanel>
            <TabsPanel value="about">
              <AboutSettingsTab />
            </TabsPanel>
          </div>
        </div>
      </ModalShell>
    </Tabs>
  );
}

export default SettingsModal;
