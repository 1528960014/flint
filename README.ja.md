[English](README.md) · [中文](README.zh-CN.md) · **日本語**

# 燧石 · Flint

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue?style=flat-square)](https://github.com/YunMengXue42/flint)

**Flint は、AI エージェントと一緒にコードを書くための、ローカルファーストのデスクトップ開発環境です。** プロジェクトを開き、後から再開できるセッションでコードを修正し、Git の差分を確認して、内蔵ターミナルでテストを実行できます。ワークベンチを開くのにクラウドアカウントは必要ありません。

- **セッションごとにエンジンを選択。** [ネイティブの Rust エンジン](src/crates/flint/kernel/)では、Flint のツールと権限確認を使います。[Agent Client Protocol（ACP）ブリッジ](src/crates/flint/daemon-rpc/src/acp_bridge.rs)を介して、インストール済みの Antigravity（`agy acp`）、Claude Code、Codex、OpenCode などを使うこともできます。
- **セッションをまたいで作業を継続。** Memory 2.0 にプロジェクトのメモを残し、Items の台帳でタスクを追跡できます。Super-Agent ではアシスタントに作業を割り当て、ワーカーの変更をレビューできます。Skills、MCP ツール、ローカルの Spark ミニアプリで機能を追加できます。

## デスクトップの起動の流れ

```mermaid
flowchart LR
    ui["web-ui · 既定"] --> host["Electron<br/>preload / main"]
    next["web-ui-next · --ui-next"] --> host
    host <-->|"stdio · JSON-RPC 2.0"| daemon["flint-daemon"]
    daemon --> native["Kernel + Harness"]
    daemon --> acp["ACP · 外部エージェント"]
    daemon --> services["Super-Agent · Memory 2.0 · Spark"]
```

1. [Electron のメインプロセス](src/apps/electron/src/main.ts)が[レンダラーを選択](src/apps/electron/src/windows.ts)します。既定は `src/web-ui` です。`--ui-next` を指定すると、React と Tailwind v4 を使った独立の UI（`src/web-ui-next`）になります。起動引数、環境変数 `FLINT_UI_NEXT`、保存済みの `config/ui-track.json` の順に優先されます。レンダラーを変えてもエージェントのエンジンは変わりません。
2. Electron の準備が整うと、メインプロセスは IPC ハンドラーを登録し、Rust の子プロセス `flint-daemon --stdio` を[起動](src/apps/electron/src/daemonClient.ts)して、サンドボックス化したウィンドウを開きます。[プリロードスクリプト](src/apps/electron/src/preload.ts)がワークベンチに `window.__FLINT_DESKTOP_HOST__` を公開します。ランタイムへの要求とイベントは、メインプロセスと[デーモン](src/crates/flint/daemon-rpc/src/bin/flint-daemon.rs)の間で標準入出力を通じてやり取りします。形式は改行区切りの JSON-RPC 2.0 です。
3. [新レンダラー](src/web-ui-next/src/app/bootstrap.ts)はイベントを購読し、デーモンの応答を確認してから、設定、ワークスペース、セッション一覧を読み込みます。Electron がデーモンの実行ファイルを見つけられない場合、ウィンドウは UI のプレビューのみで、エージェントは動作しません。

[Tauri ホスト](src/apps/desktop/)では `src/web-ui` と専用の Rust コマンドハンドラーを使います。`--ui-next` は Electron のオプションです。詳細は[デスクトップランタイム](docs/architecture/desktop-runtime.md)、[ドキュメント一覧](docs/README.md)、[旧ロードマップ](docs/flint-architecture-blueprint.md)を参照してください。

## ソースから開発する

[Node.js](https://nodejs.org/) 24（ワークスペースの最低要件は 22.12）、Corepack 経由の pnpm 10.15.0、[安定版 Rust](https://rustup.rs/)を使います。リポジトリのルートでワークスペースと Electron シェルの依存関係をそれぞれインストールし、デーモンをビルドします。

```sh
pnpm install --frozen-lockfile
npm --prefix src/apps/electron install --no-package-lock
cargo build --locked -p flint-daemon-rpc --bin flint-daemon
```

UI の変更をすぐに反映するには、下の表から 1 行を選びます。端末 1 で Vite を起動したまま、端末 2 では指定の環境変数に Vite が表示したローカル URL を設定して Electron を起動します。

| レンダラー | Vite（端末 1） | URL の環境変数 | Electron（端末 2） |
| --- | --- | --- | --- |
| 既定 | `pnpm run dev:web` | `FLINT_RENDERER_URL` | `pnpm --dir src/apps/electron run dev --ui-legacy` |
| 新版 | `pnpm run dev:web-next` | `FLINT_UI_NEXT_URL` | `pnpm --dir src/apps/electron run dev --ui-next` |

新版を既定のポートで使う場合、端末 2 で `pnpm run electron:dev:next` を実行すれば、URL 設定とレンダラー選択を省略できます。デーモンが標準のビルド先にない場合は、`FLINT_DAEMON_BIN` で実行ファイルを指定してください。Tauri シェルを開発する場合は、[Tauri v2 の前提条件](https://v2.tauri.app/start/prerequisites/)を満たしたうえで `pnpm run desktop:dev` を実行します。単体で使える Freehand CLI の使い方は `cargo run -p flint-freehand -- --help` で確認できます。

**対象を絞ったチェック**（変更内容に合うものを選択）：

```sh
pnpm run product:check
npm --prefix src/apps/electron test
pnpm --dir src/web-ui run test:run src/infrastructure/desktop-host/desktopHost.test.ts
pnpm --dir src/web-ui-next run test src/daemon-sdk/daemonSdk.test.ts
cargo test --locked -p flint-kernel --lib queue::tests
```

## プライバシーと開発への参加

[製品定義](products/flint/product.jsonc)にデスクトップ（`flint-desktop`）と CLI（`flint`）の名前が定められています。設定とセッションには、製品ホームの `.flint` を含む Flint 専用の[ローカル保存先](src/crates/flint/daemon-rpc/src/config.rs)を使います。ローカル保存でも、毎回の対話がオフラインとは限りません。ホスティングされたモデル、外部エージェント、MCP サーバーにプロンプトやコード、ツールの引数が渡る場合があります。機密性の高いプロジェクトを開く前に、プロバイダーとツールの設定を確認してください。

[外部接続先の静的チェック](scripts/qa/outbound-allowlist-check.mjs)は、ソース内に残った旧サービスの接続先を検出するもので、ネットワーク通信を遮断するものではありません。公開の不具合報告には認証情報、個人のパス、セッション内容を含めないでください。脆弱性は[非公開で報告](SECURITY.md)してください。開発に参加する際は[貢献ガイド](CONTRIBUTING.md)と[リポジトリガイド](AGENTS.md)を参照してください。

## 謝辞とライセンス

Flint は [OpenBitFun](https://github.com/openBitFun/OpenBitFun) を基にしており、[MIT ライセンス](LICENSE)の下で配布されています。CWing および Flint の貢献者の著作権表示を引き継いでいます。サードパーティの依存関係と同梱アセットには[それぞれのライセンス](THIRD_PARTY_NOTICES.md)が適用されます。
