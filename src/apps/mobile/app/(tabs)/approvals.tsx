import React, { useMemo, useState } from 'react';
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ApprovalCard } from '../../src/components/ApprovalCard';
import { HostStatusHeader } from '../../src/components/HostStatusHeader';
import { useFlintMobileStore } from '../../src/store/useFlintMobileStore';
import { useTheme } from '../../src/theme/useTheme';
import { formatRelativeTime } from '../../src/utils/format';

function formatDecisionLabel(decision?: string): { label: string; isDeny: boolean } {
  switch (decision) {
    case 'allow_once':
      return { label: '本次允许', isDeny: false };
    case 'allow_session':
      return { label: '本会话允许', isDeny: false };
    case 'deny':
      return { label: '已拒绝', isDeny: true };
    default:
      return { label: '已处理', isDeny: false };
  }
}

export default function ApprovalsTabScreen() {
  const { colors, monoFont } = useTheme();
  const [resolvedExpanded, setResolvedExpanded] = useState(true);

  const assistants = useFlintMobileStore((s) => s.assistants);
  const pendingApprovals = useFlintMobileStore((s) => s.pendingApprovals);
  const recentResolvedApprovals = useFlintMobileStore((s) => s.recentResolvedApprovals);
  const loadingApprovals = useFlintMobileStore((s) => s.loadingApprovals);
  const resolvingApprovalIds = useFlintMobileStore((s) => s.resolvingApprovalIds);
  const refreshApprovals = useFlintMobileStore((s) => s.refreshApprovals);
  const resolveApproval = useFlintMobileStore((s) => s.resolveApproval);

  const assistantNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of assistants) map.set(a.assistantId, a.name);
    return map;
  }, [assistants]);

  return (
    <View style={[styles.container, { backgroundColor: colors.bg }]}>
      <HostStatusHeader />

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={loadingApprovals}
            onRefresh={() => void refreshApprovals()}
            tintColor={colors.accent}
          />
        }
      >
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, { color: colors.text }]}>
            待放行审批 ({pendingApprovals.length})
          </Text>
          <Text style={[styles.sectionHint, { color: colors.textSubtle }]}>
            与桌面端实时同步消红点
          </Text>
        </View>

        {pendingApprovals.length === 0 ? (
          <View
            style={[
              styles.emptyCard,
              { backgroundColor: colors.card, borderColor: colors.border },
            ]}
          >
            <Ionicons name="checkmark-done-circle-outline" size={34} color={colors.success} />
            <Text style={[styles.emptyTitle, { color: colors.text }]}>
              当前没有待处理的审批
            </Text>
            <Text style={[styles.emptySub, { color: colors.textSubtle }]}>
              当桌面端助理或后台任务请求权限时，会实时推送到这里
            </Text>
          </View>
        ) : (
          pendingApprovals.map((item) => (
            <ApprovalCard
              key={item.approvalId}
              item={item}
              assistantName={
                item.assistantId
                  ? (assistantNameMap.get(item.assistantId) ?? item.assistantId)
                  : undefined
              }
              busy={Boolean(resolvingApprovalIds[item.approvalId])}
              onResolve={resolveApproval}
            />
          ))
        )}

        {/* Collapsible Recent Resolved Section */}
        <Pressable
          onPress={() => setResolvedExpanded((v) => !v)}
          style={styles.resolvedToggle}
        >
          <View style={styles.resolvedToggleLeft}>
            <Ionicons
              name={resolvedExpanded ? 'chevron-down' : 'chevron-forward'}
              size={16}
              color={colors.textMuted}
            />
            <Text style={[styles.sectionTitle, { color: colors.textMuted }]}>
              最近已处理 ({recentResolvedApprovals.length})
            </Text>
          </View>
        </Pressable>

        {resolvedExpanded &&
          (recentResolvedApprovals.length === 0 ? (
            <Text style={[styles.emptyResolved, { color: colors.textSubtle }]}>
              暂无已处理记录
            </Text>
          ) : (
            recentResolvedApprovals.map((item) => {
              const dec = formatDecisionLabel(item.decision);
              return (
                <View
                  key={item.approvalId}
                  style={[
                    styles.resolvedCard,
                    { backgroundColor: colors.card, borderColor: colors.border },
                  ]}
                >
                  <View style={styles.resolvedTop}>
                    <View
                      style={[
                        styles.decisionPill,
                        {
                          backgroundColor: dec.isDeny
                            ? colors.dangerSoft
                            : colors.successSoft,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.decisionText,
                          { color: dec.isDeny ? colors.danger : colors.success },
                        ]}
                      >
                        {dec.label}
                      </Text>
                    </View>
                    <Text style={[styles.resolvedTime, { color: colors.textSubtle }]}>
                      {formatRelativeTime(item.resolvedAt ?? item.createdAt)}
                    </Text>
                  </View>
                  <Text style={[styles.resolvedTitle, { color: colors.text }]}>
                    {item.title}
                  </Text>
                  {item.command ? (
                    <Text
                      style={[
                        styles.resolvedCmd,
                        { color: colors.textSubtle, fontFamily: monoFont },
                      ]}
                      numberOfLines={1}
                    >
                      {item.command}
                    </Text>
                  ) : null}
                </View>
              );
            })
          ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollContent: {
    padding: 14,
    paddingBottom: 32,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: '700',
  },
  sectionHint: {
    fontSize: 11.5,
  },
  emptyCard: {
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 24,
    alignItems: 'center',
    gap: 7,
    marginBottom: 16,
  },
  emptyTitle: {
    fontSize: 14.5,
    fontWeight: '700',
  },
  emptySub: {
    fontSize: 12.5,
    textAlign: 'center',
    lineHeight: 18,
  },
  resolvedToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 12,
    marginBottom: 8,
  },
  resolvedToggleLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  emptyResolved: {
    fontSize: 12.5,
    paddingVertical: 10,
  },
  resolvedCard: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    marginBottom: 8,
    gap: 5,
  },
  resolvedTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  decisionPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  decisionText: {
    fontSize: 11,
    fontWeight: '700',
  },
  resolvedTime: {
    fontSize: 11,
  },
  resolvedTitle: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  resolvedCmd: {
    fontSize: 11.5,
  },
});
