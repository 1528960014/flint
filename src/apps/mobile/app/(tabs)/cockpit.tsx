import React, { useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import type { MobileJobSummary } from '@flint/mobile-sdk';
import { HostStatusHeader } from '../../src/components/HostStatusHeader';
import { JobDetailModal } from '../../src/components/JobDetailModal';
import {
  isChiefAssistant,
  useFlintMobileStore,
} from '../../src/store/useFlintMobileStore';
import { useTheme } from '../../src/theme/useTheme';
import { formatDuration, formatRelativeTime, triggerHaptic } from '../../src/utils/format';

function statusBadgeColors(
  status: string,
  colors: ReturnType<typeof useTheme>['colors'],
) {
  const s = status.toLowerCase();
  if (s === 'running' || s === 'working' || s === 'active') {
    return { fg: colors.accentText, bg: colors.accentSoft };
  }
  if (s === 'completed' || s === 'succeeded' || s === 'done' || s === 'idle') {
    return { fg: colors.success, bg: colors.successSoft };
  }
  if (s === 'failed' || s === 'error' || s === 'cancelled') {
    return { fg: colors.danger, bg: colors.dangerSoft };
  }
  return { fg: colors.warning, bg: colors.warningSoft };
}

export default function CockpitTabScreen() {
  const { colors } = useTheme();
  const router = useRouter();
  const [selectedJob, setSelectedJob] = useState<MobileJobSummary | null>(null);

  const cockpit = useFlintMobileStore((s) => s.cockpit);
  const loadingCockpit = useFlintMobileStore((s) => s.loadingCockpit);
  const alertActionBusy = useFlintMobileStore((s) => s.alertActionBusy);
  const refreshCockpit = useFlintMobileStore((s) => s.refreshCockpit);
  const dismissAlert = useFlintMobileStore((s) => s.dismissAlert);
  const jumpToAssistantChat = useFlintMobileStore((s) => s.jumpToAssistantChat);

  const missions = cockpit?.missions ?? [];
  const assistants = cockpit?.assistants ?? [];
  const bgJobs = cockpit?.bgJobs ?? [];
  const workers = cockpit?.workers ?? [];
  const alerts = (cockpit?.alerts ?? []).filter((a) => !a.dismissed);

  const activeMissionsCount = missions.filter(
    (m) => m.status !== 'completed' && m.status !== 'done' && m.status !== 'cancelled',
  ).length;
  const runningJobsCount =
    bgJobs.filter((j) => j.status === 'running' || j.status === 'queued').length +
    workers.filter((w) => w.status === 'running' || w.status === 'working').length;

  const handleOpenAssistant = async (assistantId: string, sessionId?: string | null) => {
    void triggerHaptic('light');
    await jumpToAssistantChat(assistantId, sessionId);
    router.push('/(tabs)/chat');
  };

  const handleRunPatrol = async () => {
    void triggerHaptic('medium');
    await dismissAlert({ runPatrol: true });
  };

  const combinedJobs: MobileJobSummary[] = [...bgJobs, ...workers];

  return (
    <View style={[styles.container, { backgroundColor: colors.bg }]}>
      <HostStatusHeader />

      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={loadingCockpit}
            onRefresh={() => void refreshCockpit()}
            tintColor={colors.accent}
          />
        }
      >
        {/* Top 3 Metric Cards + Immediate Patrol Button */}
        <View style={styles.metricsRow}>
          <View
            style={[
              styles.metricCard,
              { backgroundColor: colors.card, borderColor: colors.border },
            ]}
          >
            <Text style={[styles.metricValue, { color: colors.text }]}>
              {activeMissionsCount}
            </Text>
            <Text style={[styles.metricLabel, { color: colors.textSubtle }]}>
              活跃 Missions
            </Text>
          </View>
          <View
            style={[
              styles.metricCard,
              { backgroundColor: colors.card, borderColor: colors.border },
            ]}
          >
            <Text style={[styles.metricValue, { color: colors.accentText }]}>
              {runningJobsCount}
            </Text>
            <Text style={[styles.metricLabel, { color: colors.textSubtle }]}>
              运行中 Jobs
            </Text>
          </View>
          <View
            style={[
              styles.metricCard,
              { backgroundColor: colors.card, borderColor: colors.border },
            ]}
          >
            <Text
              style={[
                styles.metricValue,
                { color: alerts.length > 0 ? colors.warning : colors.success },
              ]}
            >
              {alerts.length}
            </Text>
            <Text style={[styles.metricLabel, { color: colors.textSubtle }]}>
              Chief 告警
            </Text>
          </View>
        </View>

        <View style={styles.patrolRow}>
          <Text style={[styles.updatedHint, { color: colors.textSubtle }]}>
            {cockpit?.updatedAt
              ? `快照更新于 ${formatRelativeTime(cockpit.updatedAt)}`
              : '下拉刷新驾驶舱快照'}
          </Text>
          <Pressable
            disabled={alertActionBusy}
            onPress={() => void handleRunPatrol()}
            style={[
              styles.patrolBtn,
              {
                backgroundColor: colors.accentSoft,
                borderColor: colors.accent,
                opacity: alertActionBusy ? 0.5 : 1,
              },
            ]}
          >
            {alertActionBusy ? (
              <ActivityIndicator size="small" color={colors.accentText} />
            ) : (
              <>
                <Ionicons name="radio-outline" size={14} color={colors.accentText} />
                <Text style={[styles.patrolBtnText, { color: colors.accentText }]}>
                  立即巡检
                </Text>
              </>
            )}
          </Pressable>
        </View>

        {/* Chief Alerts Section */}
        {alerts.length > 0 && (
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: colors.text }]}>Chief 主动告警</Text>
              <Pressable
                disabled={alertActionBusy}
                onPress={() => void dismissAlert({ dismissAll: true })}
              >
                <Text style={[styles.linkAction, { color: colors.textMuted }]}>全部忽略</Text>
              </Pressable>
            </View>

            {alerts.map((alert) => {
              const isErr = alert.severity === 'error';
              const isWarn = alert.severity === 'warning';
              const borderCol = isErr
                ? colors.danger
                : isWarn
                  ? colors.warning
                  : colors.info;
              return (
                <View
                  key={alert.alertId}
                  style={[
                    styles.alertCard,
                    { backgroundColor: colors.card, borderLeftColor: borderCol, borderColor: colors.border },
                  ]}
                >
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text style={[styles.alertTitle, { color: colors.text }]}>
                      {alert.title}
                    </Text>
                    {alert.message ? (
                      <Text style={[styles.alertMsg, { color: colors.textMuted }]}>
                        {alert.message}
                      </Text>
                    ) : null}
                  </View>
                  <Pressable
                    disabled={alertActionBusy}
                    onPress={() => void dismissAlert({ alertId: alert.alertId })}
                    hitSlop={8}
                    style={[styles.dismissChip, { backgroundColor: colors.cardAlt }]}
                  >
                    <Text style={[styles.dismissChipText, { color: colors.textMuted }]}>
                      忽略
                    </Text>
                  </Pressable>
                </View>
              );
            })}
          </View>
        )}

        {/* Super Agent Missions */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: colors.text }]}>
            Super Agent Missions ({missions.length})
          </Text>
          {missions.length === 0 ? (
            <Text style={[styles.emptyLine, { color: colors.textSubtle }]}>
              当前没有活跃 Mission
            </Text>
          ) : (
            missions.map((mission) => {
              const badge = statusBadgeColors(mission.status, colors);
              return (
                <Pressable
                  key={mission.missionId}
                  onPress={() => {
                    if (mission.leadAssistantId) {
                      void handleOpenAssistant(mission.leadAssistantId);
                    }
                  }}
                  style={[
                    styles.itemCard,
                    { backgroundColor: colors.card, borderColor: colors.border },
                  ]}
                >
                  <View style={styles.itemTop}>
                    <Text
                      style={[styles.itemTitle, { color: colors.text }]}
                      numberOfLines={1}
                    >
                      {mission.title}
                    </Text>
                    <View style={[styles.statusBadge, { backgroundColor: badge.bg }]}>
                      <Text style={[styles.statusBadgeText, { color: badge.fg }]}>
                        {mission.status}
                      </Text>
                    </View>
                  </View>
                  {mission.summary ? (
                    <Text
                      style={[styles.itemSub, { color: colors.textMuted }]}
                      numberOfLines={2}
                    >
                      {mission.summary}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })
          )}
        </View>

        {/* L1 Assistants */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: colors.text }]}>
            L1 助理状态 ({assistants.length})
          </Text>
          {assistants.map((asst) => {
            const badge = statusBadgeColors(asst.status ?? 'idle', colors);
            return (
              <Pressable
                key={asst.assistantId}
                onPress={() =>
                  void handleOpenAssistant(asst.assistantId, asst.activeSessionId)
                }
                style={[
                  styles.itemCard,
                  { backgroundColor: colors.card, borderColor: colors.border },
                ]}
              >
                <View style={styles.itemTop}>
                  <Text style={[styles.itemTitle, { color: colors.text }]}>
                    {isChiefAssistant(asst) ? '👑 ' : asst.emoji ? `${asst.emoji} ` : ''}
                    {asst.name}
                  </Text>
                  <View style={styles.rightCluster}>
                    <View style={[styles.statusBadge, { backgroundColor: badge.bg }]}>
                      <Text style={[styles.statusBadgeText, { color: badge.fg }]}>
                        {asst.status ?? 'idle'}
                      </Text>
                    </View>
                    <Ionicons name="chevron-forward" size={15} color={colors.textSubtle} />
                  </View>
                </View>
              </Pressable>
            );
          })}
        </View>

        {/* Background Jobs & Workers */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: colors.text }]}>
            后台 Jobs & Workers ({combinedJobs.length})
          </Text>
          {combinedJobs.length === 0 ? (
            <Text style={[styles.emptyLine, { color: colors.textSubtle }]}>
              当前没有运行中或最近的后台任务
            </Text>
          ) : (
            combinedJobs.map((job) => {
              const badge = statusBadgeColors(job.status, colors);
              const duration = formatDuration(job.startedAt, job.updatedAt);
              return (
                <Pressable
                  key={`${job.kind}:${job.id}`}
                  onPress={() => setSelectedJob(job)}
                  style={[
                    styles.itemCard,
                    { backgroundColor: colors.card, borderColor: colors.border },
                  ]}
                >
                  <View style={styles.itemTop}>
                    <View style={styles.jobTitleWrap}>
                      <View
                        style={[
                          styles.kindChip,
                          {
                            backgroundColor:
                              job.kind === 'worker' ? colors.relaySoft : colors.infoSoft,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.kindChipText,
                            { color: job.kind === 'worker' ? colors.relay : colors.info },
                          ]}
                        >
                          {job.kind === 'worker' ? 'Worker' : 'Job'}
                        </Text>
                      </View>
                      <Text
                        style={[styles.itemTitle, { color: colors.text, flex: 1 }]}
                        numberOfLines={1}
                      >
                        {job.title}
                      </Text>
                    </View>
                    <View style={[styles.statusBadge, { backgroundColor: badge.bg }]}>
                      <Text style={[styles.statusBadgeText, { color: badge.fg }]}>
                        {job.status}
                      </Text>
                    </View>
                  </View>

                  <View style={styles.jobMetaRow}>
                    <Text style={[styles.jobMetaText, { color: colors.textSubtle }]}>
                      {duration ? `耗时 ${duration}` : formatRelativeTime(job.updatedAt)}
                      {job.exitCode !== undefined && job.exitCode !== null
                        ? ` · exit ${job.exitCode}`
                        : ''}
                    </Text>
                    <Text style={[styles.logLink, { color: colors.accentText }]}>
                      查看日志 ›
                    </Text>
                  </View>
                </Pressable>
              );
            })
          )}
        </View>
      </ScrollView>

      <JobDetailModal job={selectedJob} onClose={() => setSelectedJob(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  content: {
    padding: 14,
    paddingBottom: 32,
    gap: 14,
  },
  metricsRow: {
    flexDirection: 'row',
    gap: 9,
  },
  metricCard: {
    flex: 1,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 12,
    paddingHorizontal: 10,
    alignItems: 'center',
    gap: 3,
  },
  metricValue: {
    fontSize: 22,
    fontWeight: '800',
  },
  metricLabel: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  patrolRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  updatedHint: {
    fontSize: 11.5,
  },
  patrolBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  patrolBtnText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  section: {
    gap: 8,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sectionTitle: {
    fontSize: 13.5,
    fontWeight: '700',
  },
  linkAction: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  alertCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 3,
    padding: 12,
  },
  alertTitle: {
    fontSize: 13.5,
    fontWeight: '700',
  },
  alertMsg: {
    fontSize: 12,
    lineHeight: 17,
  },
  dismissChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
  },
  dismissChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
  itemCard: {
    borderRadius: 13,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 6,
  },
  itemTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  jobTitleWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    flex: 1,
  },
  kindChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  kindChipText: {
    fontSize: 10.5,
    fontWeight: '700',
  },
  itemTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  itemSub: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  rightCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  statusBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  statusBadgeText: {
    fontSize: 11,
    fontWeight: '700',
  },
  jobMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  jobMetaText: {
    fontSize: 11.5,
  },
  logLink: {
    fontSize: 12,
    fontWeight: '600',
  },
  emptyLine: {
    fontSize: 12.5,
    paddingVertical: 6,
  },
});
