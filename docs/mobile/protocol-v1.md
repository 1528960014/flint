# Flint Mobile v1 Wire Protocol Specification

Status: **Authoritative Contract (M0/M1/M2)**  
Applies to:
- `src/crates/flint/mobile-protocol` (Rust)
- `src/crates/flint/relay-server` (Rust `flint-relay`)
- `src/crates/flint/daemon-rpc/src/mobile_gateway` (Rust `flint-daemon`)
- `packages/flint-mobile-sdk` (TypeScript / Expo React Native)
- Golden test vectors: `docs/mobile/crypto-v1-vectors.json`

---

## 1. Primitive Encodings

- **Base64url (`b64u`)**: RFC 4648 URL-safe alphabet (`-`, `_`), **NO `=` padding**.
- **Hex (`hex`)**: lowercase ASCII hexadecimal.
- **Byte Lengths**:
  - Ed25519 secret seed: 32 bytes; public key: 32 bytes; signature: 64 bytes.
  - X25519 secret scalar: 32 bytes; public key: 32 bytes; shared secret: 32 bytes.
  - AES-256-GCM key: 32 bytes; nonce: 12 bytes; authentication tag: 16 bytes (appended to ciphertext, i.e., `ciphertext || tag`).
  - Device ID (`hostId` / `clientId`): `b64u(ed25519_public_key_32B)` (43 chars).

---

## 2. Cryptographic Constructions

### 2.1 Session Key Derivation (`derive_session_key`)

Given:
- `shared_secret`: 32 bytes from `X25519(local_priv, remote_pub)`
- `salt`: 32-byte random `session_nonce` (agreed in handshake)
- `info`: UTF-8 bytes of `"flint-mobile-v1/session-key"`

Compute:
```text
aes_key_32B = HKDF-SHA256(ikm = shared_secret, salt = salt, info = "flint-mobile-v1/session-key", length = 32)
```

### 2.2 Authenticated Encryption (`seal` / `open`)

Given `aes_key_32B`, 12-byte random `nonce`, optional AAD `aad` (for wire frames, **empty AAD `b""`**), and UTF-8 `plaintext`:
```text
sealed_bytes = AES-256-GCM-Encrypt(key = aes_key_32B, nonce = nonce_12B, aad = b"", plaintext)
// sealed_bytes = ciphertext || tag_16B
```

Wire encrypted envelope (JSON over WebSocket text frame):
```json
{
  "t": "enc",
  "n": "<b64u(nonce_12B)>",
  "c": "<b64u(ciphertext_plus_tag)>"
}
```

### 2.3 Canonical Signature Payloads (Ed25519)

All signatures sign UTF-8 bytes of deterministic newline-delimited (`\n`) strings (no trailing newline):

1. **Relay tunnel auth (`relay_auth`)**:
   ```text
   flint-relay-v1
   <role>
   <deviceId>
   <challenge_b64u>
   ```
   where `<role>` is `"host"` or `"client"`.

2. **Pairing initiation (`pair_init`, signed by client Ed25519 key)**:
   ```text
   flint-pair-v1
   <hostId>
   <clientId>
   <clientX25519_b64u>
   <pairToken_hex>
   <ts_unix_secs>
   ```

3. **Pairing acceptance (`pair_ok`, signed by host Ed25519 key)**:
   ```text
   flint-pair-ok-v1
   <hostId>
   <clientId>
   <hostX25519_b64u>
   <sessionSalt_b64u>
   <ts_unix_secs>
   ```

4. **Session resume hello (`auth_hello`, signed by client Ed25519 key)**:
   ```text
   flint-auth-hello-v1
   <hostId>
   <clientId>
   <clientEphemeralX25519_b64u>
   <clientNonce_b64u>
   <ts_unix_secs>
   ```

5. **Session resume ack (`auth_ok`, signed by host Ed25519 key)**:
   ```text
   flint-auth-ok-v1
   <hostId>
   <clientId>
   <hostEphemeralX25519_b64u>
   <clientNonce_b64u>
   <sessionSalt_b64u>
   <ts_unix_secs>
   ```
   For resume, `shared_secret = X25519(ephemeral_priv, peer_ephemeral_pub)` and `salt = sessionSalt_32B` (32 bytes chosen by host).
   For initial pair, `shared_secret = X25519(static_x25519_priv, peer_static_x25519_pub)` and `salt = sessionSalt_32B` (32 bytes chosen by host).

Timestamp replay window: `|now_unix_secs - ts| <= 300` (5 minutes).

---

## 3. QR Code Pairing URI Format

```text
flint://pair/v1?d=<b64u(utf8(JSON))>
```

Payload JSON:
```json
{
  "v": 1,
  "hostId": "<b64u_32B_ed25519_pub>",
  "hostName": "Flint-Host-Example",
  "hostX25519": "<b64u_32B_x25519_pub>",
  "pairToken": "<64_hex_chars>",
  "exp": 1797254000,
  "endpoints": {
    "lan": ["ws://192.0.2.10:18790/mobile/v1"],
    "relay": "wss://relay.example.com/v1/tunnel"
  }
}
```
`endpoints.relay` is optional (`null`/omitted in LAN-only mode). `endpoints.lan` may be empty if only relay is configured.

---

## 4. Transport Layer: LAN Direct & `flint-relay` Tunnel

### 4.1 LAN Direct WebSocket (`flint-daemon`)
- Endpoint: `ws://<lan-ip>:<port>/mobile/v1` (default port `18790`, configurable, supports `:0` ephemeral in tests).
- No relay wrapper needed; once WS connects, client immediately sends `pair_init` or `auth_hello`.

### 4.2 `flint-relay` WebSocket Tunnel
- Endpoint:
  - Host connects: `ws(s)://<relay>/v1/tunnel?role=host&id=<hostId>`
  - Client connects: `ws(s)://<relay>/v1/tunnel?role=client&id=<clientId>&target=<hostId>`
- Health check: `GET /healthz` → `200 OK` `{"ok":true,"version":"1","hostsOnline":<n>,"clientsOnline":<n>}`
- Relay handshake before forwarding begins:
  1. Relay sends: `{"t":"relay_challenge","challenge":"<b64u_32B>"}`
  2. Peer responds: `{"t":"relay_auth","sig":"<b64u_64B_ed25519_sig>"}`
  3. Relay verifies signature using `id` (which IS `b64u(ed25519_pub)`):
     - On success: Relay sends `{"t":"relay_ready","peerOnline":true|false}`
     - On failure: Relay sends `{"t":"relay_error","code":"auth_failed","message":"..."}` and closes.
- Peer presence notifications from Relay:
  - `{"t":"relay_peer_status","peerId":"<id>","online":true|false}`
- Frame routing after `relay_ready`:
  - **Client → Relay**: client sends raw JSON text frames (`pair_init`, `auth_hello`, `enc`, `ping`). Relay wraps into `{"t":"relay_fwd","from":"<clientId>","frame":<original_json_value>}` and sends to the connected host `<hostId>`. If host is offline, Relay replies `{"t":"relay_error","code":"host_offline","message":"Target host is offline"}`.
  - **Host → Relay**: host sends `{"t":"relay_fwd","to":"<clientId>","frame":<inner_json_value>}`. Relay extracts `frame` and delivers the raw `frame` JSON text directly to client `<clientId>`.
  - This asymmetry keeps the client transport **identical** between LAN Direct and Relay after `relay_ready`! (Client only parses `relay_*` control frames when connected via Relay; all protocol frames `pair_ok`, `auth_ok`, `auth_error`, `enc` have the exact same shape on LAN and Relay.)
- Safety limits on Relay:
  - Max WS message size: `2 * 1024 * 1024` bytes (2 MiB).
  - Ping/pong keepalive every 25s; idle timeout 90s.
  - Same `hostId` reconnecting replaces the previous host socket cleanly.

---

## 5. Inner Handshake Frames (Pre-Encryption)

1. Client → Host (`pair_init`):
   ```json
   {
     "t": "pair_init",
     "hostId": "<hostId>",
     "clientId": "<clientId>",
     "clientName": "Pixel 9 Pro",
     "clientX25519": "<b64u_32B>",
     "pairToken": "<hex>",
     "ts": 1797253800,
     "sig": "<b64u_64B>"
   }
   ```
2. Host → Client (`pair_ok`):
   ```json
   {
     "t": "pair_ok",
     "hostId": "<hostId>",
     "hostName": "Flint-Host-Example",
     "hostX25519": "<b64u_32B>",
     "sessionSalt": "<b64u_32B>",
     "ts": 1797253801,
     "sig": "<b64u_64B>"
   }
   ```
3. Client → Host (`auth_hello`):
   ```json
   {
     "t": "auth_hello",
     "hostId": "<hostId>",
     "clientId": "<clientId>",
     "clientEphemeralX25519": "<b64u_32B>",
     "clientNonce": "<b64u_32B>",
     "ts": 1797253800,
     "sig": "<b64u_64B>"
   }
   ```
4. Host → Client (`auth_ok`):
   ```json
   {
     "t": "auth_ok",
     "hostId": "<hostId>",
     "hostName": "Flint-Host-Example",
     "hostEphemeralX25519": "<b64u_32B>",
     "clientNonce": "<b64u_32B>",
     "sessionSalt": "<b64u_32B>",
     "ts": 1797253801,
     "sig": "<b64u_64B>"
   }
   ```
5. Host → Client (`auth_error`):
   ```json
   {
     "t": "auth_error",
     "code": "invalid_token" | "expired_token" | "untrusted_device" | "invalid_signature" | "clock_skew",
     "message": "..."
   }
   ```

---

## 6. Encrypted JSON-RPC 2.0 Application Protocol (`mobile/v1`)

Once paired or resumed, all messages are encrypted inside `{"t":"enc","n":"...","c":"..."}`.

### Wire Shapes
- Request: `{"jsonrpc":"2.0","id":"req_1","method":"mobile.host.status","params":{}}`
- Response: `{"jsonrpc":"2.0","id":"req_1","result":{...}}` or `{"jsonrpc":"2.0","id":"req_1","error":{"code":-32000,"message":"..."}}`
- Server Event Notification:
  ```json
  {
    "jsonrpc": "2.0",
    "method": "mobile.event",
    "params": {
      "seq": 42,
      "epoch": 1797253000,
      "event": "mobile.approval.changed",
      "payload": {}
    }
  }
  ```

### MVP Methods (14)
1. `mobile.host.status` → `{ hostId, hostName, daemonVersion, activeAssistants, pendingApprovals, runningJobs, epoch, latestSeq }`
2. `mobile.events.sync` (`{ afterSeq, epoch, limit? }`) → `{ epoch, latestSeq, truncated, events: MobileEventEnvelope[] }`
3. `mobile.assistants.list` → `{ assistants: MobileAssistantSummary[] }`
4. `mobile.sessions.list` (`{ assistantId, limit? }`) → `{ sessions: MobileSessionSummary[] }`
5. `mobile.session.history` (`{ assistantId, sessionId, beforeTurnId?, limit? }`) → `{ sessionId, turns: MobileChatTurn[], hasMore }`
6. `mobile.chat.send` (`{ assistantId, sessionId?, content, mode? }`) → `{ sessionId, turnId, queued }`
7. `mobile.chat.abort` (`{ assistantId, sessionId }`) → `{ aborted: boolean }`
8. `mobile.session.subscribe` (`{ assistantId, sessionId | null }`) → `{ subscribed: boolean, latestSeq, epoch }`
9. `mobile.approvals.list` (`{ includeResolved? }`) → `{ pending: MobileApprovalItem[], recentResolved?: MobileApprovalItem[] }`
10. `mobile.approvals.resolve` (`{ approvalId, decision: "allow_once"|"allow_session"|"deny", note? }`) → `{ ok: boolean, approvalId }`
11. `mobile.cockpit.overview` → `{ missions, assistants, bgJobs, workers, alerts, updatedAt }`
12. `mobile.job.detail` (`{ kind: "bg_job"|"worker", id, tailLines? }`) → `{ id, kind, title, status, exitCode?, logTail: string[], updatedAt }`
13. `mobile.job.action` (`{ kind: "bg_job"|"worker", id, action: "cancel"|"stop"|"dismiss"|"send", message? }`) → `{ ok: boolean }`
14. `mobile.alert.dismiss` (`{ alertId?, dismissAll?, runPatrol? }`) → `{ ok: boolean }`

### MVP Events (5)
- `mobile.chat.delta`
- `mobile.chat.turn_state`
- `mobile.approval.changed`
- `mobile.cockpit.updated`
- `mobile.host.heartbeat`
