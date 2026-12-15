import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { MobileJobSummary } from '@flint/mobile-sdk';
import { jobDetailKey, useFlintMobileStore } from '../store/useFlintMobileStore';
import { useTheme } from '../theme/useTheme';
import { formatRelativeTime, triggerHaptic } from '../utils/format';

export function JobDetailModal({
  job,
  onClose,
}: {
  job: MobileJobSummary | null;
  onClose: () => void;
}) {
  const { colors, monoFont } = useTheme();
  const [followUpText, setFollowUpText] = useState('');
  const [loading, setLoading] = useState(false);

  const key = job ? jobDetailKey(job.kind, job.id) : '';
  const detail = useFlintMobileStore((s) => (key ? s.jobDetailsByKey[key] : undefined));
  const busy = useFlintMobileStore((s) => (key ? Boolean(s.jobActionBusy[key]) : false));
  const fetchJobDetail = useFlintMobileStore((s) => s.fetchJobDetail);
  const performJobAction = useFlintMobileStore((s) => s.performJobAction);

  useEffect(() => {
    if (!job) return;
    let active = true;
    setLoading(true);
    void fetchJobDetail(job.kind, job.id, 120).finally(() => {
      if (active) setLoading(false);
    });

    const interval = setInterval(() => {
      void fetchJobDetail(job.kind, job.id, 120);
    }, 2500);

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [job, fetchJobDetail]);

  if (!job) return null;

  const status = detail?.status ?? job.status;
  const isRunning = status === 'running' || status === 'queued' || status === 'working';
  const exitCode = detail?.exitCode ?? job.exitCode;
  const logs = detail?.logTail ?? [];

  const handleStop = async () => {
    void triggerHaptic('warning');
    const action = job.kind === 'bg_job' ? 'cancel' : 'stop';
    await performJobAction(job.kind, job.id, action);
  };

  const handleDismiss = async () => {
    void triggerHaptic('light');
    const ok = await performJobAction(job.kind, job.id, 'dismiss');
    if (ok) onClose();
  };

  const handleSendWorkerMsg = async () => {
    const trimmed = followUpText.trim();
    if (!trimmed) return;
    void triggerHaptic('light');
    const ok = await performJobAction(job.kind, job.id, 'send', trimmed);
    if (ok) setFollowUpText('');
  };

  return (
    <Modal visible={Boolean(job)} animationType="slide" onRequestClose={onClose}>
      <SafeAreaView style={[styles.container, { backgroundColor: colors.bg }]}>
        <View style={[styles.header, { borderBottomColor: colors.border }]}>
          <View style={{ flex: 1 }}>
            <View style={styles.titleRow}>
              <View
                style={[
                  styles.kindBadge,
                  {
                    backgroundColor:
                      job.kind === 'worker' ? colors.relaySoft : colors.infoSoft,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.kindText,
                    { color: job.kind === 'worker' ? colors.relay : colors.info },
                  ]}
                >
                  {job.kind === 'worker' ? 'Worker' : 'BG Job'}
                </Text>
              </View>
              <Text style={[styles.statusLabel, { color: colors.textMuted }]}>
                {status}
                {exitCode !== undefined && exitCode !== null ? ` (exit ${exitCode})` : ''}
              </Text>
            </View>
            <Text style={[styles.title, { color: colors.text }]} numberOfLines={2}>
              {detail?.title ?? job.title}
            </Text>
          </View>

          <Pressable onPress={onClose} hitSlop={10} style={styles.closeBtn}>
            <Ionicons name="close" size={22} color={colors.textMuted} />
          </Pressable>
        </View>

        <View style={styles.subHeader}>
          <Text style={[styles.subText, { color: colors.textSubtle, fontFamily: monoFont }]}>
            ID: {job.id}
          </Text>
          <Text style={[styles.subText, { color: colors.textSubtle }]}>
            更新于 {formatRelativeTime(detail?.updatedAt ?? job.updatedAt)}
          </Text>
        </View>

        <View
          style={[
            styles.terminalBox,
            { backgroundColor: colors.codeBg, borderColor: colors.border },
          ]}
        >
          {loading && logs.length === 0 ? (
            <ActivityIndicator color={colors.accent} style={{ marginTop: 24 }} />
          ) : (
            <ScrollView style={styles.logScroll}>
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <Text
                  selectable
                  style={[
                    styles.logText,
                    { color: colors.codeText, fontFamily: monoFont },
                  ]}
                >
                  {logs.length > 0 ? logs.join('\n') : '(暂无日志输出)'}
                </Text>
              </ScrollView>
            </ScrollView>
          )}
        </View>

        {job.kind === 'worker' && (
          <View
            style={[
              styles.workerSendRow,
              { backgroundColor: colors.bgElevated, borderColor: colors.border },
            ]}
          >
            <TextInput
              value={followUpText}
              onChangeText={setFollowUpText}
              placeholder="向该 Worker 发送跟进指令..."
              placeholderTextColor={colors.textSubtle}
              style={[
                styles.workerInput,
                { backgroundColor: colors.inputBg, color: colors.text },
              ]}
            />
            <Pressable
              disabled={busy || followUpText.trim().length === 0}
              onPress={() => void handleSendWorkerMsg()}
              style={[
                styles.sendBtn,
                {
                  backgroundColor: colors.accent,
                  opacity: busy || followUpText.trim().length === 0 ? 0.5 : 1,
                },
              ]}
            >
              <Ionicons name="send" size={16} color="#0B0D12" />
            </Pressable>
          </View>
        )}

        <View style={[styles.footer, { borderTopColor: colors.border }]}>
          <Pressable
            onPress={() => void fetchJobDetail(job.kind, job.id, 120)}
            style={[
              styles.actionBtn,
              { backgroundColor: colors.cardAlt, borderColor: colors.border },
            ]}
          >
            <Ionicons name="refresh" size={16} color={colors.text} />
            <Text style={[styles.actionBtnText, { color: colors.text }]}>刷新日志</Text>
          </Pressable>

          {isRunning ? (
            <Pressable
              disabled={busy}
              onPress={() => void handleStop()}
              style={[
                styles.actionBtn,
                { backgroundColor: colors.dangerSoft, opacity: busy ? 0.5 : 1 },
              ]}
            >
              <Ionicons name="stop-circle-outline" size={17} color={colors.danger} />
              <Text style={[styles.actionBtnText, { color: colors.danger }]}>停止任务</Text>
            </Pressable>
          ) : (
            <Pressable
              disabled={busy}
              onPress={() => void handleDismiss()}
              style={[
                styles.actionBtn,
                { backgroundColor: colors.cardAlt, opacity: busy ? 0.5 : 1 },
              ]}
            >
              <Ionicons name="trash-outline" size={16} color={colors.textMuted} />
              <Text style={[styles.actionBtnText, { color: colors.textMuted }]}>清理记录</Text>
            </Pressable>
          )}
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 4,
  },
  kindBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  kindText: {
    fontSize: 11,
    fontWeight: '700',
  },
  statusLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  title: {
    fontSize: 16,
    fontWeight: '700',
  },
  closeBtn: {
    padding: 4,
  },
  subHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  subText: {
    fontSize: 11.5,
  },
  terminalBox: {
    flex: 1,
    marginHorizontal: 14,
    marginBottom: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
  },
  logScroll: {
    flex: 1,
  },
  logText: {
    fontSize: 11.5,
    lineHeight: 18,
  },
  workerSendRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 14,
    marginBottom: 10,
    gap: 8,
  },
  workerInput: {
    flex: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 13.5,
  },
  sendBtn: {
    width: 40,
    height: 40,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footer: {
    flexDirection: 'row',
    gap: 10,
    padding: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  actionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 11,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'transparent',
  },
  actionBtnText: {
    fontSize: 13.5,
    fontWeight: '700',
  },
});
