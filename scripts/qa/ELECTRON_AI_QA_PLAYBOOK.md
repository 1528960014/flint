# Flint Electron 沙盒自动验收与 AI 修复闭环手册

本手册面向自主执行 QA 验收与修复的 AI 助理，提供**零风险隔离沙盒**下的端到端自动化验收、视觉巡检、定位修复与回归复验流程。

## 1. 安全红线
- **永远不要直接操作用户的真实数据目录**（`%APPDATA%\flint` / `~/.flint`）。
- 本套件默认创建临时隔离目录，显式注入 `FLINT_DATA_DIR`、`FLINT_CONFIG_PATH`、`FLINT_HOME_DIR` 和 Electron `--user-data-dir`，并在退出时强清理 Electron + `flint-daemon` 进程树。
- Rust 编译验证（`cargo test` / `cargo xwin check`）可在远端构建机或本地执行；仅在需要跑真机 `flint-daemon.exe` 时更新二进制。

## 2. 一键运行命令

在仓库根目录执行：

```powershell
# 全量跑（Layer 1 真实 flint-daemon 协议回归 + Layer 2 真实 Electron CDP 窗口 + 截图）
node scripts/qa/electron-sandbox-verify.mjs --suite all --out-dir .tmp/qa-electron-latest

# 仅跑 daemon 协议层（毫秒级，适合每次改完 Rust 后快速验）
node scripts/qa/electron-sandbox-verify.mjs --suite daemon --out-dir .tmp/qa-electron-latest

# 后台无打扰窗口模式（窗口偏移屏幕外，不抢焦点）
node scripts/qa/electron-sandbox-verify.mjs --suite all --headless --out-dir .tmp/qa-electron-latest
```

也可以在 `src/apps/electron` 下执行：`npm run qa:sandbox`

本地渲染层使用 `pnpm --dir src/web-ui run build:desktop`，产物入口是仓库根目录的 `dist/index.html`。

### 指定最新 `flint-daemon.exe`
脚本按以下优先级自动寻找二进制，也支持 `--daemon-bin <path>` 或 `FLINT_DAEMON_BIN`：
1. `--daemon-bin` / `FLINT_DAEMON_BIN`
2. `src/apps/electron/dist/bin/flint-daemon.exe`
3. `%CARGO_TARGET_DIR%\{release,debug}\flint-daemon.exe`
4. `E:\DevCache\cargo-target\{release,debug}\flint-daemon.exe`
5. `<repo>\target\{release,debug}\flint-daemon.exe`

> 注意：如果修改了 `src/crates/flint/daemon-rpc/` 下的 Rust 代码，必须先重编 `flint-daemon.exe` 再跑沙盒验收，否则跑到的仍是旧二进制。

## 3. AI 自动验收 → 定位 → 修复 → 复验闭环 SOP

1. **跑沙盒验收**：执行 `--suite all --headless --out-dir .tmp/qa-electron-latest`。
2. **读结构化报告**：读取 `.tmp/qa-electron-latest/REPORT.md` 和 `report.json`。
3. **视觉巡检**：用视觉能力直接查看 `.tmp/qa-electron-latest/screenshots/*.png`，重点检查：
   - 页面是否白屏 / 错位 / 裁切 / 残留错误横幅；
   - 侧边栏历史对话是否按最近时间正确显示；
   - 点开历史对话后最后一轮回复是否完整可见。
4. **定位与修复**：
   - 若某条 Check 失败，优先按 `suggestedFiles` 和 `daemonStderrTail` / `rendererConsoleErrors` 定位根因并修复；
   - 对每类新发现的真 Bug，先在 `scripts/qa/electron-sandbox-verify.mjs` 或对应单测中补一条回归用例，防止回退。
5. **双端回归门禁**：
   - Rust 侧：跑通 `cargo test -p flint-daemon-rpc` + `cargo xwin check -p flint-daemon-rpc --tests`（零警告全绿）；
   - Electron 侧：`src/apps/electron` 下 `npm test` + `npm run typecheck` 全绿；
   - 前端适配层：`src/web-ui` 下 `npx vitest run src/infrastructure/api/adapters/electron-adapter.test.ts` 全绿；
   - 重跑 `node scripts/qa/electron-sandbox-verify.mjs --suite all --headless --out-dir .tmp/qa-electron-latest` 拿到 `exit code 0`（`ALL GREEN`）。
6. **输出交接单**：整理修改文件列表、新增回归用例、前后截图与测试结果，交给主审助理做最终 Code Review 收工。

## 4. 派单提示词模板

```markdown
请在当前仓库根目录按 `scripts/qa/ELECTRON_AI_QA_PLAYBOOK.md` 执行 Electron 新版全自动沙盒验收与修复闭环：
1. 先确认当前工作区对应的最新 `flint-daemon.exe`（若源码比现有二进制新，先增量编译最新 `flint-daemon.exe`）与 Electron `dist`、`web-ui/dist` 就绪。
2. 运行 `node scripts/qa/electron-sandbox-verify.mjs --suite all --headless --out-dir .tmp/qa-electron-latest`。
3. 读取 `.tmp/qa-electron-latest/REPORT.md`、`report.json` 并视觉检查 `screenshots/*.png`。
4. 如有任何失败项、Console 报错、视觉异常或你可以继续扩展的高价值验收路径（例如新建内置会话发消息、忙时追问、切设置/技能/终端页无报错等），直接在当前工作区修复并把新用例补进 `electron-sandbox-verify.mjs` 或对应单测。
5. 修完后跑通 `npm test` (electron)、`electron-adapter.test.ts`、沙盒脚本全绿（0 失败）以及 Rust 校验全绿（0 警告），最后输出改动清单和最终 `REPORT.md` 摘要交回做终审收工。
```
