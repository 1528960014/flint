[English](README.md) · [中文](README.zh-CN.md) · **日本語**

# 燧石 · Flint

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue?style=flat-square)](https://github.com/YunMengXue42/flint)

**燧石 · Flint** は、Rust と React/Tauri で作られた、ローカルファーストのデュアルエンジン AI エージェントワークスペースです。永続的なネイティブ Rust Agent Runtime と、外部の Agent Client Protocol (ACP) エンジンを組み合わせ、クラウドサインイン不要・テレメトリーなし・`.flint` のローカルデータ保存で、オフラインのままですぐに使い始められます。

## 設計原則

- **100% ローカルファースト & オフライン対応**: デスクトップ（`flint-desktop`）と CLI（`flint`）は、クラウドアカウントやホステッド認証・マーケットプレイスサーバーへのバックグラウンド呼び出しを行わず、即座にマシン上で起動します。
- **デュアルエンジン実行**: 組み込みの Rust Agent Runtime（永続コンテキスト、セッション復元、MCP、Skills、Hooks）でネイティブにセッションを実行するか、外部 ACP エージェント（`agy acp`、Claude Code、Codex、OpenCode）へシームレスに委譲できます。
- **集中したコアワークベンチ**: ワークスペースセッション、タスクボード、Git、ターミナル、Skills & Agents、ローカル MiniApp/Canvas ランタイム、設定といった本質的なエンジニアリングサーフェスに絞り込みました。
- **カスタマイズ可能なアイデンティティと外観**: 決定論的なプロダクトアセンブリ（`products/flint/`）の上に構築され、軽量な Tailwind v4 + 約20ロールの JSON スキンアーキテクチャへ進化中です。

## アーキテクチャロードマップ

4 段階のエンジニアリングロードマップは [`docs/flint-architecture-blueprint.md`](./docs/flint-architecture-blueprint.md) を参照してください:

1. **ステージ 1 — 基盤とダイエット (M1)**: `flint` プロダクトアイデンティティ、クラウド認証の分離、レガシーマイグレーションとオンラインマーケットプレイスの削除、シーンと依存関係の整理。
2. **ステージ 2 — Tailwind v4 & 約20ロール JSON スキンシステム (M2)**: レガシーな SCSS/トークンの分散を、コンパクトなセマンティックテーマスキーマへ統合。
3. **ステージ 3 — ファーストクラスの Antigravity（`agy acp`）デュアルエンジン統合 (M3)**: ネイティブ Rust と ACP エンジンを横断する統合セッションルーティング、ツール/権限ブリッジ、ケイパビリティネゴシエーション。
4. **ステージ 4 — 非同期イベント駆動サブエージェント (M4)**: 永続メールボックスとリアクティブな起床を持つ、ノンブロッキングなマルチエージェントオーケストレーション。

## ソースから始める

### 必要要件

- [Node.js](https://nodejs.org/) 22.12+
- [pnpm](https://pnpm.io/) 10.15+（Corepack 経由）
- [Rust ツールチェーン](https://rustup.rs/)（stable）
- OS に応じた [Tauri v2 の前提条件](https://v2.tauri.app/start/prerequisites/)

### 開発コマンド

```bash
pnpm install
pnpm run product:check        # products/flint/product.jsonc と多言語契約を検証
pnpm run desktop:dev          # Flint デスクトップを Vite HMR + Rust 自動再ビルドで起動
pnpm run cli:dev              # Flint CLI を開発モードで実行
```

アーキテクチャの境界と焦点を絞った検証コマンドは、[`CONTRIBUTING.md`](./CONTRIBUTING.md) と [`AGENTS.md`](./AGENTS.md) を参照してください。

## 謝辞とライセンス

燧石 · Flint は、MIT ライセンスのオープンソースプロジェクト [OpenBitFun](https://github.com/openBitFun/OpenBitFun)（`Copyright (c) 2026 CWing`）を元に進化したものであり、コアコードは引き続き [MIT License](./LICENSE) に従います。サードパーティの依存関係と同梱アセットのライセンスは [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) を参照してください。
