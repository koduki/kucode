# ADR-0014: 観測性基盤の Flight Recorder 一本化、ゲスト CLI (`kucode doctor` / `kucode logs`) 統合、および検証・トリアージハーネスの集約

- **ステータス:** Accepted
- **日付:** 2026-12-07
- **関連:** [ADR-0007](0007-on-device-diagnostics-and-non-pty-fallback.md), [ADR-0010](0010-multi-window-browser-bridge-and-session-flight-recorder.md), [ADR-0012](0012-aura-self-host-standard-linux.md), [ADR-0013](0013-otel-flight-recorder-and-opt-in-otlp-export.md)

## 背景（Context）

`v0.9.x`〜`v0.11.0` にかけて、[ADR-0010](0010-multi-window-browser-bridge-and-session-flight-recorder.md) の Flight Recorder（`SessionLogStore` / `SessionTelemetryManager`）および [ADR-0013](0013-otel-flight-recorder-and-opt-in-otlp-export.md) の OpenTelemetry（OTLP/HTTP JSON + W3C `traceparent`）基盤が整備された結果、初期プロトタイプ由来の診断・ログ機構やスクリプト群との重複が生じていた。

1. **アプリ内観測性の二重管理**: `SessionLogStore` / `SessionTelemetryManager` とは別に、[ADR-0007](0007-on-device-diagnostics-and-non-pty-fallback.md) 由来の `DiagnosticsRunner.kt`（`GET /diagnostics`, `BootHostBridge.startDiagnostics`）や `RuntimeStatusStore` のメモリ内ログリングバッファ（`ArrayDeque<String>`, `GET /logs`, `BootHostBridge.getLogs`/`clearLogs`）、`boot.html` の旧診断・リアルタイムログカードが残存していた。
2. **ゲスト CLI とプローブ資産の分散**: `/usr/local/bin/kucode`（`kucode-cli.cjs`）、`runtime-probes.cjs`、`PosixRuntimeConfig.kt` インライン文字列として生成されていた `/usr/local/bin/kucode-logs` が分かれており、保守・テスト・トレース伝播の境界が分散していた。
3. **実機検証スクリプトとトリアージ CLI の分散**: 実機検証スクリプトが `aura-real-device-verify.sh`・`aura-self-host-e2e.sh`・`aura-language-smoke.sh`・`probe-android-arm64.sh` の 4 本に分かれ、また Flight Recorder / OTLP 解析スクリプトが Karakuri Core 配下の `.agents/skills/ship/scripts/analyze-flight-recorder.mjs` と `scripts/otlp-triage.mjs` に跨っていた。

## 決定事項（Decision）

**アプリ内の観測性エンジンを Flight Recorder + OpenTelemetry に 100% 一本化し、ゲスト診断・ログ CLI を `kucode`（`kucode doctor` / `kucode logs`）へ、実機検証ハーネスを `scripts/aura-real-device-verify.sh` へ、AI トリアージ CLI を `scripts/otlp-triage.mjs` へそれぞれ集約する。**

1. **旧 `DiagnosticsRunner` およびメモリ内ログバッファの廃止（Flight Recorder 一本化）**
   - `DiagnosticsRunner.kt`、`RuntimeStatusStore` のメモリ内ログ `ArrayDeque`（`appendLog` / `getLogsText` / `clearLogs`）、`LocalDiagnosticsServer` の `GET /diagnostics`・`GET /logs`（認証済みリクエストに対し HTTP `404` を返す）、`BootHostBridge` の `getLogs` / `clearLogs` / `startDiagnostics`、および `boot.html` の旧「実機診断チェック」「リアルタイム出力ログ」カードを廃止する。
   - `SessionLogStore` に不変キャッシュスナップショット（`AtomicReference<String>` による `listSessionsSnapshotJson()`）を保持し、`BootHostBridge.listSessions()`（`@JavascriptInterface` 同期呼び出し）がディスク走査や I/O ロック待ちでブロックしない非同期ロック分離を保証する。
2. **統合ゲスト CLI（`kucode doctor` / `kucode logs`）**
   - `runtime-probes.cjs`（`checkPty` / `checkWatcher`）を `kucode-cli.cjs` に統合して単体ファイルを廃止する。後方互換の `kucode sdk doctor` を維持しつつ、SDK ABI・ランタイムバイナリ・PTY・ファイル監視・マウント・システム CA・Host Bridge・任意の `--network` TLS CA 検証を非破壊で一括実行する **`kucode doctor`**（`--json` / `--markdown` / `--sdk-only` / `--runtime-only` / `--network`）を提供し、Host Bridge 稼働時は `kucode.doctor` Span & Event を Flight Recorder へ記録する。
   - インライン生成していた `/usr/local/bin/kucode-logs` を廃止して `kucode-cli.cjs` の **`kucode logs <list|show|export|otlp-flush>`** に統合し、ランタイム準備時に旧 `rootfs/usr/local/bin/kucode-logs` をシンボリックリンク非追従（`NOFOLLOW_LINKS`）で安全に掃除する。
3. **内蔵 VS Code 拡張のコマンド整理とモジュール境界維持**
   - `kucode-tools` から `kucode.runDiagnostics` / `kucode.openLogs` を削除し、`/usr/local/bin/kucode doctor --markdown` を実行する `kucode.runDoctor` と `kucode.openSessionLogs` に整理する。
   - `kucode-android`（`kucodeAndroid.diagnostics`）は `/usr/local/bin/kucode logs list` を呼び出すよう更新し、両拡張間の直接 import 禁止・Workspace Trust・`kucode.acp.*` の `application` スコープ制限を維持する。
4. **実機検証ハーネス（`scripts/aura-real-device-verify.sh`）の単一化**
   - 多言語スモーク（`--phase languages`、`python3-venv` / `ensurepip` 未導入時の `NOT RUN` 判定を含む）と最小 ARM64 SDK ビルド検証（オプトイン専用の `--phase arm64-probe`、既定の `--phase all` からは除外）を `scripts/aura-real-device-verify.sh` に直接統合し、`--phase observability` を `kucode logs` + `kucode doctor --json` ベースへ更新したうえで、`aura-self-host-e2e.sh`・`aura-language-smoke.sh`・`probe-android-arm64.sh` を削除する。
5. **トリアージ CLI（`scripts/otlp-triage.mjs`）の自己完結化と Core/Overlay 分離**
   - `.agents/skills/ship/scripts/analyze-flight-recorder.mjs` の全実装（`SessionLogStore` セッションディレクトリ・Section 6 スパン要約を含む AI Markdown バンドル・OTLP JSON ファイル / `--url` 取得解析）をゼロ依存 ESM の `scripts/otlp-triage.mjs` へ移設し、`.agents/skills/ship/scripts/analyze-flight-recorder.mjs` を削除することで Karakuri Core 領域と KuCode 固有スクリプトを明確に分離する。

## 影響とトレードオフ（Consequences）

- **メリット**:
  - 観測データの記録・リダクション・W3C Trace Context 相関・エクスポートがすべて Flight Recorder + OTel パイプラインを通り、メモリ重複や UI スレッド I/O ブロッキングのリスクが解消される。
  - 人間・VS Code 拡張・実機検証スクリプト・AI エージェントのすべてが単一の `/usr/local/bin/kucode`（`doctor` / `logs` / `android` / `sdk` / `build`）と `scripts/otlp-triage.mjs` / `scripts/aura-real-device-verify.sh` を共用でき、保守対象ファイルとテストの重複が大幅に削減される。
- **トレードオフ**:
  - 旧 `/usr/local/bin/kucode-logs` や `GET /diagnostics`・`GET /logs` を直接叩く外部スクリプトは `kucode logs` / `kucode doctor` への移行が必要になる（内蔵拡張・検証ハーネス・ドキュメントは `v0.12.0` で一括移行済み）。
