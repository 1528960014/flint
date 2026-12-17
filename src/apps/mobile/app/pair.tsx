import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useConnectionStore } from '../src/store/useConnectionStore';
import { useTheme } from '../src/theme/useTheme';
import { triggerHaptic } from '../src/utils/format';

export default function PairScreen() {
  const { colors, monoFont } = useTheme();
  const router = useRouter();
  const [permission, requestPermission] = useCameraPermissions();

  const hosts = useConnectionStore((s) => s.hosts);
  const savedDeviceName = useConnectionStore((s) => s.deviceName);
  const pairByQrUri = useConnectionStore((s) => s.pairByQrUri);
  const enterDemoMode = useConnectionStore((s) => s.enterDemoMode);

  const [uriInput, setUriInput] = useState('');
  const [deviceName, setDeviceName] = useState(savedDeviceName);
  const [scannerOpen, setScannerOpen] = useState(true);
  const [pairing, setPairing] = useState(false);
  const [enteringDemo, setEnteringDemo] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const pairingInFlightRef = useRef(false);
  const lastScannedRef = useRef<{ data: string; ts: number }>({ data: '', ts: 0 });

  useEffect(() => {
    setDeviceName(savedDeviceName);
  }, [savedDeviceName]);

  const canDismiss = hosts.length > 0;

  const submitPairingUri = async (rawUri: string) => {
    const trimmed = rawUri.trim();
    if (!trimmed) {
      setErrorText('请先扫描二维码或粘贴 flint://pair/v1?d=... 配对链接');
      return;
    }
    if (!trimmed.startsWith('flint://pair/v1?')) {
      setErrorText('配对链接格式无效，须以 flint://pair/v1?d=... 开头');
      return;
    }
    if (pairingInFlightRef.current || pairing) return;

    pairingInFlightRef.current = true;
    setPairing(true);
    setErrorText(null);
    try {
      await pairByQrUri(trimmed, deviceName);
      void triggerHaptic('success');
      router.replace('/(tabs)/chat');
    } catch (err) {
      void triggerHaptic('error');
      setErrorText(err instanceof Error ? err.message : String(err));
      pairingInFlightRef.current = false;
      setPairing(false);
    }
  };

  const handleBarcodeScanned = (result: BarcodeScanningResult) => {
    if (pairingInFlightRef.current || pairing || !result.data) return;
    const now = Date.now();
    if (
      lastScannedRef.current.data === result.data &&
      now - lastScannedRef.current.ts < 2000
    ) {
      return;
    }
    lastScannedRef.current = { data: result.data, ts: now };

    if (!result.data.startsWith('flint://pair/v1')) {
      setErrorText('未识别的二维码，请扫描 Flint 桌面端「连接手机」生成的配对二维码');
      return;
    }
    void triggerHaptic('medium');
    setUriInput(result.data);
    void submitPairingUri(result.data);
  };

  const handleEnterDemo = async () => {
    if (enteringDemo || pairingInFlightRef.current) return;
    setEnteringDemo(true);
    try {
      void triggerHaptic('light');
      await enterDemoMode();
      router.replace('/(tabs)/chat');
    } finally {
      setEnteringDemo(false);
    }
  };
  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.bg }]}>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={[styles.header, { borderBottomColor: colors.border }]}>
          <View style={styles.headerLeft}>
            {canDismiss ? (
              <Pressable onPress={() => router.back()} hitSlop={8}>
                <Ionicons name="arrow-back" size={22} color={colors.text} />
              </Pressable>
            ) : (
              <View style={[styles.brandMark, { backgroundColor: colors.accentSoft }]}>
                <Ionicons name="sparkles" size={16} color={colors.accent} />
              </View>
            )}
            <Text style={[styles.headerTitle, { color: colors.text }]}>配对桌面 Flint</Text>
          </View>

          {hosts.length === 0 && (
            <Pressable
              disabled={enteringDemo || pairing}
              onPress={() => void handleEnterDemo()}
              style={[
                styles.demoBtn,
                { backgroundColor: colors.cardAlt, opacity: enteringDemo || pairing ? 0.5 : 1 },
              ]}
            >
              <Text style={[styles.demoBtnText, { color: colors.textMuted }]}>预览体验</Text>
            </Pressable>
          )}
        </View>

        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          <Text style={[styles.subtitle, { color: colors.textMuted }]}>
            在桌面端 Flint 打开「设置 → 远程设备 → 连接手机」，扫描二维码或直接粘贴配对链接。端到端加密，无需账号登录。
          </Text>

          {/* Camera QR Scanner Card */}
          <View
            style={[
              styles.card,
              { backgroundColor: colors.card, borderColor: colors.border },
            ]}
          >
            <View style={styles.cardHeader}>
              <View style={styles.cardTitleRow}>
                <Ionicons name="scan-outline" size={17} color={colors.accent} />
                <Text style={[styles.cardTitle, { color: colors.text }]}>扫码配对</Text>
              </View>
              <Pressable onPress={() => setScannerOpen((v) => !v)}>
                <Text style={[styles.toggleText, { color: colors.accentText }]}>
                  {scannerOpen ? '收起相机' : '展开相机'}
                </Text>
              </Pressable>
            </View>

            {scannerOpen && (
              <View
                style={[
                  styles.scannerBox,
                  { backgroundColor: colors.bgElevated, borderColor: colors.border },
                ]}
              >
                {!permission ? (
                  <ActivityIndicator color={colors.accent} />
                ) : permission.granted ? (
                  <View style={styles.cameraWrapper}>
                    <CameraView
                      style={StyleSheet.absoluteFill}
                      facing="back"
                      barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                      onBarcodeScanned={pairing ? undefined : handleBarcodeScanned}
                    />
                    <View style={styles.reticleOverlay} pointerEvents="none">
                      <View style={[styles.reticle, { borderColor: colors.accent }]} />
                      <Text style={styles.reticleHint}>将桌面端配对二维码置于框内</Text>
                    </View>
                  </View>
                ) : (
                  <View style={styles.permBox}>
                    <Ionicons name="camera-outline" size={28} color={colors.textSubtle} />
                    <Text style={[styles.permText, { color: colors.textMuted }]}>
                      授予相机权限即可直接扫码配对
                    </Text>
                    <Pressable
                      onPress={() => void requestPermission()}
                      style={[styles.permBtn, { backgroundColor: colors.accent }]}
                    >
                      <Text style={styles.permBtnText}>授权相机</Text>
                    </Pressable>
                  </View>
                )}
              </View>
            )}
          </View>

          {/* Paste Pairing URI Card */}
          <View
            style={[
              styles.card,
              { backgroundColor: colors.card, borderColor: colors.border },
            ]}
          >
            <View style={styles.cardTitleRow}>
              <Ionicons name="link-outline" size={17} color={colors.info} />
              <Text style={[styles.cardTitle, { color: colors.text }]}>
                粘贴配对链接
              </Text>
            </View>

            <TextInput
              value={uriInput}
              onChangeText={(text) => {
                setUriInput(text);
                if (errorText) setErrorText(null);
              }}
              placeholder="flint://pair/v1?d=eyJ2Ijox..."
              placeholderTextColor={colors.textSubtle}
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                styles.uriInput,
                {
                  backgroundColor: colors.inputBg,
                  borderColor: colors.border,
                  color: colors.text,
                  fontFamily: monoFont,
                },
              ]}
            />

            <Text style={[styles.fieldLabel, { color: colors.textMuted }]}>
              本机备注名（将显示在桌面端信任设备列表）
            </Text>
            <TextInput
              value={deviceName}
              onChangeText={setDeviceName}
              placeholder="例如：我的 Android"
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

            {errorText ? (
              <View style={[styles.errorBox, { backgroundColor: colors.dangerSoft }]}>
                <Ionicons name="alert-circle" size={16} color={colors.danger} />
                <Text style={[styles.errorText, { color: colors.danger }]}>{errorText}</Text>
              </View>
            ) : null}

            <Pressable
              disabled={pairing || uriInput.trim().length === 0}
              onPress={() => void submitPairingUri(uriInput)}
              style={({ pressed }) => [
                styles.submitBtn,
                {
                  backgroundColor: colors.accent,
                  opacity:
                    pairing || uriInput.trim().length === 0 ? 0.5 : pressed ? 0.85 : 1,
                },
              ]}
            >
              {pairing ? (
                <ActivityIndicator color="#0B0D12" />
              ) : (
                <>
                  <Ionicons name="shield-checkmark" size={18} color="#0B0D12" />
                  <Text style={styles.submitBtnText}>立即加密配对</Text>
                </>
              )}
            </Pressable>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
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
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  brandMark: {
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: '700',
  },
  demoBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 9,
  },
  demoBtnText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  scrollContent: {
    padding: 16,
    gap: 14,
    paddingBottom: 36,
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 20,
  },
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  cardTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  cardTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  toggleText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  scannerBox: {
    height: 230,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cameraWrapper: {
    width: '100%',
    height: '100%',
  },
  reticleOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  reticle: {
    width: 155,
    height: 155,
    borderRadius: 16,
    borderWidth: 2,
    backgroundColor: 'transparent',
  },
  reticleHint: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '600',
    backgroundColor: 'rgba(0,0,0,0.55)',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
    overflow: 'hidden',
  },
  permBox: {
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 20,
  },
  permText: {
    fontSize: 13,
    textAlign: 'center',
  },
  permBtn: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 10,
  },
  permBtnText: {
    color: '#0B0D12',
    fontSize: 13,
    fontWeight: '700',
  },
  uriInput: {
    minHeight: 82,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 11,
    fontSize: 12,
    textAlignVertical: 'top',
  },
  fieldLabel: {
    fontSize: 12.5,
    fontWeight: '600',
    marginTop: 2,
  },
  nameInput: {
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    borderRadius: 10,
  },
  errorText: {
    fontSize: 12.5,
    flex: 1,
    lineHeight: 18,
  },
  submitBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    paddingVertical: 13,
    borderRadius: 12,
    marginTop: 2,
  },
  submitBtnText: {
    color: '#0B0D12',
    fontSize: 14.5,
    fontWeight: '700',
  },
});
