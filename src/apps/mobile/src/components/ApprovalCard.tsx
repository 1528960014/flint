import React from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { MobileApprovalDecision, MobileApprovalItem } from '@flint/mobile-sdk';
import { useTheme } from '../theme/useTheme';
import { formatRelativeTime, triggerHaptic } from '../utils/format';

function getRiskStyle(
  risk: string | undefined,
  colors: ReturnType<typeof useTheme>['colors'],
) {
  switch (risk) {
    case 'high':
      return { label: '高风险', color: colors.danger, bg: colors.dangerSoft };
    case 'medium':
      return { label: '中风险', color: colors.warning, bg: colors.warningSoft };
    default:
      return { label: '低风险', color: colors.success, bg: colors.successSoft };
  }
}

export function ApprovalCard({
  item,
  assistantName,
  busy,
  onResolve,
}: {
  item: MobileApprovalItem;
  assistantName?: string;
  busy: boolean;
  onResolve: (approvalId: string, decision: MobileApprovalDecision) => Promise<boolean>;
}) {
  const { colors, monoFont } = useTheme();
  const risk = getRiskStyle(item.riskLevel, colors);

  const handleDecision = async (decision: MobileApprovalDecision) => {
    void triggerHaptic(decision === 'deny' ? 'warning' : 'success');
    await onResolve(item.approvalId, decision);
  };

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: colors.card,
          borderColor: item.riskLevel === 'high' ? colors.danger : colors.border,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <View style={styles.tags}>
          <View style={[styles.pill, { backgroundColor: risk.bg }]}>
            <Text style={[styles.pillText, { color: risk.color }]}>{risk.label}</Text>
          </View>
          {assistantName ? (
            <View style={[styles.pill, { backgroundColor: colors.cardAlt }]}>
              <Text style={[styles.pillText, { color: colors.textMuted }]}>
                {assistantName}
              </Text>
            </View>
          ) : null}
          {item.toolName ? (
            <View style={[styles.pill, { backgroundColor: colors.cardAlt }]}>
              <Text
                style={[styles.pillText, { color: colors.textSubtle, fontFamily: monoFont }]}
              >
                {item.toolName}
              </Text>
            </View>
          ) : null}
        </View>
        <Text style={[styles.time, { color: colors.textSubtle }]}>
          {formatRelativeTime(item.createdAt)}
        </Text>
      </View>

      <Text style={[styles.title, { color: colors.text }]}>{item.title}</Text>
      {item.description ? (
        <Text style={[styles.desc, { color: colors.textMuted }]}>{item.description}</Text>
      ) : null}

      {item.command ? (
        <View
          style={[
            styles.cmdBox,
            { backgroundColor: colors.codeBg, borderColor: colors.border },
          ]}
        >
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <Text
              selectable
              style={[styles.cmdText, { color: colors.codeText, fontFamily: monoFont }]}
            >
              {item.command}
            </Text>
          </ScrollView>
        </View>
      ) : null}

      <View style={styles.actions}>
        <Pressable
          disabled={busy}
          onPress={() => void handleDecision('deny')}
          style={({ pressed }) => [
            styles.btn,
            {
              backgroundColor: colors.dangerSoft,
              opacity: busy ? 0.5 : pressed ? 0.8 : 1,
            },
          ]}
        >
          <Text style={[styles.btnText, { color: colors.danger }]}>拒绝</Text>
        </Pressable>

        <Pressable
          disabled={busy}
          onPress={() => void handleDecision('allow_once')}
          style={({ pressed }) => [
            styles.btn,
            {
              backgroundColor: colors.success,
              opacity: busy ? 0.5 : pressed ? 0.85 : 1,
            },
          ]}
        >
          {busy ? (
            <ActivityIndicator size="small" color="#FFFFFF" />
          ) : (
            <Text style={[styles.btnText, { color: '#FFFFFF' }]}>本次允许</Text>
          )}
        </Pressable>

        <Pressable
          disabled={busy}
          onPress={() => void handleDecision('allow_session')}
          style={({ pressed }) => [
            styles.btn,
            {
              backgroundColor: colors.accentSoft,
              borderColor: colors.accent,
              borderWidth: StyleSheet.hairlineWidth,
              opacity: busy ? 0.5 : pressed ? 0.8 : 1,
            },
          ]}
        >
          <Text style={[styles.btnText, { color: colors.accentText }]}>本会话允许</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    marginBottom: 11,
    gap: 9,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  tags: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    flex: 1,
  },
  pill: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
  },
  pillText: {
    fontSize: 11,
    fontWeight: '600',
  },
  time: {
    fontSize: 11.5,
  },
  title: {
    fontSize: 15,
    fontWeight: '700',
    lineHeight: 21,
  },
  desc: {
    fontSize: 13,
    lineHeight: 19,
  },
  cmdBox: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  cmdText: {
    fontSize: 12,
    lineHeight: 18,
  },
  actions: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 2,
  },
  btn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
});
