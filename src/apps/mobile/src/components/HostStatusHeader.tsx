import React, { useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { MobileConnectionState } from '@flint/mobile-sdk';
import {
  getActiveHostRecord,
  useConnectionStore,
} from '../store/useConnectionStore';
import { useFlintMobileStore } from '../store/useFlintMobileStore';
import { useTheme } from '../theme/useTheme';

function getConnectionMeta(
  state: MobileConnectionState,
  isDemoMode: boolean,
  colors: ReturnType<typeof useTheme>['colors'],
) {
  if (isDemoMode) {
    return { label: '演示', dotColor: colors.info, bg: colors.infoSoft };
  }
  switch (state) {
    case 'connected_lan':
      return { label: '局域网', dotColor: colors.success, bg: colors.successSoft };
    case 'connected_relay':
      return { label: '中继', dotColor: colors.relay, bg: colors.relaySoft };
    case 'connecting':
      return { label: '重连中', dotColor: colors.warning, bg: colors.warningSoft };
    case 'pairing':
      return { label: '配对中', dotColor: colors.warning, bg: colors.warningSoft };
    default:
      return { label: '未连接', dotColor: colors.textSubtle, bg: colors.cardAlt };
  }
}

export function HostStatusHeader() {
  const { colors } = useTheme();
  const router = useRouter();
  const [modalOpen, setModalOpen] = useState(false);

  const connection = useConnectionStore();
  const pendingCount = useFlintMobileStore((s) => s.pendingApprovals.length);
  const activeHost = getActiveHostRecord(connection);
  const meta = getConnectionMeta(connection.connectionState, connection.isDemoMode, colors);

  return (
    <SafeAreaView edges={['top']} style={{ backgroundColor: colors.bgElevated }}>
      <View
        style={[
          styles.bar,
          { backgroundColor: colors.bgElevated, borderBottomColor: colors.border },
        ]}
      >
        <Pressable
          onPress={() => setModalOpen(true)}
          style={({ pressed }) => [
            styles.hostPill,
            {
              backgroundColor: colors.card,
              borderColor: colors.border,
              opacity: pressed ? 0.78 : 1,
            },
          ]}
        >
          <View style={[styles.dot, { backgroundColor: meta.dotColor }]} />
          <Text style={[styles.hostName, { color: colors.text }]} numberOfLines={1}>
            {activeHost?.hostName ?? '未配对主机'}
          </Text>
          <View style={[styles.routeTag, { backgroundColor: meta.bg }]}>
            <Text style={[styles.routeTagText, { color: meta.dotColor }]}>
              {meta.label}
            </Text>
          </View>
          <Ionicons name="chevron-down" size={14} color={colors.textSubtle} />
        </Pressable>

        <View style={styles.rightActions}>
          {pendingCount > 0 && (
            <Pressable
              onPress={() => router.push('/(tabs)/approvals')}
              style={[styles.approvalBadge, { backgroundColor: colors.dangerSoft }]}
            >
              <Ionicons name="shield-checkmark" size={14} color={colors.danger} />
              <Text style={[styles.approvalBadgeText, { color: colors.danger }]}>
                {pendingCount}
              </Text>
            </Pressable>
          )}
          <Pressable
            onPress={() => router.push('/pair')}
            hitSlop={8}
            style={[
              styles.iconBtn,
              { backgroundColor: colors.card, borderColor: colors.border },
            ]}
          >
            <Ionicons name="qr-code-outline" size={17} color={colors.textMuted} />
          </Pressable>
        </View>
      </View>

      <Modal
        visible={modalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setModalOpen(false)}
      >
        <Pressable
          style={[styles.backdrop, { backgroundColor: colors.overlay }]}
          onPress={() => setModalOpen(false)}
        >
          <Pressable
            style={[
              styles.sheet,
              { backgroundColor: colors.bgElevated, borderColor: colors.borderStrong },
            ]}
            onPress={() => {}}
          >
            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: colors.text }]}>切换桌面主机</Text>
              <Pressable onPress={() => setModalOpen(false)} hitSlop={8}>
                <Ionicons name="close" size={20} color={colors.textMuted} />
              </Pressable>
            </View>

            {connection.isDemoMode && (
              <View
                style={[
                  styles.demoNotice,
                  { backgroundColor: colors.infoSoft, borderColor: colors.info },
                ]}
              >
                <Text style={[styles.demoNoticeText, { color: colors.info }]}>
                  当前处于离线演示模式，数据为本地模拟。
                </Text>
                <Pressable
                  onPress={async () => {
                    setModalOpen(false);
                    await connection.exitDemoMode();
                    if (connection.hosts.length === 0) {
                      router.replace('/pair');
                    }
                  }}
                >
                  <Text style={[styles.demoExitLink, { color: colors.info }]}>退出</Text>
                </Pressable>
              </View>
            )}

            <ScrollView style={styles.hostList}>
              {connection.hosts.length === 0 ? (
                <Text style={[styles.emptyHint, { color: colors.textSubtle }]}>
                  尚无已配对的桌面 Flint 主机
                </Text>
              ) : (
                connection.hosts.map((host) => {
                  const isActive =
                    !connection.isDemoMode && connection.activeHostId === host.hostId;
                  return (
                    <Pressable
                      key={host.hostId}
                      onPress={() => {
                        setModalOpen(false);
                        void connection.connectToHost(host.hostId);
                      }}
                      style={[
                        styles.hostRow,
                        {
                          backgroundColor: isActive ? colors.accentSoft : colors.card,
                          borderColor: isActive ? colors.accent : colors.border,
                        },
                      ]}
                    >
                      <View style={{ flex: 1 }}>
                        <Text style={[styles.hostRowName, { color: colors.text }]}>
                          {host.hostName}
                        </Text>
                        <Text
                          style={[styles.hostRowSub, { color: colors.textSubtle }]}
                          numberOfLines={1}
                        >
                          {host.endpoints.lan[0] ?? host.endpoints.relay ?? host.hostId}
                        </Text>
                      </View>
                      {isActive && (
                        <Ionicons name="checkmark-circle" size={18} color={colors.accent} />
                      )}
                    </Pressable>
                  );
                })
              )}
            </ScrollView>

            <View style={styles.sheetFooter}>
              {!connection.isDemoMode && connection.activeHostId && (
                <Pressable
                  onPress={() => {
                    setModalOpen(false);
                    void connection.reconnectNow();
                  }}
                  style={[
                    styles.sheetBtn,
                    { backgroundColor: colors.cardAlt, borderColor: colors.border },
                  ]}
                >
                  <Ionicons name="refresh" size={16} color={colors.text} />
                  <Text style={[styles.sheetBtnText, { color: colors.text }]}>重新探测</Text>
                </Pressable>
              )}
              <Pressable
                onPress={() => {
                  setModalOpen(false);
                  router.push('/devices');
                }}
                style={[
                  styles.sheetBtn,
                  { backgroundColor: colors.cardAlt, borderColor: colors.border },
                ]}
              >
                <Ionicons name="hardware-chip-outline" size={16} color={colors.text} />
                <Text style={[styles.sheetBtnText, { color: colors.text }]}>设备管理</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  setModalOpen(false);
                  router.push('/pair');
                }}
                style={[styles.sheetBtn, { backgroundColor: colors.accent }]}
              >
                <Ionicons name="qr-code-outline" size={16} color="#0B0D12" />
                <Text style={[styles.sheetBtnText, { color: '#0B0D12', fontWeight: '700' }]}>
                  扫码配对
                </Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  hostPill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 7,
    flexShrink: 1,
    maxWidth: '72%',
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  hostName: {
    fontSize: 13.5,
    fontWeight: '600',
    flexShrink: 1,
  },
  routeTag: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  routeTagText: {
    fontSize: 11,
    fontWeight: '600',
  },
  rightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  approvalBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 10,
    gap: 4,
  },
  approvalBadgeText: {
    fontSize: 12,
    fontWeight: '700',
  },
  iconBtn: {
    width: 32,
    height: 32,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: StyleSheet.hairlineWidth,
    padding: 16,
    paddingBottom: 28,
    maxHeight: '72%',
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  sheetTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  demoNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 10,
  },
  demoNoticeText: {
    fontSize: 12,
    flex: 1,
  },
  demoExitLink: {
    fontSize: 12.5,
    fontWeight: '700',
    marginLeft: 10,
  },
  hostList: {
    maxHeight: 240,
  },
  emptyHint: {
    textAlign: 'center',
    paddingVertical: 20,
    fontSize: 13,
  },
  hostRow: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 8,
    gap: 10,
  },
  hostRowName: {
    fontSize: 14,
    fontWeight: '600',
  },
  hostRowSub: {
    fontSize: 11.5,
    marginTop: 2,
  },
  sheetFooter: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 12,
  },
  sheetBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingVertical: 10,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'transparent',
  },
  sheetBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
