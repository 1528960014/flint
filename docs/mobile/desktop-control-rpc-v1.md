# Flint Mobile Gateway — Desktop Control RPC Contract (v1)

Status: **Authoritative Contract (M1)**  
Shared by:
- Backend (`flint-daemon-rpc`): `src/crates/flint/daemon-rpc/src/mobile_gateway/`
- Desktop UI (`src/web-ui`): `src/web-ui/src/infrastructure/api/service-api/MobileGatewayAPI.ts` & `RemoteDevicesSettingsPage.tsx`

All commands are registered on `DaemonRouter` in `snake_case`, using camelCase JSON field names in params & responses (accepting both camelCase and snake_case on input via `serde(alias)` where helpful).

---

## 1. Data Shapes

### `TrustedMobileDevice`
```ts
export interface TrustedMobileDevice {
  clientId: string;
  clientName: string;
  pairedAt: number;       // unix seconds
  lastSeenAt: number;     // unix seconds
  online: boolean;
  transport: 'lan' | 'relay' | null;
}
```

### `MobileGatewayStatus`
```ts
export interface MobileGatewayStatus {
  enabled: boolean;
  lanListening: boolean;
  lanPort: number;
  lanUrls: string[];      // e.g. ["ws://192.168.1.105:18790/mobile/v1"]
  relayUrl: string | null;
  relayConnected: boolean;
  hostId: string;
  hostName: string;
  connectedClientIds: string[];
  trustedDevices: TrustedMobileDevice[];
  lastError: string | null;
}
```

### `MobilePairingQrResult`
```ts
export interface MobilePairingQrResult {
  qrUri: string;          // flint://pair/v1?d=...
  qrSvg: string;          // self-contained SVG string rendered by daemon
  pairToken: string;      // 64 hex chars
  expiresAt: number;      // unix seconds
  lanUrls: string[];
  relayUrl: string | null;
}
```

---

## 2. Registered Daemon Commands (6)

| Command | Request Params | Response |
| :--- | :--- | :--- |
| `mobile_gateway_status` | `{}` | `MobileGatewayStatus` |
| `mobile_gateway_configure` | `{ enabled?: boolean, lanPort?: number, relayUrl?: string \| null, hostName?: string }` | `MobileGatewayStatus` |
| `mobile_gateway_create_pairing_qr` | `{ ttlSecs?: number, includeRelay?: boolean }` | `MobilePairingQrResult` |
| `mobile_gateway_list_devices` | `{}` | `{ devices: TrustedMobileDevice[] }` |
| `mobile_gateway_revoke_device` | `{ clientId: string }` | `{ ok: boolean, revoked: boolean }` |
| `mobile_gateway_disconnect_all` | `{}` | `{ ok: boolean, disconnected: number }` |

Note:
- `mobile_gateway_create_pairing_qr` automatically ensures the LAN listener is running (if `enabled` was false, it returns an explicit actionable error unless caller enabled it first — UI should enable gateway or call `mobile_gateway_configure({ enabled: true })` before/during QR creation).
- All params may arrive either directly as `{ ... }` or wrapped in `{ request: { ... } }`; Rust handlers should unwrap via `config::unwrap_request`.

---

## 3. Daemon → Desktop UI Event (1)

- Event name: `mobile-gateway://status-changed`
- Payload: `MobileGatewayStatus`
- Emitted whenever:
  - Gateway config changes (start/stop/port/relay change)
  - A new mobile device completes `pair_init` / `pair_ok`
  - A mobile device connects (`auth_ok`) or disconnects
  - A device is revoked
  - Relay tunnel connection status changes
