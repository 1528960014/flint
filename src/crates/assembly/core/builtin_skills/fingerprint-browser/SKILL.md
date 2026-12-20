---
name: fingerprint-browser
description: Operate Flint's built-in isolated fingerprint browser (Camoufox / Wisp BiDi or Chromium CDP) via managed tools and Slipwing without hand-writing BiDi protocols. 使用 Flint 内置指纹浏览器、Camoufox、独立环境登录或批量采集网页时使用。
group: coordination
license: MIT
---

# Built-in Fingerprint Browser Playbook

Never spawn `camoucat.exe` / `chrome.exe` via shell, and never hand-write raw WebDriver BiDi WebSocket clients (`session.new` / `script.evaluate` / `RemoteValue`). Always use Flint's managed tools below.

## 1. Interactive browsing & scraping (default)

1. Launch (or reuse) a profile in automation mode:
   `fingerprint_browser_launch({ profileId: "agent-default", mode: "automation", url: "https://..." })`
   - Omit `engine` unless the user explicitly asks for another engine.
   - Automation mode **automatically connects Slipwing** (`slipwingConnected: true`).
2. Call `workflow_run` directly (no `workflow_connect` needed unless `slipwingConnected` is `false`, and **omit the `browser` parameter** so it uses the connected fingerprint browser):
   `await web.open(url); return await web.read();` (or `web.eval`, `web.click`, `web.fill`, `web.fetchWithCookies`).
3. **Anti-bot / empty-response circuit breaker**: if a target site returns HTTP 200 with `text/plain` 0-byte body (`<pre></pre>`), captcha, or risk-control block twice in a row, **stop retrying `workflow_run` in a loop** — check whether a valid login cookie exists or the exit IP is rate-limited, switch to `headed: true` for manual login / QR scan if reachable, or report the block clearly to the user (e.g., switch IP/proxy or sign in).
4. Call `fingerprint_browser_stop({ profileId })` only when the task is completely finished.

## 2. Sites requiring user login / QR scan

- Prefer launching in `mode: "automation", headed: true` so the user can scan/sign in and automation continues on the same instance without restarting.
- If extracting a login QR code, save it as PNG and display it directly in chat for the user to scan.
- If `mode: "login"` was used, call `fingerprint_browser_launch({ profileId, mode: "automation" })` after login; Flint stops the login window and reopens the profile cleanly.

## 3. Long batch scraping scripts (`job_start`)

- When a script needs hundreds of requests and must run detached via `job_start`:
  1. Launch the profile first with `fingerprint_browser_launch` and read `bidiUrl`, `wispHelperPath`, and `wispHelperUrl` from the response.
  2. Import the bundled helper in Node 22+: in `.cjs` use `const { withPage } = require(wispHelperPath)`; in ESM `.mjs` on Windows use `import { withPage } from "<wispHelperUrl>"` (the `file:///` URL avoids `ERR_UNSUPPORTED_ESM_URL_SCHEME`).
  3. Wrap all browser work in `await withPage(bidiUrl, async page => { ... })` using `page.navigate`, `page.eval`, `page.call`, `page.cookies`, `page.fetchJson` — it unwraps JS objects automatically and always releases Camoufox's single BiDi session slot on exit or error.
  4. **Never reuse legacy hand-written `WebSocket` / `class BiDi` scripts** (refactor them onto `withPage` first), and **never call `workflow_run` concurrently while a detached batch script holds the same profile's BiDi port** (Camoufox allows only one active BiDi session per instance).
