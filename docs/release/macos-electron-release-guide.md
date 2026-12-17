# Flint macOS (Electron + Rust Daemon) 发布指南

本指南说明如何使用 `.github/workflows/electron-macos-release.yml` 与 `src/apps/electron` 打包链路，产出 Apple Silicon (`arm64`) 与 Intel (`x64`) 双架构的 `.dmg` / `.zip` 正式安装包。

## 1. 产物清单与命名规范

每次双架构构建都会在 GitHub Actions Artifact 与可选的 GitHub Release 中输出：

| 文件名 | 适用芯片 | 说明 |
| --- | --- | --- |
| `Flint-<version>-mac-arm64.dmg` | Apple Silicon (M1/M2/M3/M4) | 标准拖拽安装镜像 |
| `Flint-<version>-mac-arm64.zip` | Apple Silicon (M1/M2/M3/M4) | 免镜像解压即用压缩包 / 更新归档 |
| `Flint-<version>-mac-x64.dmg` | Intel Mac (`x86_64`) | 标准拖拽安装镜像 |
| `Flint-<version>-mac-x64.zip` | Intel Mac (`x86_64`) | 免镜像解压即用压缩包 / 更新归档 |
| `Flint-macOS-SHA256SUMS.txt` | 全部 | 上述所有 `.dmg` 与 `.zip` 的 SHA-256 校验清单 |

> **版本号对齐**：工作流会自动解析 `release_tag`（或仓库根目录 `package.json` 的 `version`），并通过 `electron-builder` 的 `-c.extraMetadata.version=<version>` 注入产物文件名与 `Info.plist`，避免与 Electron 壳本地开发版本脱节。

## 2. 触发方式

### 方式 A：GitHub Actions 手动触发（`workflow_dispatch`）

打开仓库 **Actions -> Electron macOS Release -> Run workflow**，按需填写参数：

- `release_tag`：目标 Release 标签（如 `v1.0.12`）。留空则从当前分支 `HEAD` 构建，版本号取自根 `package.json`。若填写的标签在仓库中已存在，流水线会自动检出该标签对应的精确 commit。
- `arch`：构建架构，可选 `both`（默认，同时构建 `arm64` + `x64`）、`arm64` 或 `x64`。
- `upload_to_release`：是否将构建出的 `.dmg`、`.zip` 与 `Flint-macOS-SHA256SUMS.txt` 上传到 `release_tag` 对应的 GitHub Release。
  - 若目标 Release 已存在（例如已包含 Windows / Linux / Android 资产），流水线仅**追加** macOS 资产，绝不删除或覆盖其他平台文件。
  - 若目标 Release 尚不存在，流水线会自动创建一个预发布（prerelease）并上传 macOS 资产。
- `sign_and_notarize`：是否强制要求 Apple Developer ID 签名与公证。
  - `false`（默认）：检测到完整 Apple 签名 Secrets 时自动启用正式签名与公证；未配置 Secrets 时自动降级为无证书 ad-hoc 预览包（设置 `CSC_IDENTITY_AUTO_DISCOVERY=false`），不会因缺少证书而中断构建。
  - `true`：强制要求 Apple 签名 Secrets 全部就绪，任一缺失即失败退出（适合正式版发版门禁）。

### 方式 B：推送专用标签自动发布

推送匹配 `flint-mac-v*` 的 Git 标签（例如 `flint-mac-v1.0.12`）：

```bash
git tag flint-mac-v1.0.12
git push origin flint-mac-v1.0.12
```

推送后流水线会自动构建双架构 `.dmg` / `.zip`、校验 Mach-O 架构与包内资源、生成 `Flint-macOS-SHA256SUMS.txt` 并上传至对应 Release。

### 方式 C：在 macOS 本机打包命令

在已安装 Xcode Command Line Tools、Rust 目标与 pnpm 依赖的 macOS 机器上：

```bash
# 1. 构建前端资源与 dsh-acp profile
OPENBITFUN_WEB_FONT_PROFILE=harmony-bundled pnpm run prebuild:web
OPENBITFUN_WEB_FONT_PROFILE=harmony-bundled pnpm run build:web
pnpm run prepare:dsh-profile
pnpm --dir src/web-ui-next run build

# 2. 按架构打包（无 Apple 证书时附带 CSC_IDENTITY_AUTO_DISCOVERY=false）
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm --dir src/apps/electron run package:mac:arm64
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm --dir src/apps/electron run package:mac:x64

# 或仅生成未压缩的 .app 目录用于本地排查
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm --dir src/apps/electron run package:mac:dir
```

## 3. 无证书预览版：首次打开去隔离说明

在未配置 Apple Developer ID 签名与 Notarization 之前，流水线产出的是 **ad-hoc 签名预览包**。macOS Gatekeeper 对从浏览器下载的未公证应用会写入 `com.apple.quarantine` 扩展属性，双击打开时可能提示：

- 「"Flint" 已损坏，无法打开。你应该将它移到废纸篓。」或
- 「无法验证开发者，无法打开 "Flint"。」

将 `Flint.app` 拖入 `/Applications` 后，在终端执行一次去隔离命令即可正常启动：

```bash
xattr -cr /Applications/Flint.app
```

验证完整性（可选）：

```bash
shasum -a 256 -c Flint-macOS-SHA256SUMS.txt
```

## 4. 接入正式 Apple Developer ID 签名与公证（GitHub Secrets 清单）

当准备好 Apple Developer 账号后，在仓库 **Settings -> Secrets and variables -> Actions** 中配置以下 7 个 Secrets（与仓库现有 `scripts/ci/setup-macos-signing.sh` 复用同一套契约）：

| Secret 名称 | 说明 | 获取方式 |
| --- | --- | --- |
| `APPLE_CERTIFICATE` | Developer ID Application `.p12` 证书的 Base64 编码内容 | 钥匙串导出 `.p12` 后执行 `base64 -i cert.p12 \| tr -d '\n'` |
| `APPLE_CERTIFICATE_PASSWORD` | 导出 `.p12` 文件时设置的密码 | 导出证书时自定义 |
| `APPLE_SIGNING_IDENTITY` | 代码签名身份名称 | 形如 `Developer ID Application: Example Org (TEAMID1234)` |
| `APPLE_API_ISSUER` | App Store Connect API Issuer ID（UUID） | App Store Connect -> Users and Access -> Integrations -> Keys |
| `APPLE_API_KEY` | App Store Connect API Key ID（10 位字符） | 同上 |
| `APPLE_API_PRIVATE_KEY` | App Store Connect API `.p8` 私钥全文（含 PEM 头尾行） | 创建 API Key 时下载的 `AuthKey_<ID>.p8` |
| `KEYCHAIN_PASSWORD` | CI 临时钥匙串随机密码 | 任意强随机字符串 |

配置完成后：
- 流水线会自动导入证书到临时钥匙串并设置 `CSC_NAME`，由 `electron-builder` 启用 Hardened Runtime 签名；
- 签名完成后自动调用 `xcrun notarytool submit --wait` 提交 `.dmg` 与 `.zip` 公证，对 `.dmg` 执行 `xcrun stapler staple` + `stapler validate`；
- 最后通过 `codesign --verify --deep --strict` 与 `spctl --assess` 校验 Gatekeeper 通过状态。

## 5. Entitlements 核验说明

当前 `src/apps/electron/electron-builder.yml` 复用了 `src/apps/desktop/Entitlements.plist`。核验该文件目前仅声明了麦克风权限：

- `com.apple.security.device.audio-input`（`true`）

**正式启用 Hardened Runtime + Apple Developer ID 签名之前，建议核查并补齐 Electron 运行时所需的 entitlements 项**（本次 30A 车道按文件围栏未修改 `src/apps/desktop/Entitlements.plist`）：

- `com.apple.security.cs.allow-jit`（Chromium / V8 JIT）
- `com.apple.security.cs.allow-unsigned-executable-memory`（V8 / WebAssembly 可执行内存页）
- `com.apple.security.cs.disable-library-validation`（加载非 Apple 签名的第三方动态库/插件）
- `com.apple.security.network.client` / `com.apple.security.network.server`（本地 daemon、MCP、开发服务器与出站 API 通信）
- `com.apple.security.files.user-selected.read-write`（用户通过原生对话框选择工作区与文件）

在无证书 ad-hoc 预览阶段不触发 Hardened Runtime 强制拦截，应用可正常打开与使用；切入正式签名公证前需将上述项补充到专用 Electron entitlements 文件中并更新 `electron-builder.yml` 引用。

## 6. 打包验收检查项（流水线自动执行）

每个架构 Job 在上传前都会自动核验：

1. `target/<triple>/flint-release/flint-daemon` 存在、具备可执行权限（`0755`），且 Mach-O 架构与目标架构严格一致（`lipo -verify_arch` + `verify-daemon.mjs --arch-only`）；
2. `.app/Contents/Resources/bin/flint-daemon` 在打包后权限与 Mach-O 架构无误（防止 `arm64` 与 `x86_64` 错装）；
3. `.app/Contents/Resources/web-ui/dist/index.html`、`.app/Contents/Resources/web-ui-next/dist/index.html` 与 `resources/dsh-profile` 均完整落盘；
4. `Flint-<version>-mac-<arch>.dmg` 与 `Flint-<version>-mac-<arch>.zip` 非空且通过 `sha256sum --check Flint-macOS-SHA256SUMS.txt`。
