import { useMemo, useState } from 'react';
import { BookOpen, Info, Search } from 'lucide-react';
import type { SkillItemView } from '@/domains/stores/orchestrationStore';
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  EmptyState,
  Input,
  Switch,
} from '@/ui';

export interface SkillsManagePanelProps {
  skills: readonly SkillItemView[];
  onToggleSkill: (skillKey: string, disabled: boolean) => Promise<void>;
}

type LevelFilter = 'all' | 'user' | 'project';

export function SkillsManagePanel({ skills, onToggleSkill }: SkillsManagePanelProps) {
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState<LevelFilter>('all');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [inspectKey, setInspectKey] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skills.filter(sk => {
      if (level !== 'all' && sk.level !== level) return false;
      if (!q) return true;
      return (
        sk.name.toLowerCase().includes(q) ||
        sk.key.toLowerCase().includes(q) ||
        sk.description.toLowerCase().includes(q)
      );
    });
  }, [skills, query, level]);

  const inspected = useMemo(
    () => (inspectKey ? skills.find(s => s.key === inspectKey) ?? null : null),
    [skills, inspectKey],
  );

  const handleToggle = async (skill: SkillItemView, checked: boolean) => {
    setBusyKey(skill.key);
    try {
      await onToggleSkill(skill.key, !checked);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div data-testid="skills-manage-panel" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative min-w-[220px] flex-1 max-w-sm">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-text-muted" />
          <Input
            aria-label="搜索技能"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="按名称或标识检索技能…"
            className="pl-8"
          />
        </div>

        <div className="flex items-center gap-1.5">
          {([
            ['all', '全部'],
            ['user', '用户级'],
            ['project', '项目级'],
          ] as const).map(([val, label]) => (
            <Button
              key={val}
              size="sm"
              variant={level === val ? 'secondary' : 'ghost'}
              onClick={() => setLevel(val)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          icon={<BookOpen className="h-6 w-6" />}
          title="未找到技能配置"
          description="当前作用域下暂无可用 Skills，可检查用户目录或项目 .skills 目录。"
        />
      ) : (
        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
          {filtered.map(skill => (
            <div
              key={skill.key}
              data-skill-row={skill.key}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium text-text">{skill.name}</span>
                  <span className="rounded bg-canvas px-1.5 py-0.5 text-[10px] text-text-muted">
                    {skill.level === 'project' ? '项目级' : '用户级'}
                  </span>
                  {skill.disabled ? (
                    <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] text-warning">
                      已禁用
                    </span>
                  ) : null}
                </div>
                <p className="truncate text-xs text-text-muted">
                  {skill.description || skill.key}
                </p>
              </div>

              <div className="flex shrink-0 items-center gap-2.5">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`查看技能 ${skill.name} 详情`}
                  onClick={() => setInspectKey(skill.key)}
                >
                  <Info className="h-3.5 w-3.5" />
                </Button>
                <Switch
                  ariaLabel={`启用技能 ${skill.name}`}
                  checked={!skill.disabled}
                  disabled={busyKey === skill.key}
                  onCheckedChange={checked => void handleToggle(skill, checked)}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      <Dialog open={Boolean(inspected)} onOpenChange={open => !open && setInspectKey(null)}>
        <DialogContent className="p-5 space-y-3">
          {inspected ? (
            <>
              <DialogTitle>{inspected.name}</DialogTitle>
              <DialogDescription>
                Key: {inspected.key} · 作用域 {inspected.level}
              </DialogDescription>
              <div className="space-y-2 rounded-lg border border-border bg-surface p-3 text-xs">
                <p className="text-text">{inspected.description || '无描述信息'}</p>
                {inspected.sourcePath ? (
                  <p className="font-mono text-[11px] text-text-muted break-all">
                    路径：{inspected.sourcePath}
                  </p>
                ) : null}
              </div>
              <div className="flex justify-end">
                <DialogClose render={<Button size="sm" variant="secondary">关闭</Button>} />
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
