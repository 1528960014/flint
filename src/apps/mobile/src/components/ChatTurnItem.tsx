import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import type { MobileChatTurn } from '@flint/mobile-sdk';
import { useTheme } from '../theme/useTheme';
import { formatRelativeTime } from '../utils/format';
import { MessageContent } from './MessageContent';

export function ChatTurnItem({ turn }: { turn: MobileChatTurn }) {
  const { colors, monoFont } = useTheme();
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [expandedToolId, setExpandedToolId] = useState<string | null>(null);

  if (turn.role === 'user') {
    return (
      <View style={styles.userRow}>
        <View
          style={[
            styles.userBubble,
            { backgroundColor: colors.userBubble },
          ]}
        >
          <MessageContent content={turn.content} textColor={colors.userBubbleText} />
        </View>
      </View>
    );
  }

  const isStreaming = turn.state === 'streaming' || turn.state === 'queued';

  return (
    <View style={styles.assistantRow}>
      <View
        style={[
          styles.assistantCard,
          { backgroundColor: colors.card, borderColor: colors.border },
        ]}
      >
        {/* Collapsible thinking block */}
        {turn.thinking && turn.thinking.trim().length > 0 && (
          <Pressable
            onPress={() => setThinkingOpen((prev) => !prev)}
            style={[
              styles.thinkingBox,
              { backgroundColor: colors.cardAlt, borderColor: colors.border },
            ]}
          >
            <View style={styles.thinkingHeader}>
              <Ionicons
                name={thinkingOpen ? 'chevron-down' : 'chevron-forward'}
                size={13}
                color={colors.textSubtle}
              />
              <Text style={[styles.thinkingTitle, { color: colors.textSubtle }]}>
                思考过程
              </Text>
            </View>
            {thinkingOpen && (
              <Text style={[styles.thinkingText, { color: colors.textMuted }]}>
                {turn.thinking}
              </Text>
            )}
          </Pressable>
        )}

        {/* Tool call capsules */}
        {turn.toolCalls && turn.toolCalls.length > 0 && (
          <View style={styles.toolList}>
            {turn.toolCalls.map((tc) => {
              const expanded = expandedToolId === tc.id;
              const statusIcon =
                tc.status === 'completed'
                  ? 'checkmark-circle'
                  : tc.status === 'failed'
                    ? 'close-circle'
                    : 'time-outline';
              const statusColor =
                tc.status === 'completed'
                  ? colors.success
                  : tc.status === 'failed'
                    ? colors.danger
                    : colors.warning;
              return (
                <Pressable
                  key={tc.id}
                  onPress={() => setExpandedToolId(expanded ? null : tc.id)}
                  style={[
                    styles.toolCapsule,
                    { backgroundColor: colors.bgElevated, borderColor: colors.border },
                  ]}
                >
                  <View style={styles.toolCapsuleRow}>
                    <Ionicons name={statusIcon} size={13} color={statusColor} />
                    <Text
                      style={[
                        styles.toolName,
                        { color: colors.text, fontFamily: monoFont },
                      ]}
                      numberOfLines={1}
                    >
                      {tc.name}
                    </Text>
                    {tc.summary ? (
                      <Text
                        style={[styles.toolSummaryInline, { color: colors.textSubtle }]}
                        numberOfLines={1}
                      >
                        {tc.summary}
                      </Text>
                    ) : null}
                  </View>
                  {expanded && tc.summary && (
                    <Text style={[styles.toolExpanded, { color: colors.textMuted }]}>
                      {tc.summary}
                    </Text>
                  )}
                </Pressable>
              );
            })}
          </View>
        )}

        {/* Main message content */}
        {turn.content.length > 0 ? (
          <MessageContent content={turn.content} />
        ) : isStreaming ? (
          <Text style={[styles.streamingPlaceholder, { color: colors.textSubtle }]}>
            {turn.state === 'queued' ? '排队等待响应...' : '正在生成回复...'}
          </Text>
        ) : null}

        {turn.error ? (
          <View style={[styles.errorBox, { backgroundColor: colors.dangerSoft }]}>
            <Text style={[styles.errorText, { color: colors.danger }]}>{turn.error}</Text>
          </View>
        ) : null}

        <View style={styles.metaRow}>
          {isStreaming ? (
            <View style={styles.streamingBadge}>
              <View style={[styles.streamingDot, { backgroundColor: colors.accent }]} />
              <Text style={[styles.metaText, { color: colors.accentText }]}>输出中</Text>
            </View>
          ) : turn.state === 'aborted' ? (
            <Text style={[styles.metaText, { color: colors.warning }]}>已打断</Text>
          ) : (
            <Text style={[styles.metaText, { color: colors.textSubtle }]}>
              {formatRelativeTime(turn.updatedAt ?? turn.createdAt)}
            </Text>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  userRow: {
    alignItems: 'flex-end',
    marginBottom: 10,
    paddingHorizontal: 14,
  },
  userBubble: {
    maxWidth: '86%',
    borderRadius: 16,
    borderBottomRightRadius: 4,
    paddingHorizontal: 13,
    paddingVertical: 10,
  },
  assistantRow: {
    marginBottom: 12,
    paddingHorizontal: 14,
  },
  assistantCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 13,
    paddingVertical: 11,
    gap: 8,
  },
  thinkingBox: {
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  thinkingHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  thinkingTitle: {
    fontSize: 12,
    fontWeight: '600',
  },
  thinkingText: {
    fontSize: 12.5,
    lineHeight: 18,
    marginTop: 6,
  },
  toolList: {
    gap: 5,
  },
  toolCapsule: {
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  toolCapsuleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  toolName: {
    fontSize: 12,
    fontWeight: '600',
  },
  toolSummaryInline: {
    fontSize: 11.5,
    flex: 1,
  },
  toolExpanded: {
    fontSize: 12,
    marginTop: 5,
    lineHeight: 17,
  },
  streamingPlaceholder: {
    fontSize: 13.5,
    fontStyle: 'italic',
  },
  errorBox: {
    borderRadius: 8,
    padding: 8,
  },
  errorText: {
    fontSize: 12.5,
  },
  metaRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
  },
  streamingBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  streamingDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  metaText: {
    fontSize: 11,
  },
});
