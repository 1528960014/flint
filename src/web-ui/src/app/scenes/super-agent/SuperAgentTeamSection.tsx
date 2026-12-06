import React, { useState } from 'react';
import { Check, Pencil } from 'lucide-react';
import { Button } from '@openbitfun/ui';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import type { UpdateAssistantProfileRequest } from '@/core/super-agent';
import type { AssistantViewItem, LiveTarget } from './superAgentViewModel';

export interface SuperAgentTeamSectionProps {
  assistants: AssistantViewItem[];
  onOpenLiveTarget: (target: LiveTarget) => void;
  onUpdateAssistantProfile?: (request: UpdateAssistantProfileRequest) => Promise<void>;
}

const SuperAgentTeamSection: React.FC<SuperAgentTeamSectionProps> = ({
  assistants,
  onOpenLiveTarget,
  onUpdateAssistantProfile,
}) => {
  const [editingAssistantId, setEditingAssistantId] = useState<string | null>(null);
  const [profileSpecialtiesDraft, setProfileSpecialtiesDraft] = useState('');
  const [profileFocusDraft, setProfileFocusDraft] = useState('');
  const [profileNotesDraft, setProfileNotesDraft] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);

  const startEditingProfile = (assistant: AssistantViewItem) => {
    if (editingAssistantId === assistant.id) {
      setEditingAssistantId(null);
      return;
    }
    setEditingAssistantId(assistant.id);
    setProfileSpecialtiesDraft((assistant.profile?.specialties ?? []).join(', '));
    setProfileFocusDraft((assistant.profile?.activeFocus ?? []).join(', '));
    setProfileNotesDraft(assistant.profile?.notes ?? '');
  };

  const handleSaveProfile = async (event: React.FormEvent, assistant: AssistantViewItem) => {
    event.preventDefault();
    if (!onUpdateAssistantProfile || savingProfile) return;
    const splitTags = (raw: string) =>
      raw
        .split(/[,，、;；]/)
        .map((s) => s.trim())
        .filter(Boolean);
    setSavingProfile(true);
    try {
      await onUpdateAssistantProfile({
        assistantId: assistant.id,
        displayName: assistant.name,
        engine: assistant.engine,
        specialties: splitTags(profileSpecialtiesDraft),
        activeFocus: splitTags(profileFocusDraft),
        notes: profileNotesDraft.trim(),
      });
      setEditingAssistantId(null);
    } catch {
      // Error toast is already surfaced by the parent handler.
    } finally {
      setSavingProfile(false);
    }
  };

  return (
    <section className="sa2-section" data-testid="sa-team-section">
      <div className="sa2-section-head">
        <span className="sa2-section-title">助理团队（点一下直连现场 · 可微调画像）</span>
      </div>
      <div className="sa2-card-stack">
        {assistants.length === 0 ? (
          <div className="sa2-empty-mini">暂无已启用的个人助理。</div>
        ) : (
          assistants.map((assistant) => {
            const isEditing = editingAssistantId === assistant.id;
            const profile = assistant.profile;
            const totalDone = profile?.totalCompleted ?? 0;
            const totalFail = profile?.totalFailed ?? 0;
            const modelShort = profile?.modelId
              ? profile.modelId.split('/').pop() ?? profile.modelId
              : '';
            const focusTags = (profile?.activeFocus ?? []).slice(0, 3);
            const specialtyTags = (profile?.specialties ?? []).slice(0, 3);
            const hasTags = specialtyTags.length > 0 || focusTags.length > 0;
            return (
              <div key={assistant.id} className={`sa2-team-card ${isEditing ? 'is-editing' : ''}`}>
                <div className="sa2-team-row">
                  <button
                    type="button"
                    className="sa2-team-row__trigger"
                    data-testid={`sa-team-row-${assistant.id}`}
                    onClick={() => onOpenLiveTarget({ type: 'assistant', assistantId: assistant.id })}
                  >
                    <div className="sa2-team-row__left">
                      <span className="sa2-team-row__avatar" aria-hidden="true">
                        <AssistantAvatar
                          size={28}
                          presetId={assistant.avatarPresetId}
                          emoji={assistant.avatarEmoji}
                          stableKey={assistant.id}
                          name={assistant.name}
                          status={
                            assistant.status === 'running'
                              ? 'running'
                              : assistant.status === 'warn'
                                ? 'attention'
                                : 'idle'
                          }
                        />
                      </span>
                      <div className="sa2-team-row__info">
                        <div className="sa2-team-row__name">
                          <span>{assistant.displayLabel}</span>
                          <span className={`sa2-dot sa2-dot--${assistant.status}`} />
                          <span
                            className="sa2-team-row__engine"
                            title={profile?.modelId ? `${assistant.engineLabel} · ${profile.modelId}` : assistant.engineLabel}
                          >
                            {assistant.engineLabel}
                            {modelShort ? ` · ${modelShort}` : ''}
                          </span>
                          {(totalDone > 0 || totalFail > 0) && (
                            <span
                              className="sa2-team-row__stats"
                              title={`累计完成 ${totalDone} 次，失败 ${totalFail} 次`}
                            >
                              ✓{totalDone}
                              {totalFail > 0 ? ` / ✗${totalFail}` : ''}
                            </span>
                          )}
                        </div>
                        <div className="sa2-team-row__sub">
                          {assistant.status === 'running'
                            ? assistant.currentTask
                            : profile?.notes?.trim()
                              || profile?.personaSummary?.trim()
                              || assistant.specialty
                              || '随时待命，点击直连 1v1 现场'}
                        </div>
                        {hasTags && assistant.status !== 'running' && (
                          <div className="sa2-team-row__tags">
                            {specialtyTags.map((tag) => (
                              <span key={`sp-${tag}`} className="sa2-profile-tag">
                                {tag}
                              </span>
                            ))}
                            {focusTags
                              .filter((f) => !specialtyTags.some((s) => s.toLowerCase() === f.toLowerCase()))
                              .slice(0, 2)
                              .map((tag) => (
                                <span key={`fc-${tag}`} className="sa2-profile-tag sa2-profile-tag--focus">
                                  近期 · {tag}
                                </span>
                              ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </button>

                  <div className="sa2-team-row__right">
                    <span
                      className={`sa2-pill ${
                        assistant.status === 'running'
                          ? 'sa2-pill--accent'
                          : assistant.status === 'warn'
                            ? 'sa2-pill--warn'
                            : 'sa2-pill--muted'
                      }`}
                    >
                      {assistant.status === 'running'
                        ? '执行中'
                        : assistant.status === 'warn'
                          ? `${assistant.pendingApprovalCount} 待拍板`
                          : '空闲'}
                    </span>
                    {onUpdateAssistantProfile && (
                      <button
                        type="button"
                        className={`sa2-icon-btn ${isEditing ? 'is-active' : ''}`}
                        data-testid={`sa-team-edit-${assistant.id}`}
                        title="微调助理画像与选人备注"
                        aria-label={`编辑 ${assistant.displayLabel} 画像`}
                        onClick={(event) => {
                          event.stopPropagation();
                          startEditingProfile(assistant);
                        }}
                      >
                        <Pencil size={12} />
                      </button>
                    )}
                  </div>
                </div>

                {isEditing && onUpdateAssistantProfile && (
                  <form
                    className="sa2-profile-editor"
                    data-testid={`sa-profile-editor-${assistant.id}`}
                    onSubmit={(e) => void handleSaveProfile(e, assistant)}
                  >
                    <label className="sa2-profile-field">
                      <span>擅长领域（逗号分隔）</span>
                      <input
                        type="text"
                        value={profileSpecialtiesDraft}
                        onChange={(e) => setProfileSpecialtiesDraft(e.target.value)}
                        placeholder="例如：Rust 架构、前端视觉、深度调研"
                      />
                    </label>
                    <label className="sa2-profile-field">
                      <span>近期聚焦（逗号分隔）</span>
                      <input
                        type="text"
                        value={profileFocusDraft}
                        onChange={(e) => setProfileFocusDraft(e.target.value)}
                        placeholder="例如：Super Agent、Shell v2 原型"
                      />
                    </label>
                    <label className="sa2-profile-field">
                      <span>选人备注（注入给 Super Agent 参考）</span>
                      <input
                        type="text"
                        value={profileNotesDraft}
                        onChange={(e) => setProfileNotesDraft(e.target.value)}
                        placeholder="例如：视觉打磨和交互体验优先派给他"
                      />
                    </label>
                    <div className="sa2-profile-editor__actions">
                      <button
                        type="button"
                        className="sa2-ghost-btn"
                        onClick={() => setEditingAssistantId(null)}
                        disabled={savingProfile}
                      >
                        取消
                      </button>
                      <Button
                        type="submit"
                        variant="primary"
                        size="xs"
                        disabled={savingProfile}
                        data-testid={`sa-profile-save-${assistant.id}`}
                      >
                        <Check size={12} />
                        {savingProfile ? '保存中…' : '保存画像'}
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
};

export default SuperAgentTeamSection;
