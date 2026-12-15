import React, { useEffect } from 'react';
import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useConnectionStore } from '../src/store/useConnectionStore';
import { useTheme } from '../src/theme/useTheme';

export default function RootLayout() {
  const { colors, isDark } = useTheme();
  const bootstrap = useConnectionStore((s) => s.bootstrap);
  const handleNetworkChange = useConnectionStore((s) => s.handleNetworkChange);

  useEffect(() => {
    void bootstrap();

    const unsubNet = NetInfo.addEventListener((netState) => {
      const connected =
        netState.isConnected !== null ? Boolean(netState.isConnected) : true;
      handleNetworkChange(connected, String(netState.type));
    });

    const appSub = AppState.addEventListener('change', (nextAppState) => {
      if (nextAppState === 'active') {
        const st = useConnectionStore.getState();
        if (!st.isDemoMode && st.activeHostId && st.connectionState === 'disconnected') {
          void st.reconnectNow();
        }
      }
    });

    return () => {
      unsubNet();
      appSub.remove();
    };
  }, [bootstrap, handleNetworkChange]);

  return (
    <SafeAreaProvider>
      <StatusBar style={isDark ? 'light' : 'dark'} />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.bg },
        }}
      >
        <Stack.Screen name="index" />
        <Stack.Screen name="(tabs)" />
        <Stack.Screen
          name="pair"
          options={{
            presentation: 'modal',
          }}
        />
        <Stack.Screen
          name="devices"
          options={{
            presentation: 'card',
          }}
        />
      </Stack>
    </SafeAreaProvider>
  );
}
