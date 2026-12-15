import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '../theme/useTheme';

interface BlockSegment {
  type: 'text' | 'code';
  content: string;
  lang?: string;
}

function parseCodeBlocks(raw: string): BlockSegment[] {
  const segments: BlockSegment[] = [];
  const regex = /```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(raw)) !== null) {
    if (match.index > lastIdx) {
      segments.push({ type: 'text', content: raw.slice(lastIdx, match.index) });
    }
    segments.push({
      type: 'code',
      lang: match[1] || undefined,
      content: (match[2] ?? '').replace(/\n$/, ''),
    });
    lastIdx = regex.lastIndex;
  }

  if (lastIdx < raw.length) {
    segments.push({ type: 'text', content: raw.slice(lastIdx) });
  }
  return segments;
}

function renderInlineCode(
  text: string,
  textColor: string,
  codeBg: string,
  monoFont: string,
) {
  const parts = text.split(/(`[^`\n]+`)/g);
  return parts.map((part, i) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <Text
          key={i}
          style={{
            fontFamily: monoFont,
            fontSize: 13,
            backgroundColor: codeBg,
            color: textColor,
          }}
        >
          {` ${part.slice(1, -1)} `}
        </Text>
      );
    }
    return <Text key={i}>{part}</Text>;
  });
}

export function MessageContent({
  content,
  textColor,
}: {
  content: string;
  textColor?: string;
}) {
  const { colors, monoFont } = useTheme();
  const resolvedTextColor = textColor ?? colors.text;
  const blocks = parseCodeBlocks(content);

  return (
    <View style={styles.container}>
      {blocks.map((seg, idx) => {
        if (seg.type === 'code') {
          return (
            <View
              key={idx}
              style={[
                styles.codeCard,
                { backgroundColor: colors.codeBg, borderColor: colors.border },
              ]}
            >
              {seg.lang ? (
                <Text style={[styles.codeLang, { color: colors.textSubtle }]}>
                  {seg.lang}
                </Text>
              ) : null}
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <Text
                  selectable
                  style={[
                    styles.codeBody,
                    { color: colors.codeText, fontFamily: monoFont },
                  ]}
                >
                  {seg.content}
                </Text>
              </ScrollView>
            </View>
          );
        }

        const trimmed = seg.content.trim();
        if (!trimmed) return null;
        return (
          <Text
            key={idx}
            selectable
            style={[styles.bodyText, { color: resolvedTextColor }]}
          >
            {renderInlineCode(trimmed, resolvedTextColor, colors.cardAlt, monoFont)}
          </Text>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 8,
  },
  bodyText: {
    fontSize: 14.5,
    lineHeight: 22,
  },
  codeCard: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  codeLang: {
    fontSize: 10.5,
    textTransform: 'uppercase',
    marginBottom: 4,
    fontWeight: '600',
  },
  codeBody: {
    fontSize: 12.5,
    lineHeight: 18,
  },
});
