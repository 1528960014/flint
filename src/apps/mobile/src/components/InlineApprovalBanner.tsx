import React from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import type { MobileApprovalDecision, MobileApprovalItem } from '@flint/mobile-sdk';
import { useTheme } from '../theme/useTheme';
import { triggerHaptic } from '../utils/format';

export function InlineApprovalBanner({
  approval,
  busy,
  onResolve,
}: {
  approval: MobileApprovalItem;
  busy: boolean;
  onResolve: (approvalId: string, decision: MobileApprovalDecision) => Promise<boolean>;
}) {
  const { colors, monoFont } = useTheme();
  const isHigh = approval.riskLevel === 'high';
  const accentColor = isHigh ? colors.danger : colors.warning;
  const softBg = isHigh ? colors.dangerSoft : colors.warningSoft;

  const handleAction = async (decision: MobileApprovalDecision) => {
    void triggerHaptic(decision === 'deny' ? 'warning' : 'success');
    await onResolve(approval.approvalId, decision);
  };

  return (
    <View
      style={[
        styles.banner,
        { backgroundColor: colors.bgElevated, borderColor: accentColor },
      ]}
    >
      <View style={styles.topRow}>
        <View style={[styles.riskBadge, { backgroundColor: softBg }]}>
          <Ionicons name="shield-outline" size={12} color={accentColor} />
          <Text style={[styles.riskText, { color: accentColor }]}>
            {isHigh ? '高风险审批' : '待审批'}
          </Text>
        </View>
        <Text style={[styles.title, { color: colors.text }]} numberOfLines={1}>
          {approval.title}
        </Text>
      </View>

      {approval.command ? (
        <Text
          style={[
            styles.command,
            {
              backgroundColor: colors.codeBg,
              color: colors.codeText,
              fontFamily: monoFont,
            },
          ]}
          numberOfLines={2}
        >
          {approval.command}
        </Text>
      ) : null}

      <View style={styles.actions}>
        <Pressable
          disabled={busy}
          onPress={() => void handleAction('deny')}
          style={[
            styles.btn,
            { backgroundColor: colors.dangerSoft, opacity: busy ? 0.5 : 1 },
          ]}
        >
          <Text style={[styles.btnText, { color: colors.danger }]}>拒绝</Text>
        </Pressable>
        <Pressable
          disabled={busy}
          onPress={() => void handleAction('allow_once')}
          style={[
            styles.btn,
            { backgroundColor: colors.success, opacity: busy ? 0.5 : 1 },
          ]}
        >
          {busy ? (
            <ActivityIndicator size="small" color="#FFFFFF" />
          ) : (
            <Text style={[styles.btnText, { color: '#FFFFFF' }]}>允许本次</Text>
          )}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    marginHorizontal: 12,
    marginBottom: 8,
    padding: 11,
    borderRadius: 13,
    borderWidth: 1,
    gap: 7,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  riskBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  riskText: {
    fontSize: 11,
    fontWeight: '700',
  },
  title: {
    fontSize: 13,
    fontWeight: '600',
    flex: 1,
  },
  command: {
    fontSize: 11.5,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 7,
  },
  actions: {
    flexDirection: 'row',
    gap: 8,
  },
  btn: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
});
