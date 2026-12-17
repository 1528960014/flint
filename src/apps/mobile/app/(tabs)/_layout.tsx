import React from 'react';
import { StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Tabs } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFlintMobileStore } from '../../src/store/useFlintMobileStore';
import { useTheme } from '../../src/theme/useTheme';

export default function TabsLayout() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const pendingApprovalsCount = useFlintMobileStore((s) => s.pendingApprovals.length);
  const activeAlertsCount = useFlintMobileStore(
    (s) => s.cockpit?.alerts.filter((a) => !a.dismissed).length ?? 0,
  );
  const bottomInset = Math.max(insets.bottom, 6);

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.textSubtle,
        tabBarStyle: {
          backgroundColor: colors.tabBarBg,
          borderTopColor: colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          height: 54 + bottomInset,
          paddingBottom: bottomInset,
          paddingTop: 6,
        },
        tabBarLabelStyle: {
          fontSize: 11,
          fontWeight: '600',
        },
      }}
    >
      <Tabs.Screen
        name="chat"
        options={{
          title: '对话',
          tabBarIcon: ({ color, size }) => (
            <Ionicons
              name="chatbubble-ellipses-outline"
              size={size}
              color={typeof color === 'string' ? color : colors.textSubtle}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="approvals"
        options={{
          title: '审批',
          tabBarBadge: pendingApprovalsCount > 0 ? pendingApprovalsCount : undefined,
          tabBarBadgeStyle: {
            backgroundColor: colors.danger,
            color: '#FFFFFF',
            fontSize: 10.5,
            fontWeight: '700',
          },
          tabBarIcon: ({ color, size }) => (
            <Ionicons
              name="shield-checkmark-outline"
              size={size}
              color={typeof color === 'string' ? color : colors.textSubtle}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="cockpit"
        options={{
          title: '驾驶舱',
          tabBarBadge: activeAlertsCount > 0 ? activeAlertsCount : undefined,
          tabBarBadgeStyle: {
            backgroundColor: colors.warning,
            color: '#0B0D12',
            fontSize: 10.5,
            fontWeight: '700',
          },
          tabBarIcon: ({ color, size }) => (
            <Ionicons
              name="pulse-outline"
              size={size}
              color={typeof color === 'string' ? color : colors.textSubtle}
            />
          ),
        }}
      />
    </Tabs>
  );
}
