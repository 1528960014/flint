# Flint Mobile (Android Expo / React Native)

Android client for Flint Desktop (`flint-daemon` `mobile/v1` protocol + `flint-relay` zero-trust E2EE tunnel).

## Features (MVP)

- **QR Pairing & Device Management** (`app/pair.tsx`, `app/devices.tsx`): Scan `flint://pair/v1?d=...` or paste pairing URI directly; hardware-backed key storage via `expo-secure-store`; offline preview mode for UI inspection without a desktop host.
- **Tab 1 — Chat** (`app/(tabs)/chat.tsx`): Chief pinned first + L1 assistant capsule switcher, session drawer & new chat, streaming delta rendering, collapsible thinking blocks, tool call capsules, monospace code blocks, inline pending approval banner above composer, send/abort toggle.
- **Tab 2 — Approvals** (`app/(tabs)/approvals.tsx`): Risk-badged pending approval cards (`拒绝` / `本次允许` / `本会话允许`), haptic feedback, real-time sync when resolved on desktop, collapsible recently resolved history.
- **Tab 3 — Cockpit** (`app/(tabs)/cockpit.tsx`): Active Missions / Running Jobs / Chief Alerts overview, one-tap patrol trigger, alert dismiss, L1 assistant quick jump to Chat, BG Job & Worker modal with live monospace tail logs, stop/cancel/dismiss and worker follow-up send.

## Local Development & Verification

```powershell
cd src/apps/mobile
npm install --legacy-peer-deps
npm run type-check
npm test
npx expo config --type public
npx expo export --platform android --output-dir .tmp-export
```

## Building Android APK (Local Gradle / Prebuild)

### Debug APK (USB device / Emulator)
```powershell
cd src/apps/mobile
npx expo prebuild --platform android --clean
cd android
.\gradlew.bat assembleDebug
# Output: android/app/build/outputs/apk/debug/app-debug.apk
```

### Release APK
```powershell
cd src/apps/mobile
npx expo prebuild --platform android --clean
cd android
.\gradlew.bat assembleRelease
# Output: android/app/build/outputs/apk/release/app-release.apk
```
