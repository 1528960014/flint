import React from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { Redirect } from 'expo-router';
import { useConnectionStore } from '../src/store/useConnectionStore';
import { useTheme } from '../src/theme/useTheme';

export default function IndexScreen() {
  const { colors } = useTheme();
  const initialized = useConnectionStore((s) => s.initialized);
  const hostsCount = useConnectionStore((s) => s.hosts.length);
  const isDemoMode = useConnectionStore((s) => s.isDemoMode);

  if (!initialized) {
    return (
      <View style={[styles.center, { backgroundColor: colors.bg }]}>
        <ActivityIndicator size="large" color={colors.accent} />
        <Text style={[styles.label, { color: colors.textMuted }]}>正在启动 Flint...</Text>
      </View>
    );
  }

  if (hostsCount > 0 || isDemoMode) {
    return <Redirect href="/(tabs)/chat" />;
  }

  return <Redirect href="/pair" />;
}

const styles = StyleSheet.create({
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  label: {
    fontSize: 14,
  },
});
