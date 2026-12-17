import React, { useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ChatTurnItem } from '../../src/components/ChatTurnItem';
import { HostStatusHeader } from '../../src/components/HostStatusHeader';
import { InlineApprovalBanner } from '../../src/components/InlineApprovalBanner';
import { useConnectionStore } from '../../src/store/useConnectionStore';
import {
  isChiefAssistant,
  useFlintMobileStore,
} from '../../src/store/useFlintMobileStore';
import { useTheme } from '../../src/theme/useTheme';
import { formatRelativeTime, triggerHaptic } from '../../src/utils/format';

export default function ChatTabScreen() {
  const { colors } = useTheme();
  const listRef = useRef<FlatList>(null);
  const scrollTimerRef = useRef<number | undefined>(undefined);
  const [draft, setDraft] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);

  const connectionState = useConnectionStore((s) => s.connectionState);
  const isDemoMode = useConnectionStore((s) => s.isDemoMode);
  const connectionError = useConnectionStore((s) => s.lastError);
  const reconnectNow = useConnectionStore((s) => s.reconnectNow);
  const clearConnectionError = useConnectionStore((s) => s.clearError);

  const mobileError = useFlintMobileStore((s) => s.lastError);
  const clearMobileError = useFlintMobileStore((s) => s.clearError);

  React.useEffect(() => {
    return () => {
      clearTimeout(scrollTimerRef.current);
      scrollTimerRef.current = undefined;
    };
  }, []);
  const assistants = useFlintMobileStore((s) => s.assistants);
  const selectedAssistantId = useFlintMobileStore((s) => s.selectedAssistantId);
  const sessionsByAssistant = useFlintMobileStore((s) => s.sessionsByAssistant);
  const selectedSessionIdByAssistant = useFlintMobileStore(
    (s) => s.selectedSessionIdByAssistant,
  );
  const turnsBySession = useFlintMobileStore((s) => s.turnsBySession);
  const hasMoreBySession = useFlintMobileStore((s) => s.hasMoreBySession);
  const streamingTurnBySession = useFlintMobileStore((s) => s.streamingTurnBySession);
  const loadingHistory = useFlintMobileStore((s) => s.loadingHistory);
  const sendingChat = useFlintMobileStore((s) => s.sendingChat);
  const pendingApprovals = useFlintMobileStore((s) => s.pendingApprovals);
  const resolvingApprovalIds = useFlintMobileStore((s) => s.resolvingApprovalIds);

  const selectAssistant = useFlintMobileStore((s) => s.selectAssistant);
  const selectSession = useFlintMobileStore((s) => s.selectSession);
  const startNewSession = useFlintMobileStore((s) => s.startNewSession);
  const loadMoreHistory = useFlintMobileStore((s) => s.loadMoreHistory);
  const sendMessage = useFlintMobileStore((s) => s.sendMessage);
  const abortCurrentChat = useFlintMobileStore((s) => s.abortCurrentChat);
  const resolveApproval = useFlintMobileStore((s) => s.resolveApproval);

  const activeAssistant = useMemo(
    () => assistants.find((a) => a.assistantId === selectedAssistantId) ?? null,
    [assistants, selectedAssistantId],
  );
  const sessions = selectedAssistantId
    ? (sessionsByAssistant[selectedAssistantId] ?? [])
    : [];
  const activeSessionId = selectedAssistantId
    ? (selectedSessionIdByAssistant[selectedAssistantId] ?? null)
    : null;
  const turns = activeSessionId ? (turnsBySession[activeSessionId] ?? []) : [];
  const hasMore = activeSessionId ? Boolean(hasMoreBySession[activeSessionId]) : false;
  const isStreaming = activeSessionId
    ? Boolean(streamingTurnBySession[activeSessionId])
    : false;

  // Find a pending approval matching current session (or current assistant) for inline banner
  const inlineApproval = useMemo(() => {
    if (pendingApprovals.length === 0) return null;
    if (activeSessionId) {
      const exact = pendingApprovals.find((a) => a.sessionId === activeSessionId);
      if (exact) return exact;
    }
    if (selectedAssistantId) {
      return pendingApprovals.find((a) => a.assistantId === selectedAssistantId) ?? null;
    }
    return null;
  }, [pendingApprovals, activeSessionId, selectedAssistantId]);

  const isConnected =
    isDemoMode ||
    connectionState === 'connected_lan' ||
    connectionState === 'connected_relay';

  const handleSend = async () => {
    const trimmed = draft.trim();
    if (!trimmed || !isConnected || sendingChat) return;
    void triggerHaptic('light');
    setDraft('');
    await sendMessage(trimmed);
    if (useFlintMobileStore.getState().lastError) {
      setDraft((prev) => (prev.length === 0 ? trimmed : prev));
    }
    clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = setTimeout(() => {
      scrollTimerRef.current = undefined;
      listRef.current?.scrollToEnd({ animated: true });
    }, 80) as unknown as number;
  };

  const handleAbort = async () => {
    void triggerHaptic('warning');
    await abortCurrentChat();
  };

  const activeError = mobileError ?? connectionError;

  return (
    <View style={[styles.container, { backgroundColor: colors.bg }]}>
      <HostStatusHeader />

      {activeError ? (
        <View
          style={[
            styles.errorBanner,
            { backgroundColor: colors.dangerSoft, borderBottomColor: colors.border },
          ]}
        >
          <Ionicons name="alert-circle" size={15} color={colors.danger} />
          <Text style={[styles.errorBannerText, { color: colors.danger }]} numberOfLines={2}>
            {activeError}
          </Text>
          {!isConnected && !isDemoMode ? (
            <Pressable onPress={() => void reconnectNow()} hitSlop={8}>
              <Text style={[styles.errorBannerAction, { color: colors.danger }]}>重连</Text>
            </Pressable>
          ) : null}
          <Pressable
            onPress={() => {
              clearMobileError();
              clearConnectionError();
            }}
            hitSlop={8}
          >
            <Ionicons name="close" size={15} color={colors.danger} />
          </Pressable>
        </View>
      ) : null}

      {/* Top Assistant Capsule Strip + Session Controls */}
      <View
        style={[
          styles.assistantStrip,
          { backgroundColor: colors.bgElevated, borderBottomColor: colors.border },
        ]}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.capsuleRow}
          style={{ flex: 1 }}
        >
          {assistants.map((asst) => {
            const active = asst.assistantId === selectedAssistantId;
            const chief = isChiefAssistant(asst);
            const dotColor =
              asst.status === 'running'
                ? colors.accent
                : asst.status === 'waiting'
                  ? colors.warning
                  : colors.success;
            return (
              <Pressable
                key={asst.assistantId}
                onPress={() => void selectAssistant(asst.assistantId)}
                style={[
                  styles.capsule,
                  {
                    backgroundColor: active ? colors.accentSoft : colors.card,
                    borderColor: active ? colors.accent : colors.border,
                  },
                ]}
              >
                <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
                <Text
                  style={[
                    styles.capsuleText,
                    { color: active ? colors.accentText : colors.text },
                  ]}
                  numberOfLines={1}
                >
                  {chief ? '👑 ' : asst.emoji ? `${asst.emoji} ` : ''}
                  {asst.name}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        <View style={styles.stripActions}>
          <Pressable
            onPress={() => setDrawerOpen(true)}
            hitSlop={6}
            style={[
              styles.stripIconBtn,
              { backgroundColor: colors.card, borderColor: colors.border },
            ]}
          >
            <Ionicons name="list-outline" size={17} color={colors.textMuted} />
          </Pressable>
          <Pressable
            onPress={() => {
              if (selectedAssistantId) {
                void startNewSession(selectedAssistantId);
              }
            }}
            hitSlop={6}
            style={[
              styles.stripIconBtn,
              { backgroundColor: colors.card, borderColor: colors.border },
            ]}
          >
            <Ionicons name="create-outline" size={17} color={colors.accentText} />
          </Pressable>
        </View>
      </View>

      {/* Main Message Stream + Inline Approval + Composer */}
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 76 : 0}
      >
        <FlatList
          ref={listRef}
          data={turns}
          keyExtractor={(item) => item.turnId}
          contentContainerStyle={styles.listContent}
          onContentSizeChange={() => {
            if (isStreaming) {
              listRef.current?.scrollToEnd({ animated: false });
            }
          }}
          ListHeaderComponent={
            hasMore && selectedAssistantId && activeSessionId ? (
              <Pressable
                onPress={() => void loadMoreHistory(selectedAssistantId, activeSessionId)}
                style={[styles.loadMoreBtn, { backgroundColor: colors.cardAlt }]}
              >
                {loadingHistory ? (
                  <ActivityIndicator size="small" color={colors.accent} />
                ) : (
                  <Text style={[styles.loadMoreText, { color: colors.textMuted }]}>
                    加载更早消息
                  </Text>
                )}
              </Pressable>
            ) : undefined
          }
          ListEmptyComponent={
            <View style={styles.emptyState}>
              <Text style={[styles.emptyTitle, { color: colors.text }]}>
                {activeAssistant
                  ? `与 ${activeAssistant.name} 开始新对话`
                  : '等待连接桌面端 Flint'}
              </Text>
              <Text style={[styles.emptySub, { color: colors.textSubtle }]}>
                消息全程通过 X25519 + AES-256-GCM 端到端加密传输
              </Text>
            </View>
          }
          renderItem={({ item }) => <ChatTurnItem turn={item} />}
        />

        {/* Inline Pending Approval Bar above composer */}
        {inlineApproval ? (
          <InlineApprovalBanner
            approval={inlineApproval}
            busy={Boolean(resolvingApprovalIds[inlineApproval.approvalId])}
            onResolve={resolveApproval}
          />
        ) : null}

        {/* Bottom Composer */}
        <View
          style={[
            styles.composerBar,
            { backgroundColor: colors.bgElevated, borderTopColor: colors.border },
          ]}
        >
          <TextInput
            value={draft}
            onChangeText={setDraft}
            placeholder={
              activeAssistant
                ? `发消息给 ${activeAssistant.name}...`
                : '连接主机后即可发送消息...'
            }
            placeholderTextColor={colors.textSubtle}
            multiline
            maxLength={4000}
            editable={isConnected}
            style={[
              styles.input,
              {
                backgroundColor: colors.inputBg,
                borderColor: colors.border,
                color: colors.text,
              },
            ]}
          />

          {isStreaming ? (
            <Pressable
              onPress={() => void handleAbort()}
              style={[styles.sendBtn, { backgroundColor: colors.danger }]}
            >
              <Ionicons name="stop" size={18} color="#FFFFFF" />
            </Pressable>
          ) : (
            <Pressable
              disabled={!isConnected || sendingChat || draft.trim().length === 0}
              onPress={() => void handleSend()}
              style={[
                styles.sendBtn,
                {
                  backgroundColor: colors.accent,
                  opacity:
                    !isConnected || sendingChat || draft.trim().length === 0 ? 0.45 : 1,
                },
              ]}
            >
              {sendingChat ? (
                <ActivityIndicator size="small" color="#0B0D12" />
              ) : (
                <Ionicons name="arrow-up" size={20} color="#0B0D12" />
              )}
            </Pressable>
          )}
        </View>
      </KeyboardAvoidingView>

      {/* Session List Drawer Modal */}
      <Modal
        visible={drawerOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setDrawerOpen(false)}
      >
        <Pressable
          style={[styles.drawerOverlay, { backgroundColor: colors.overlay }]}
          onPress={() => setDrawerOpen(false)}
        >
          <Pressable
            style={[
              styles.drawerSheet,
              { backgroundColor: colors.bgElevated, borderColor: colors.borderStrong },
            ]}
            onPress={() => {}}
          >
            <View style={styles.drawerHeader}>
              <Text style={[styles.drawerTitle, { color: colors.text }]}>
                {activeAssistant ? `${activeAssistant.name} 的会话` : '历史会话'}
              </Text>
              <Pressable
                onPress={() => {
                  setDrawerOpen(false);
                  if (selectedAssistantId) {
                    void startNewSession(selectedAssistantId);
                  }
                }}
                style={[styles.newSessionBtn, { backgroundColor: colors.accentSoft }]}
              >
                <Ionicons name="add" size={15} color={colors.accentText} />
                <Text style={[styles.newSessionText, { color: colors.accentText }]}>
                  新建对话
                </Text>
              </Pressable>
            </View>

            <ScrollView style={styles.sessionList}>
              {sessions.length === 0 ? (
                <Text style={[styles.emptySessionText, { color: colors.textSubtle }]}>
                  暂无历史会话，直接在底部输入即可创建。
                </Text>
              ) : (
                sessions.map((sess) => {
                  const isSelected = sess.sessionId === activeSessionId;
                  return (
                    <Pressable
                      key={sess.sessionId}
                      onPress={() => {
                        setDrawerOpen(false);
                        if (selectedAssistantId) {
                          void selectSession(selectedAssistantId, sess.sessionId);
                        }
                      }}
                      style={[
                        styles.sessionRow,
                        {
                          backgroundColor: isSelected ? colors.accentSoft : colors.card,
                          borderColor: isSelected ? colors.accent : colors.border,
                        },
                      ]}
                    >
                      <View style={styles.sessionRowTop}>
                        <Text
                          style={[styles.sessionTitle, { color: colors.text }]}
                          numberOfLines={1}
                        >
                          {sess.title || sess.sessionId}
                        </Text>
                        <Text style={[styles.sessionTime, { color: colors.textSubtle }]}>
                          {formatRelativeTime(sess.updatedAt)}
                        </Text>
                      </View>
                      {sess.lastMessagePreview ? (
                        <Text
                          style={[styles.sessionPreview, { color: colors.textMuted }]}
                          numberOfLines={1}
                        >
                          {sess.lastMessagePreview}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })
              )}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  errorBannerText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
  },
  errorBannerAction: {
    fontSize: 12,
    fontWeight: '700',
  },
  assistantStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    paddingLeft: 12,
    paddingRight: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  capsuleRow: {
    gap: 7,
    paddingRight: 6,
  },
  capsule: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  capsuleText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  stripActions: {
    flexDirection: 'row',
    gap: 6,
  },
  stripIconBtn: {
    width: 31,
    height: 31,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  listContent: {
    paddingTop: 12,
    paddingBottom: 14,
    flexGrow: 1,
  },
  loadMoreBtn: {
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 12,
    marginBottom: 12,
  },
  loadMoreText: {
    fontSize: 12,
    fontWeight: '600',
  },
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 30,
    paddingVertical: 60,
    gap: 8,
  },
  emptyTitle: {
    fontSize: 15.5,
    fontWeight: '700',
    textAlign: 'center',
  },
  emptySub: {
    fontSize: 12.5,
    textAlign: 'center',
  },
  composerBar: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  input: {
    flex: 1,
    minHeight: 40,
    maxHeight: 115,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 13,
    paddingVertical: 9,
    fontSize: 14.5,
  },
  sendBtn: {
    width: 40,
    height: 40,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  drawerOverlay: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  drawerSheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: StyleSheet.hairlineWidth,
    padding: 16,
    paddingBottom: 28,
    maxHeight: '72%',
  },
  drawerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  drawerTitle: {
    fontSize: 15.5,
    fontWeight: '700',
  },
  newSessionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 9,
  },
  newSessionText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  sessionList: {
    maxHeight: 360,
  },
  emptySessionText: {
    textAlign: 'center',
    paddingVertical: 24,
    fontSize: 13,
  },
  sessionRow: {
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 8,
    gap: 4,
  },
  sessionRowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sessionTitle: {
    fontSize: 14,
    fontWeight: '600',
    flex: 1,
  },
  sessionTime: {
    fontSize: 11.5,
  },
  sessionPreview: {
    fontSize: 12.5,
  },
});
