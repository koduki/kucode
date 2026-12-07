# Spec: Unified Observability, CLI (`kucode doctor` / `kucode logs`) & Real-Device Verification Harness (`v0.12.0`)

- **Slug**: `unified-observability`
- **Branch**: `feat/unified-observability`
- **Delivery Target**: `release-tag` (`v0.12.0`, `versionCode = 20`, `RUNTIME_VERSION = "0.12.0-debian12-openvscode-1.109.5"`)
  - *Note*: `v0.11.0` (`versionCode = 19`) is already published on `main` (PR `#56`), so this consolidation ships as **`v0.12.0` (`versionCode = 20`)**.
- **Explicit Protected & Contract Unlocks Requested in S2 (`--allow-protected`)**:
  - `spec.md`
  - `docs/adr/README.md`
  - `docs/adr/0014-unified-observability-cli-and-verify-harness.md`
  - `.github/workflows/ci.yml`
  - `.agents/ship.config.json`
  - `.agents/skills/ship/scripts/analyze-flight-recorder.mjs` (deleted after migrating implementation to `scripts/otlp-triage.mjs`)
  - `.agents/agent-overlays/ship-recon.md`
  - `.agents/agents/ship-recon.md`
  - `.agents/karakuri.lock.json`
- **Explicit S3a Superseded Oracle Test Updates (authored by `oracle-test-author` during `S3a_ORACLE_TEST_GEN` and committed before `state.mjs lock-oracle`)**:
  - `android/app/src/test/java/dev/koduki/kucode/oracle/XrDiagnosticsImprovementsOracleTest.kt` (remove `onRunDiagnostics`/`onGetLogs` from `LocalDiagnosticsServer` constructor calls; retire `ac5_diagnosticsRunnerBatchedProbesAndPreservedHelpers` superseded by `AC-1`/`AC-2` `kucode doctor` probes)
  - `android/app/src/test/java/dev/koduki/kucode/oracle/DiagnosticsTriageOracleTest.kt` (remove `onRunDiagnostics`/`onGetLogs` from `LocalDiagnosticsServer` constructor call)
  - `android/app/src/test/java/dev/koduki/kucode/oracle/OtelFlightRecorderMediumOracleTest.kt` (remove `onRunDiagnostics`/`onGetLogs` from `LocalDiagnosticsServer` constructor calls; migrate `ac8` from inline `PosixRuntimeConfig` `kucode-logs` to `android/app/src/main/assets/kucode-cli.cjs` `logs` subcommand while keeping all 5 OTLP show/export/flush E2E assertions)
  - `tests/oracle/aura-selfhost-diagnostics-20261206.oracle.test.cjs` (migrate `AC-5`/`AC-6` checks from removed `scripts/aura-self-host-e2e.sh` and `scripts/aura-language-smoke.sh` to unified `scripts/aura-real-device-verify.sh` `--phase languages`)
  - `tests/oracle/otel-flight-recorder.oracle.test.cjs` (point `AC-13` analyzer import and CLI execution strictly to `scripts/otlp-triage.mjs`)
  - `tests/oracle/xr-diagnostics-improvements.oracle.test.cjs` (point `AC-10` analyzer import to `scripts/otlp-triage.mjs`)

---

## 1. Goals & Non-Goals

### Goals
1. **Single App Observability Engine**: Retire standalone `DiagnosticsRunner.kt` (`GET /diagnostics`, `BootHostBridge.startDiagnostics`, `boot.html` "実機診断チェック" card) and the duplicate in-memory startup log ring buffer (`RuntimeStatusStore` log `ArrayDeque`, `GET /logs`, `BootHostBridge.getLogs`/`clearLogs`, `boot.html` "リアルタイム出力ログ" card), standardizing 100% of app observability on **Flight Recorder + OpenTelemetry (`SessionTelemetryManager`, `SessionLogStore`, `OtlpJsonSerializer`, `OtlpOutboxExporter`)**.
2. **Unified Guest CLI (`kucode-cli.cjs` -> `/usr/local/bin/kucode`)**:
   - Fold `runtime-probes.cjs` (`checkPty`, `checkWatcher`) into `kucode-cli.cjs` and expose **`kucode doctor`** for non-destructive runtime (`runtime-binaries`, `pty`, `watcher`, `bind-mounts`, `system-ca`, `host-bridge`, optional `--network`) + SDK ELF ABI checks, emitting a `kucode.doctor` Span & Event to Flight Recorder when the host bridge is active.
   - Fold the inline `kucode-logs` script from `PosixRuntimeConfig.kt` into **`kucode logs <list|show|export|otlp-flush>`** inside `kucode-cli.cjs`, retiring standalone `/usr/local/bin/kucode-logs` and cleaning up stale `rootfs/usr/local/bin/kucode-logs` safely on upgrade.
3. **Streamlined VS Code Extensions**:
   - Replace `kucode.runDiagnostics` and `kucode.openLogs` in `kucode-tools` with `kucode.runDoctor` (`/usr/local/bin/kucode doctor --markdown`) alongside `kucode.openSessionLogs`, and update `kucode-android` (`kucodeAndroid.diagnostics`) to invoke `/usr/local/bin/kucode logs list`, keeping strict cross-module isolation.
4. **Single Real-Device Verification Harness (`scripts/aura-real-device-verify.sh`)**:
   - Absorb `scripts/aura-language-smoke.sh` (`--phase languages`) and `scripts/probe-android-arm64.sh` (`--phase arm64-probe`), switch Phase 6 `observability` to `kucode logs`, and delete `scripts/aura-self-host-e2e.sh`, `scripts/probe-android-arm64.sh`, and `scripts/aura-language-smoke.sh`.
5. **Single Flight Recorder / OTLP Triage CLI (`scripts/otlp-triage.mjs`)**:
   - Absorb `.agents/skills/ship/scripts/analyze-flight-recorder.mjs` into `scripts/otlp-triage.mjs` and delete `.agents/skills/ship/scripts/analyze-flight-recorder.mjs`, cleanly separating KuCode domain scripts from Karakuri Core `.agents/skills/ship/`.
6. **ADR-0014 & `v0.12.0` Release**:
   - Record architectural decisions in `docs/adr/0014-unified-observability-cli-and-verify-harness.md`, align normative docs, bump all 6 version targets to **`0.12.0` (`versionCode = 20`)**, and publish GitHub Release **`v0.12.0`**.

### Non-Goals
- Do NOT alter `SessionLogStore` on-disk `kucode-session-v1` file layout (`meta.json`, `events.*.jsonl`, `metrics.jsonl`, `spans.jsonl`, `vscode-sublogs.txt`, `exit-trace.txt`) or `OtlpJsonSerializer` / `OtlpOutboxExporter` wire formats.
- Do NOT modify `runtime-assets.lock.json`, `scripts/guards/**`, `.githooks/**`, `proguard-rules.pro`, or `network_security_config.xml`.
- Do NOT weaken `LocalDiagnosticsServer` pre-auth limits, CSRF (`Origin`/`Sec-Fetch-Site`/`Host`) checks, constant-time `X-KuCode-Token` auth, `LogRedactor`, Workspace Trust, or `kucode.acp.*` application-only restricted settings.
- Do NOT claim physical XREAL AURA pass from Linux CI / JVM / Node tests (`spec.md` §5.5).

---

## 2. Normative Behavioral Contracts

### `AC-1` — Retirement of `DiagnosticsRunner` & Legacy In-Memory Log Buffer/UI
- **Deleted Files**:
  - `android/app/src/main/java/dev/koduki/kucode/DiagnosticsRunner.kt`
  - `android/app/src/test/java/dev/koduki/kucode/DiagnosticsRunnerTest.kt`
- **`RuntimeStatusStore.kt` & `PosixRuntimeManager.kt`**:
  - Remove `appendLog`, `getLogsText`, and `clearLogs` (and the in-memory `ArrayDeque<String>` ring buffer) from `RuntimeStatusStore` and `PosixRuntimeManager`.
  - Keep `RuntimeStatusStore`'s lock-free `AtomicReference<RuntimeState>` CAS state snapshot (`snapshot`, `update`, `editorLaunchUrl`, `setEditorWorkspaceQuery`) intact.
  - `PosixRuntimeManager.appendUnifiedLog(...)` continues forwarding all runtime/process logs directly into `SessionTelemetryManager.recordEvent(...)`.
- **`LocalDiagnosticsServer.kt`**:
  - Remove constructor parameters `onRunDiagnostics` and `onGetLogs`.
  - Remove `GET /diagnostics` and `GET /logs` routes; authenticated requests to `/diagnostics` or `/logs` MUST return HTTP `404` (`Not Found`).
  - Preserve all pre-auth socket deadline, line/header/body byte caps, worker-queue `503` rejection, CSRF (`Origin`, `Sec-Fetch-Site`, loopback `Host`), constant-time `X-KuCode-Token` verification, unauthorized audit throttling, and all remaining routes (`/api/v1/android/*`, `GET /sessions`, `GET /sessions/<selector>`, `POST /open-url`, `POST /event`, `POST /span`, `POST /otlp/flush`, `POST /copy`, `GET /clipboard`, `POST /open-boot`, `POST /storage-permission`, `POST /restart`, `GET /host-status`, `POST /battery-settings`).
- **`SessionLogStore.kt`, `SessionTelemetryManager.kt`, `BootHostBridge.kt` & `MainActivity.kt`**:
  - Maintain an immutable cached sessions snapshot (`AtomicReference<String>`) in `SessionLogStore` (`listSessionsSnapshotJson()`), updated inside `lock.withLock` whenever sessions start, end, reconcile, prune, or flush summary updates; expose `SessionTelemetryManager.listSessionsSnapshotJson()` and use it in `BootHostBridge.listSessions()` so WebView's JavaBridge thread never blocks on disk directory scans, `SessionLogStore.lock`, or `CountDownLatch.await`.
  - Remove `@JavascriptInterface` methods `getLogs()`, `clearLogs()`, and `startDiagnostics()` (plus `onDiagnosticsCompleted` callback parameter) from `BootHostBridge.kt`, and remove `onDiagnosticsCompleted` / `window.__onDiagnosticsCompleted` from `MainActivity.kt`.
- **`android/app/src/main/assets/boot.html`**:
  - Remove the standalone "実機診断チェック" card (`#runDiagBtn`, `#copyDiagBtn`, `#diagOutput`), the "リアルタイム出力ログ" card (`#refreshLogsBtn`, `#copyLogsBtn`, `#logsBox`), and `KuCodeHost.getLogs()` / `KuCodeHost.startDiagnostics()` calls.
  - Retain `#batteryWarnBanner`, `#batterySettingsBtn`, `#abnormalBanner`, `#openAbnormalBtn`, Flight Recorder session selector & viewer (`#sessionSelect`, `#sessionFormatSelect` supporting `ai`, `raw`, `json`, `otlp`, `#loadSessionBtn`, `#copySessionBtn`, `#exportSessionBtn`, `#shareDiagnosticBtn`), OTLP configuration & `#flushOtlpBtn` (`window.__onOtlpFlushResult`), Mini CLI (updating hint to `kucode doctor` / `kucode logs list`), and OSS license viewer.
  - Enforce strict CSP & DOM safety: zero inline `style="..."` HTML attributes, zero `.innerHTML` writes with dynamic text.

### `AC-2` — Unified `kucode doctor` CLI & Merged Runtime Probes (`kucode-cli.cjs`)
- **Deleted Files**:
  - `android/app/src/main/assets/runtime-probes.cjs`
  - `tests/runtime-probes.test.cjs`
- **Exported Probe Helpers in `android/app/src/main/assets/kucode-cli.cjs`**:
  - Export `checkWatcher(watcher, workspace, timeoutMs = 6000)` and `checkPty(pty, timeoutMs = 6000)` with identical guarantees:
    - `checkWatcher`: registers `process.once('exit', cleanup)`, creates `.kucode-watch-<pid>-<now>.tmp`, verifies `create` event arrives, unsubscribes and unlinks the temporary file in `finally`, and rejects on timeout or subscription failure.
    - `checkPty`: spawns `/bin/sh` via `pty.spawn`, registers `process.once('exit', cleanup)`, resizes `(80, 24)` -> `(100, 30)`, verifies `stty size` reports `30 100` and sentinel token round-trips, kills terminal in `finally`, and rejects on timeout or output mismatch.
- **Preserved `kucode sdk doctor`**:
  - `main(['sdk', 'doctor'])` and CLI `kucode sdk doctor` MUST remain 100% backward-compatible: returns `{ result: { version: 1, architecture, buildTools, platforms, home, androidHome, javaHome, tools }, exit }` where `exit` is `0` iff `process.arch === 'arm64'` and no discovered tool/build-tool has `abi === 'non-aarch64-elf'`, else `1`.
- **Unified `kucode doctor` Command (`doctor(args, options)` / CLI `kucode doctor [flags]`)**:
  - Supported flags: `--json` (default), `--markdown`, `--sdk-only`, `--runtime-only`, `--network`.
  - Executes non-destructive checks (never executing project/workspace build scripts):
    1. `sdk-abi` (skipped when `--runtime-only`): inspects `tools`, `buildTools`, `platforms`, `javaHome` (`PASS` on `arm64` with zero `non-aarch64-elf` binaries; `FAIL` otherwise).
    2. `runtime-binaries` (skipped when `--sdk-only`): checks current Node version and `/opt/openvscode-server/bin/openvscode-server` (or `options.openvscodeBin`) executable file (`PASS` if executable, `NOT RUN` if guest `/opt/openvscode-server` directory does not exist on host, `FAIL` if directory exists but binary is missing/non-executable).
    3. `pty` (skipped when `--sdk-only`): resolves `node-pty` from `/opt/openvscode-server/node_modules/node-pty` (or `options.ptyModule`) and runs `checkPty` (`NOT RUN` when module absent, `PASS` on round-trip/resize success, `FAIL` on error/timeout).
    4. `watcher` (skipped when `--sdk-only`): resolves `@parcel/watcher` from `/opt/openvscode-server/node_modules/@parcel/watcher` (or `options.watcherModule`) and runs `checkWatcher` in target workspace (`NOT RUN` when module absent, `PASS` on event delivery, `FAIL` on error/timeout).
    5. `bind-mounts` (skipped when `--sdk-only`): performs non-destructive sentinel file write/read/unlink in each mount directory (`options.mountDirs` defaulting to `[process.env.HOME || '/root', '/workspace', '/var/log/kucode']`; directories that do not exist on a non-guest host when `options.mountDirs` is not overridden record `NOT RUN`, existing directories that fail write/read/unlink record `FAIL`, and every sentinel file is unlinked in `finally` + `process.once('exit', ...)`).
    6. `system-ca` (skipped when `--sdk-only`): reads `process.env.SSL_CERT_FILE || '/etc/ssl/certs/ca-certificates.crt'` (or `options.caCertPath`); `PASS` if readable and contains at least one `-----BEGIN CERTIFICATE-----`, `NOT RUN` if absent on non-Linux host, `FAIL` if missing/empty/unreadable.
    7. `host-bridge` (skipped when `--sdk-only`): when `KUCODE_ADMIN_PORT` and `KUCODE_ADMIN_TOKEN` are set, calls loopback `GET /host-status` with `X-KuCode-Token` (`PASS` on HTTP 200 valid JSON, `FAIL` on HTTP/network error; `NOT RUN` when `KUCODE_ADMIN_PORT`/`KUCODE_ADMIN_TOKEN` are unset).
    8. `network-ca` (executed ONLY when `--network` is passed; otherwise `NOT RUN` with detail `"pass --network to run live HTTPS/DNS checks"`): performs DNS lookup and HTTPS `GET` against `options.networkUrls` (defaulting to `['https://deb.debian.org/', 'https://api.github.com/zen']`) using explicit `ca: [systemCaPem]` so system CA trust is genuinely verified.
  - **Flight Recorder Span & Event Emission**:
    - When `KUCODE_ADMIN_PORT` and `KUCODE_ADMIN_TOKEN` are configured, `doctor` sends best-effort `POST /event` (`level: ok ? 'INFO' : 'WARN'`, `source: 'kucode.doctor'`, `msg: 'doctor ok=... pass=... fail=... notRun=...'`) and `POST /span` (`name: 'kucode.doctor'`, `kind: 'INTERNAL'`, `startMs`, `endMs`, `status: ok ? 'OK' : 'ERROR'`, `attributes: { 'kucode.doctor.pass_count': passCount, 'kucode.doctor.fail_count': failCount, 'kucode.doctor.not_run_count': notRunCount }`), propagating `TRACEPARENT` (`deriveChildTraceParent`) if present and **never** including `KUCODE_ADMIN_TOKEN`, URL tokens, or raw CLI arguments.
  - **Output & Exit Code**:
    - JSON schema (`--json` or default): `{ version: 1, ok: boolean, architecture: string, timestampUtc: string, sdk: object | null, summary: { pass: number, fail: number, notRun: number }, checks: Array<{ id: string, name: string, status: 'PASS'|'FAIL'|'NOT RUN', durationMs: number, detail: string }> }`.
    - `--markdown`: starts with `# KuCode Environment & Runtime Doctor` and renders summary counts + `[PASS]`/`[FAIL]`/`[NOT RUN]` sections, with zero leaked secrets/tokens.
    - Exit code: `0` when `fail === 0` (note: when `sdk-abi` runs on non-`arm64` host, `sdk-abi` has `status: 'FAIL'` so `ok === false` and exit code is `1`; when `--runtime-only` runs with `fail === 0`, `ok === true` and exit code is `0`).

### `AC-3` — Unified `kucode logs` CLI & Removal of Standalone `kucode-logs`
- **`kucode-cli.cjs` (`runLogs(args, options)` / CLI `kucode logs ...`)**:
  - Subcommands:
    1. `kucode logs [show] [selector] [--ai|--raw|--json|--otlp] [--summary|--full]` (default `selector = 'latest'`, default `format = 'ai'`; `--otlp` passes `&granularity=full` when `--full`, `&granularity=summary-and-errors` otherwise; falls back to `/var/log/kucode/latest-ai-report.md` if host bridge is unavailable and `selector === 'latest'` & `format === 'ai'`).
    2. `kucode logs list [--json]` (`GET /sessions`; prints raw JSON when `--json`, formatted table/lines otherwise).
    3. `kucode logs export [selector] [outputPath] [--ai|--raw|--json|--otlp] [--summary|--full]` (writes bundle to `outputPath`, or default `kucode-session-<safeSelector>-otlp.json` for `otlp`, `kucode-session-<safeSelector>.json` for `json`, `kucode-session-<safeSelector>.log` for `raw`, `kucode-session-<safeSelector>.md` for `ai`).
    4. `kucode logs otlp-flush [selector]` (`POST /otlp/flush` with `{}` or `{ selector }`, printing response JSON and exiting non-zero on HTTP >= 400).
  - Propagates `X-KuCode-Token` and valid W3C `TRACEPARENT` (`traceparent` header) on loopback requests.
- **`PosixRuntimeConfig.kt` & `RuntimeInstaller.kt`**:
  - Remove `"kucode-logs"` from `PosixRuntimeConfig.buildHostCliHelperScripts()` (retaining `kucode-copy`, `kucode-paste`, `kucode-open`, `xdg-open`).
  - Update `PosixRuntimeConfig.buildWelcomeReadme()` to reference `kucode doctor` and `kucode logs list` / `kucode logs show prev`.
  - In `RuntimeInstaller.prepareRuntimeDirectories(...)`, safely delete stale `<rootfsDir>/usr/local/bin/kucode-logs` if present (`!Files.isDirectory(staleLogsHelper, LinkOption.NOFOLLOW_LINKS)` -> `Files.deleteIfExists(staleLogsHelper)`), never following symlinks and never touching `/root` or `/workspace`.

### `AC-4` — VS Code Extensions (`kucode-tools` & `kucode-android`)
- **`android/app/src/main/assets/kucode-tools/package.json` & `extension.js`**:
  - Remove `kucode.runDiagnostics` and `kucode.openLogs` from `contributes.commands`, `contributes.menus` (`editor/context`, `explorer/context`, `commandPalette`), sidebar Quick Menu, and `kucode.openMenu`.
  - Add `kucode.runDoctor` (`"title": "KuCode: 環境 & 実機チェック (kucode doctor) を実行"`), running `/usr/local/bin/kucode` (`['doctor', '--markdown']`) via `child_process.execFile` with bounded timeout (`30000` ms) and `maxBuffer` (`512 * 1024`), opening the Markdown report in an editor tab and copying to host clipboard (`POST /copy`), while never exposing `KUCODE_ADMIN_TOKEN`.
  - Keep `kucode.openSessionLogs` as the single session log / Flight Recorder report command.
  - Keep `VsCodeExtensionAsset.ASSET_FILES` unchanged (5 files), `untrustedWorkspaces.supported: "limited"`, all `kucode.acp.{defaultAgent,permissionMode,agents,promptIdleTimeoutMs}` `"scope": "application"` and `"restricted": true`, and zero cross-module imports between `kucode-tools` and `kucode-android`.
- **`android/app/src/main/assets/kucode-android/extension.js`**:
  - Update `kucodeAndroid.diagnostics` to execute `/usr/local/bin/kucode` with `['logs', 'list']` instead of `/usr/local/bin/kucode-logs`.

### `AC-5` — Unified Real-Device Verification Harness (`scripts/aura-real-device-verify.sh`)
- **Deleted Files**:
  - `scripts/aura-self-host-e2e.sh`
  - `scripts/probe-android-arm64.sh`
  - `scripts/aura-language-smoke.sh`
- **`scripts/aura-real-device-verify.sh`**:
  - **Built-in `languages` phase (`--phase languages`)**: embeds the multi-language smoke suite directly (JDK/Java, Kotlin, Node/JS, TypeScript, Python with `python3 -c 'import venv, ensurepip'` `NOT RUN` pre-check, Go, Ruby, Rust/Cargo, C/C++), writing `$OUT_DIR/languages/environment.txt`, `$OUT_DIR/languages/results.tsv`, and `$OUT_DIR/languages/<lang>.log`, and recording missing optional toolchains as `NOT RUN`.
  - **Built-in `arm64-probe` phase (`--phase arm64-probe`)**: embeds the standalone minimal ARM64 SDK build/signature/16KB-alignment probe against `tests/fixtures/android-arm64` (checking native Linux `AArch64` ELF `aapt2` & `zipalign`, running Gradle `:app:testDebugUnitTest :app:assembleDebug` on a temp copy of `tests/fixtures/android-arm64`, verifying `apksigner` + `zipalign -c -P 16 -v 4`, and writing `$OUT_DIR/arm64-probe/checksums.txt`). Excluded from `--phase all` default list so full KuCode runs without standalone `gradle` or `platforms/android-37` do not regress; runnable explicitly via `--phase arm64-probe` (records `NOT RUN` / exits `2` on non-ARM64 hosts).
  - **Updated `observability` phase (`--phase observability`)**: invokes `kucode logs list --json` and `kucode logs show latest --ai --summary` (instead of `kucode-logs`), and also captures `kucode doctor --json` into `$OUT_DIR/logs/kucode-doctor.json`.
  - Preserves `AC-3`/`AC-5` truthfulness & telemetry-isolation invariants from `v0.10.7` (`env -u KUCODE_ADMIN_PORT -u KUCODE_ADMIN_TOKEN -u TRACEPARENT` on Node tests, stale-APK refusal on Gradle failure or newer modified Android sources).

### `AC-6` — Unified Flight Recorder & OTLP Triage CLI (`scripts/otlp-triage.mjs`)
- **Deleted File**:
  - `.agents/skills/ship/scripts/analyze-flight-recorder.mjs`
- **`scripts/otlp-triage.mjs`**:
  - Becomes the self-contained, zero-dependency ESM Flight Recorder & OTLP triage analyzer and CLI.
  - Exports `analyzeSessionDir`, `parseKuCodeAiMarkdownBundle`, `analyzeDiagnosticBundleFile`, `parseOtlpJsonBundle`, `filterOtlpSummaries`, `fetchOtlpJsonFromUrl`, and `runCli`.
  - Preserves all input modes (`SessionLogStore` session directories, `# KuCode AI セッション診断バンドル (Flight Recorder)` Markdown including Section 6 `## 6. スパン要約`, single-signal/combined/batch OTLP JSON files, and `--url <http(s)://...>` with `--header-env`, `--session-id`, `--build-sha`, `--abnormal-only`), `file://` URL rejection, `10 MiB` / `15s` fetch bounds, `untrustedData: true`, `readOnly: true`, and routine `INFO` omission.
- **Harness, CI & Overlay Alignment**:
  - `.agents/ship.config.json`: remove `android/app/src/main/assets/runtime-probes.cjs` from `verification.syntax`; set `diagnostics.analyzerScript` to `"scripts/otlp-triage.mjs"`.
  - `.github/workflows/ci.yml`: remove references to deleted `runtime-probes.cjs`, `tests/runtime-probes.test.cjs`, `scripts/probe-android-arm64.sh`, `scripts/aura-language-smoke.sh`, and `scripts/aura-self-host-e2e.sh`; syntax-check `scripts/aura-real-device-verify.sh` and `scripts/otlp-triage.mjs`.
  - `.agents/rules/runtime-assets-and-ci.md` & `.agents/skills/aura-device-verify/SKILL.md`: update references to `scripts/otlp-triage.mjs`, `kucode doctor`, `kucode logs`, and `scripts/aura-real-device-verify.sh`.
  - `.agents/agent-overlays/ship-recon.md`: update analyzer command to `node scripts/otlp-triage.mjs <path>`, deterministically recompose `.agents/agents/ship-recon.md` with exact Karakuri `v0.2.1` delimiter `<!-- karakuri-agent-overlay: .agents/agent-overlays/ship-recon.md -->`, and update `sha256` & `overlaySha256` in `.agents/karakuri.lock.json` while keeping `version: "0.2.1"` and `sourceRef: "v0.2.1"`.

### `AC-7` — ADR-0014, Normative Documentation & `v0.12.0` (`versionCode = 20`) Parity
- Create `docs/adr/0014-unified-observability-cli-and-verify-harness.md` (status: `Accepted`) and list it in `docs/adr/README.md`.
- Update `spec.md`, `README.md`, `AGENTS.md` (<= 90 lines, removing `runtime-probes.cjs` from syntax check), `docs/aura-self-host-acceptance.md` (preserving `**Status: NOT RUN on XREAL AURA.**` and `| NOT RUN |` Manual gates table), and `docs/android-arm64-probe.md` (`bash scripts/aura-real-device-verify.sh --phase arm64-probe`).
- Bump all 6 production version-parity targets to **`0.12.0`** / **`versionCode = 20`**:
  1. `android/app/build.gradle.kts` (`versionCode = 20`, `versionName = "0.12.0"`)
  2. `android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt` (`RUNTIME_VERSION = "0.12.0-debian12-openvscode-1.109.5"`)
  3. `android/app/src/main/assets/kucode-tools/package.json` (`"version": "0.12.0"`)
  4. `android/app/src/main/assets/kucode-tools/extension.js` (`EXTENSION_VERSION = '0.12.0'` and user-agent/version literals)
  5. `android/app/src/main/assets/kucode-tools/acp-webview.js` (`0.12.0` version literals)
  6. `android/app/src/main/assets/kucode-tools/acp-client.js` (`0.12.0` clientInfo version)
- Oracle tests MUST assert lower-bound semver (`>= 0.12.0`, `versionCode >= 20`) + dynamic cross-file parity (`no-hardcoded-exact-oracle-version` compliant).

### `AC-8` — Physical XREAL AURA Real-Device Acceptance Gate (`NOT RUN`)
- Recorded strictly as `NOT RUN` (`passed: false`) per `spec.md` §5.5 until verified on physical XREAL AURA hardware after `v0.12.0` release.

---

## 3. Scope Budget & Disjoint Wave 1 / Wave 2 Ownership Plan

- **Scope Limits Check (`recommendedMaxProductionLines = 3000`)**:
  - Net production code change shrinks the codebase (approx. ~680 new/modified logic lines + ~960 lines relocated from `analyze-flight-recorder.mjs` -> `scripts/otlp-triage.mjs`, vs ~1,650 legacy lines deleted), staying well within the 3,000-line production budget in a single cohesive PR.
- **Wave 1 (3 Parallel Workers — strictly disjoint `owned_files`)**:
  - **Worker 1 (`complex` / `inherit` — CLI & Runtime Config)**:
    - `android/app/src/main/assets/kucode-cli.cjs`, delete `android/app/src/main/assets/runtime-probes.cjs` & `tests/runtime-probes.test.cjs`, `android/app/src/main/assets/kucode-android/extension.js`, `android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt`, `android/app/src/main/java/dev/koduki/kucode/RuntimeInstaller.kt`, `android/app/src/test/java/dev/koduki/kucode/PosixRuntimeConfigTest.kt`, `android/app/src/test/java/dev/koduki/kucode/RuntimeInstallerTest.kt`, `tests/kucode-android.test.cjs`
  - **Worker 2 (`complex` / `inherit` — Kotlin Telemetry & Diagnostics Server)**:
    - `android/app/src/main/java/dev/koduki/kucode/RuntimeStatusStore.kt`, `android/app/src/main/java/dev/koduki/kucode/SessionLogStore.kt`, `android/app/src/main/java/dev/koduki/kucode/SessionTelemetryManager.kt`, `android/app/src/main/java/dev/koduki/kucode/LocalDiagnosticsServer.kt`, delete `android/app/src/main/java/dev/koduki/kucode/DiagnosticsRunner.kt` & `android/app/src/test/java/dev/koduki/kucode/DiagnosticsRunnerTest.kt`, `android/app/src/test/java/dev/koduki/kucode/RuntimeStatusStoreTest.kt`, `android/app/src/test/java/dev/koduki/kucode/LocalDiagnosticsServerTest.kt`
  - **Worker 3 (`standard` / `flash` — Verification Scripts, Triage CLI, CI, Overlays & Docs)**:
    - `scripts/otlp-triage.mjs`, delete `.agents/skills/ship/scripts/analyze-flight-recorder.mjs`, `scripts/aura-real-device-verify.sh`, delete `scripts/aura-self-host-e2e.sh`, delete `scripts/probe-android-arm64.sh`, delete `scripts/aura-language-smoke.sh`, `tests/aura-device-verify.test.cjs`, `tests/agentic-harness.test.cjs`, `.github/workflows/ci.yml`, `.agents/ship.config.json`, `.agents/agent-overlays/ship-recon.md`, `.agents/agents/ship-recon.md`, `.agents/karakuri.lock.json`, `.agents/rules/runtime-assets-and-ci.md`, `.agents/skills/aura-device-verify/SKILL.md`, `AGENTS.md`, `README.md`, `spec.md`, `docs/adr/0014-unified-observability-cli-and-verify-harness.md`, `docs/adr/README.md`, `docs/aura-self-host-acceptance.md`, `docs/android-arm64-probe.md`
- **Wave 2 (1 Sequential Integration Worker — `complex` / `inherit`)**:
  - **Worker 4 (`complex` / `inherit` — Host Bridge, `boot.html`, `kucode-tools` & `v0.12.0` Build Parity)**:
    - `android/app/src/main/java/dev/koduki/kucode/PosixRuntimeManager.kt`, `android/app/src/main/java/dev/koduki/kucode/BootHostBridge.kt`, `android/app/src/main/java/dev/koduki/kucode/MainActivity.kt`, `android/app/src/main/assets/boot.html`, `android/app/src/main/assets/kucode-tools/package.json`, `android/app/src/main/assets/kucode-tools/extension.js`, `android/app/src/main/assets/kucode-tools/acp-webview.js`, `android/app/src/main/assets/kucode-tools/acp-client.js`, `android/app/build.gradle.kts`, `android/app/src/test/java/dev/koduki/kucode/VsCodeExtensionAssetTest.kt`, `tests/kucode-extension.test.cjs`

---

## 4. Clean-Room Oracle Test Targets (`S3a_ORACLE_TEST_GEN`)
- **New Oracle Suites (must fail Red pre-implementation)**:
  - `tests/oracle/unified-observability.oracle.test.cjs`
  - `android/app/src/test/java/dev/koduki/kucode/oracle/UnifiedObservabilityOracleTest.kt`
- **Superseded Legacy Oracle Suites Updated & Committed Before `state.mjs lock-oracle`**:
  - `android/app/src/test/java/dev/koduki/kucode/oracle/XrDiagnosticsImprovementsOracleTest.kt`
  - `android/app/src/test/java/dev/koduki/kucode/oracle/DiagnosticsTriageOracleTest.kt`
  - `android/app/src/test/java/dev/koduki/kucode/oracle/OtelFlightRecorderMediumOracleTest.kt`
  - `tests/oracle/aura-selfhost-diagnostics-20261206.oracle.test.cjs`
  - `tests/oracle/otel-flight-recorder.oracle.test.cjs`
  - `tests/oracle/xr-diagnostics-improvements.oracle.test.cjs`

---

## 5. Rollback Plan
- Revert the squash-merge commit on `main` (and delete GitHub Release / tag `v0.12.0` if rollback is required immediately after release).
- Persistent user data (`runtime/rootfs`, `/root`, `/workspace`, `<filesDir>/diagnostics`, `<filesDir>/otlp-outbox`) remains schema-compatible (`kucode-session-v1` and OTLP JSON formats are unchanged).
