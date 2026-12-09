import { Cpu, Info, Keyboard, Palette, SlidersHorizontal, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { SettingsTabId } from '@/domains/contracts/navigation';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { Button, DialogDescription, DialogTitle, ModalShell, Tabs, TabsList, TabsPanel, TabsTrigger } from '@/ui';
import { AppearanceSettingsTab } from './AppearanceSettingsTab';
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
  { id: 'general', label: '通用与语言', icon: <SlidersHorizontal className="h-4 w-4" /> },
  { id: 'models', label: '模型与供应商', icon: <Cpu className="h-4 w-4" /> },
  { id: 'shortcuts', label: '快捷键', icon: <Keyboard className="h-4 w-4" /> },
  { id: 'about', label: '关于与双轨', icon: <Info className="h-4 w-4" /> },
];

export interface SettingsModalProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function SettingsModal({ open: controlledOpen, onOpenChange }: SettingsModalProps) {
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

  const isOpen = controlledOpen ?? settingsOpen;
  const hasUnsavedChanges = Object.values(dirtySections).some(Boolean);
  const resolvedTab: SettingsTabId = SETTINGS_NAV_ITEMS.some(item => item.id === activeSettingsTab)
    ? activeSettingsTab
    : 'appearance';

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setPendingClosePrompt(false);
      closeSettings();
    }
    onOpenChange?.(nextOpen);
  };

  const canClose = (): boolean => {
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
        sidebar={
          <div className="flex h-full flex-col gap-3">
            <div className="px-2 pt-1">
              <DialogTitle className="text-sm font-semibold text-text">设置</DialogTitle>
              <DialogDescription className="mt-0.5 text-[11px] text-text-muted">
                Flint Desktop Next
              </DialogDescription>
            </div>

            <TabsList className="flex flex-col items-stretch gap-1 border-0 bg-transparent p-0">
              {SETTINGS_NAV_ITEMS.map(item => (
                <TabsTrigger
                  key={item.id}
                  value={item.id}
                  className="flex items-center justify-start gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-text-muted hover:bg-surface hover:text-text data-[active]:bg-surface-elevated data-[active]:text-text"
                >
                  <span className="shrink-0 text-text-muted">{item.icon}</span>
                  <span className="truncate">{item.label}</span>
                  {item.id === 'models' && dirtySections.models ? (
                    <span
                      aria-label="有未保存更改"
                      className="ml-auto h-1.5 w-1.5 rounded-full bg-warning"
                    />
                  ) : null}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
        }
      >
        <div className="flex h-full flex-col">
          <div className="mb-4 flex items-center justify-between gap-3">
            {pendingClosePrompt ? (
              <div
                role="alert"
                className="flex flex-1 items-center justify-between gap-3 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
              >
                <span>当前有未保存的配置草稿，确认要放弃更改并关闭设置浮层吗？</span>
                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setPendingClosePrompt(false)}
                  >
                    继续编辑
                  </Button>
                  <Button variant="danger" size="sm" onClick={handleDiscardAndClose}>
                    放弃并关闭
                  </Button>
                </div>
              </div>
            ) : (
              <div />
            )}

            <Button
              variant="ghost"
              size="icon"
              aria-label="关闭设置"
              onClick={() => {
                if (canClose()) {
                  handleOpenChange(false);
                }
              }}
            >
              <X className="h-4 w-4" />
            </Button>
          </div>

          <div className="min-h-0 flex-1">
            <TabsPanel value="appearance">
              <AppearanceSettingsTab />
            </TabsPanel>
            <TabsPanel value="general">
              <GeneralSettingsTab />
            </TabsPanel>
            <TabsPanel value="models">
              <ModelsSettingsTab />
            </TabsPanel>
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
