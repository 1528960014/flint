import React, { useEffect, useState } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useConnectionStore } from '../src/store/useConnectionStore';
import { useTheme } from '../src/theme/useTheme';
import { formatRelativeTime, truncateMiddle } from '../src/utils/format';

export default function DevicesScreen() {
  const { colors, monoFont } = useTheme();
  const router = useRouter();
  const connection = useConnectionStore();
  const [nameDraft, setNameDraft] = useState(connection.deviceName);
  const [savingName, setSavingName] = useState(false);

  useEffect(() => {
    setNameDraft(connection.deviceName);
  }, [connection.deviceName]);

  const handleSaveName = async () => {
    const trimmed = nameDraft.trim();
    if (!trimmed || savingName || trimmed === connection.deviceName) return;
    setSavingName(true);
    try {
      await connection.setDeviceName(trimmed);
    } finally {
      setSavingName(false);
    }
  };

  const handleDeleteHost = (hostId: string, hostName: string) => {
    Alert.alert('移除本地绑定', `确定移除主机「${hostName}」吗？移除后需重新扫码配对。`, [
      { text: '取消', style: 'cancel' },
      {
        text: '移除',
        style: 'destructive',
        onPress: () => {
          void connection.removeHost(hostId);
        },
      },
    ]);
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.bg }]}>
      <View style={[styles.header, { borderBottomColor: colors.border }]}>
        <Pressable onPress={() => router.back()} hitSlop={8}>
          <Ionicons name="arrow-back" size={22} color={colors.text} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: colors.text }]}>设备管理与连接诊断</Text>
        <Pressable onPress={() => router.push('/pair')} hitSlop={8}>
          <Ionicons name="add-circle-outline" size={23} color={colors.accent} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        {/* Local Mobile Identity Card */}
        <View
          style={[
            styles.card,
            { backgroundColor: colors.card, borderColor: colors.border },
          ]}
        >
          <Text style={[styles.sectionTitle, { color: colors.textMuted }]}>本机身份密钥</Text>
          <View style={styles.rowBetween}>
            <Text style={[styles.label, { color: colors.textSubtle }]}>Device ID</Text>
            <Text
              selectable
              style={[styles.monoVal, { color: colors.text, fontFamily: monoFont }]}
            >
              {connection.identity ? truncateMiddle(connection.identity.deviceId, 12, 8) : '-'}
            </Text>
          </View>
          <View style={styles.rowBetween}>
            <Text style={[styles.label, { color: colors.textSubtle }]}>当前网络</Text>
            <Text style={[styles.value, { color: colors.text }]}>
              {connection.networkConnected ? connection.networkType : '离线'} ·{' '}
              {connection.connectionState}
            </Text>
          </View>

          <View style={styles.nameRow}>
            <TextInput
              value={nameDraft}
              onChangeText={setNameDraft}
              placeholder="设备备注名"
              placeholderTextColor={colors.textSubtle}
              style={[
                styles.nameInput,
                {
                  backgroundColor: colors.inputBg,
                  borderColor: colors.border,
                  color: colors.text,
                },
              ]}
            />
            <Pressable
              disabled={savingName || nameDraft.trim().length === 0 || nameDraft.trim() === connection.deviceName}
              onPress={() => void handleSaveName()}
              style={[
                styles.saveBtn,
                {
                  backgroundColor: colors.cardAlt,
                  opacity:
                    savingName ||
                    nameDraft.trim().length === 0 ||
                    nameDraft.trim() === connection.deviceName
                      ? 0.5
                      : 1,
                },
              ]}
            >
              <Text style={[styles.saveBtnText, { color: colors.text }]}>
                {savingName ? '保存中...' : '保存名称'}
              </Text>
            </Pressable>
          </View>
        </View>

        {/* Paired Hosts List */}
        <Text style={[styles.listTitle, { color: colors.textMuted }]}>
          已配对桌面主机 ({connection.hosts.length})
        </Text>

        {connection.hosts.length === 0 ? (
          <View
            style={[
              styles.emptyCard,
              { backgroundColor: colors.card, borderColor: colors.border },
            ]}
          >
            <Ionicons name="laptop-outline" size={32} color={colors.textSubtle} />
            <Text style={[styles.emptyText, { color: colors.textMuted }]}>
              还没有已配对的桌面 Flint 主机
            </Text>
            <Pressable
              onPress={() => router.push('/pair')}
              style={[styles.primaryBtn, { backgroundColor: colors.accent }]}
            >
              <Text style={styles.primaryBtnText}>立即扫码配对</Text>
            </Pressable>
          </View>
        ) : (
          connection.hosts.map((host) => {
            const isActive =
              !connection.isDemoMode && connection.activeHostId === host.hostId;
            return (
              <View
                key={host.hostId}
                style={[
                  styles.card,
                  {
                    backgroundColor: colors.card,
                    borderColor: isActive ? colors.accent : colors.border,
                  },
                ]}
              >
                <View style={styles.rowBetween}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <Text style={[styles.hostTitle, { color: colors.text }]}>
                      {host.hostName}
                    </Text>
                    {isActive && (
                      <View style={[styles.activeTag, { backgroundColor: colors.accentSoft }]}>
                        <Text style={[styles.activeTagText, { color: colors.accentText }]}>
                          当前激活
                        </Text>
                      </View>
                    )}
                  </View>
                  {host.pairedAt ? (
                    <Text style={[styles.timeText, { color: colors.textSubtle }]}>
                      配对于 {formatRelativeTime(host.pairedAt)}
                    </Text>
                  ) : null}
                </View>

                <View style={styles.diagBlock}>
                  <Text style={[styles.diagLabel, { color: colors.textSubtle }]}>Host ID</Text>
                  <Text
                    selectable
                    style={[styles.diagValue, { color: colors.textMuted, fontFamily: monoFont }]}
                  >
                    {host.hostId}
                  </Text>

                  <Text style={[styles.diagLabel, { color: colors.textSubtle }]}>
                    LAN 端点 ({host.endpoints.lan.length})
                  </Text>
                  <Text
                    selectable
                    style={[styles.diagValue, { color: colors.textMuted, fontFamily: monoFont }]}
                  >
                    {host.endpoints.lan.length > 0 ? host.endpoints.lan.join('\n') : '(无)'}
                  </Text>

                  <Text style={[styles.diagLabel, { color: colors.textSubtle }]}>Relay 端点</Text>
                  <Text
                    selectable
                    style={[styles.diagValue, { color: colors.textMuted, fontFamily: monoFont }]}
                  >
                    {host.endpoints.relay ?? '(未配置)'}
                  </Text>
                </View>

                <View style={styles.hostActions}>
                  <Pressable
                    disabled={connection.connectionState === 'connecting' || connection.connectionState === 'pairing'}
                    onPress={() => void connection.connectToHost(host.hostId)}
                    style={[
                      styles.hostActionBtn,
                      {
                        backgroundColor: isActive ? colors.cardAlt : colors.accentSoft,
                        opacity:
                          connection.connectionState === 'connecting' ||
                          connection.connectionState === 'pairing'
                            ? 0.5
                            : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.hostActionText,
                        { color: isActive ? colors.text : colors.accentText },
                      ]}
                    >
                      {isActive ? '重新探测连接' : '切换到此主机'}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => handleDeleteHost(host.hostId, host.hostName)}
                    style={[styles.deleteBtn, { backgroundColor: colors.dangerSoft }]}
                  >
                    <Ionicons name="trash-outline" size={16} color={colors.danger} />
                  </Pressable>
                </View>
              </View>
            );
          })
        )}

        {connection.lastError ? (
          <View style={[styles.errorCard, { backgroundColor: colors.dangerSoft }]}>
            <Text style={[styles.errorCardText, { color: colors.danger }]}>
              最近连接错误：{connection.lastError}
            </Text>
          </View>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  content: {
    padding: 16,
    gap: 12,
    paddingBottom: 36,
  },
  card: {
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  label: {
    fontSize: 12.5,
  },
  value: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  monoVal: {
    fontSize: 12,
  },
  nameRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 4,
  },
  nameInput: {
    flex: 1,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 11,
    paddingVertical: 8,
    fontSize: 13.5,
  },
  saveBtn: {
    paddingHorizontal: 13,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  saveBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  listTitle: {
    fontSize: 12.5,
    fontWeight: '700',
    marginTop: 4,
  },
  emptyCard: {
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 26,
    alignItems: 'center',
    gap: 10,
  },
  emptyText: {
    fontSize: 13.5,
  },
  primaryBtn: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 11,
    marginTop: 4,
  },
  primaryBtnText: {
    color: '#0B0D12',
    fontSize: 13.5,
    fontWeight: '700',
  },
  hostTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  activeTag: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  activeTagText: {
    fontSize: 11,
    fontWeight: '700',
  },
  timeText: {
    fontSize: 11.5,
  },
  diagBlock: {
    gap: 3,
  },
  diagLabel: {
    fontSize: 11,
    fontWeight: '600',
    marginTop: 4,
  },
  diagValue: {
    fontSize: 11.5,
    lineHeight: 17,
  },
  hostActions: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 4,
  },
  hostActionBtn: {
    flex: 1,
    paddingVertical: 9,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hostActionText: {
    fontSize: 13,
    fontWeight: '700',
  },
  deleteBtn: {
    width: 40,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  errorCard: {
    padding: 12,
    borderRadius: 11,
  },
  errorCardText: {
    fontSize: 12.5,
  },
});
