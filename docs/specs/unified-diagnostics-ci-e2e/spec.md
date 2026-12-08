# Spec: Unified Diagnostics CI/CD & Cross-Process E2E Hardening (`v0.12.1`)

- **Slug**: `unified-diagnostics-ci-e2e`
- **Branch**: `feat/unified-diagnostics-ci-e2e`
- **Delivery Target**: `release-tag` (`v0.12.1`, `versionCode = 21`, `RUNTIME_VERSION = "0.12.1-debian12-openvscode-1.109.5"`)
- **Explicit Protected Path Unlock Requested in S2 (`--allow-protected`)**:
  - `.github/workflows/ci.yml` (ONLY `.github/workflows/ci.yml` may be unlocked; all guards, hooks, lockfiles, licenses, `proguard-rules.pro`, `network_security_config.xml`, and `runtime-assets.lock.json` remain hard-locked)

---

## 1. Goals & Non-Goals

### Goals
1. **Cross-Process Kotlin Host Bridge ↔ `kucode` CLI ↔ `otlp-triage.mjs` E2E**: Close the boundary gap between Kotlin Host Bridge / Flight Recorder (`LocalDiagnosticsServer`, `SessionTelemetryManager`, `SessionLogStore`, `AndroidHostBridgeCore`, `OtlpOutboxExporter`), Node guest CLI (`android/app/src/main/assets/kucode-cli.cjs`), and `scripts/otlp-triage.mjs` via deterministic write-drain barrier semantics and real cross-process `MediumTest` oracle verification.
2. **Confined, Backward-Compatible CLI Environment Overrides (`kucode-cli.cjs`)**: Support confined environment overrides (`KUCODE_OPENVSCODE_DIR`, `KUCODE_WORKSPACE_DIR`, `KUCODE_MOUNT_DIRS`, `KUCODE_LOGS_FALLBACK_PATH`) so `kucode doctor` and `kucode logs` can verify staged runtime trees outside `/opt/openvscode-server` in CI without changing on-device defaults or `NOT RUN` host behavior.
3. **Native ARM64 Bundled Runtime CI Gate (`arm64-runtime-e2e` on `ubuntu-24.04-arm`) & Verify Harness Dogfooding**: Fetch `runtime-assets.lock.json` assets (`debian-arm64-rootfs.tgz` + `openvscode-server-linux-arm64.tgz`), stage the real guest filesystem layout + `kucode-tools` + `kucode-android` + `/usr/local/bin/kucode`, boot a loopback CI host bridge (`scripts/ci-host-bridge.mjs`), and execute inside `sudo bwrap`:
   - live ARM64 `openvscode-server` with staged extensions,
   - `kucode doctor --network --json` (verifying `node-pty`, `@parcel/watcher`, `sdk-abi`, `runtime-binaries`, `bind-mounts`, `system-ca`, `host-bridge`, `network-ca`),
   - `scripts/aura-real-device-verify.sh --phase preflight,observability` (after reordering `kucode doctor` before `kucode logs` in Phase 6), and
   - `scripts/otlp-triage.mjs` on exported AI Markdown & OTLP JSON bundles.
4. **x64 OpenVSCode Smoke Hardening & Release APK R8 DEX Symbol Retention**: Stage `kucode-tools` & `kucode-android` and run `kucode doctor --runtime-only` during the `ubuntu-latest` OpenVSCode live smoke test, and verify via `scripts/verify-r8-dex-symbols.mjs` (`dexdump -a`) that `BootHostBridge` `@JavascriptInterface` methods and Manifest component classes survive R8 minification in `app-release-unsigned.apk`.
5. **Release Parity (`v0.12.1`)**: Bump all 6 production version-parity targets to **`0.12.1`** / **`versionCode = 21`** and publish tag/release `v0.12.1`.

### Non-Goals
- Do **NOT** introduce Android Emulator jobs in CI (QEMU TCG `arm64-v8a` + `ptrace` PRoot lacks KVM acceleration on GitHub-hosted runners and does not prove XREAL AURA hardware behavior).
- Do **NOT** add any external npm, Gradle/Maven, or Python dependencies (`scripts/*.mjs` and `kucode-cli.cjs` must remain zero-dependency Node.js 22+).
- Do **NOT** alter `SessionTelemetryManager`'s constructor signature (reflection tests depend on `SessionTelemetryManager::class.java.declaredConstructors.first()` being `private constructor(appContext: Context)`).
- Do **NOT** alter `BootHostBridge.listSessions()` lock-free behavior (`AtomicReference.get()` snapshot only).
- Do **NOT** mark physical XREAL AURA gates as `PASS` in `docs/aura-self-host-acceptance.md` or `acceptance.json` based on Linux CI or JVM/Node tests (`spec.md` §5.5).

---

## 2. Normative Behavioral Contracts (`AC-1`..`AC-7`)

### `AC-1` — Telemetry Write-Drain Barrier & Cross-Process Kotlin Host Bridge ↔ `kucode` CLI ↔ `otlp-triage.mjs` E2E
- **`SessionTelemetryManager.kt`**:
  - Keep the single `private constructor(private val appContext: Context)` unchanged (no overloaded or default-argument constructors, preserving reflection instantiation).
  - Add a bounded, re-entrancy-safe write barrier `internal fun awaitPendingWrites(timeoutMs: Long = 2_000L)` (or `private fun`) that submits a no-op barrier `Runnable` to `writerExecutor` (`kucode-telemetry-writer`) and awaits up to `timeoutMs`.
  - If the calling thread is already on `kucode-telemetry-writer` (tracked via a `ThreadLocal<Boolean>` marker set while executing writer tasks) or `writerExecutor.isShutdown`, return immediately without submitting or blocking (avoiding self-deadlock). Handle `RejectedExecutionException`, `TimeoutException`, and `InterruptedException` cleanly (restoring interrupt flag on `InterruptedException` without crashing).
  - Invoke `awaitPendingWrites()` immediately after `awaitInitialReconcile()` in:
    - `listSessionsJson()`
    - `listSessionSummaries()`
    - `renderSessionBundle(...)`
    - `exportSessionBundle(...)`
    - `flushOtlpOutboxSync(...)`
  - Asynchronous `POST /event` writes (`recordClientEvent` -> `enqueueWrite { store.recordEvent(...) }`) are therefore guaranteed flushed to `SessionLogStore` before subsequent HTTP `GET /sessions`, `GET /sessions/<selector>`, or `POST /otlp/flush` reads return.
  - **`listSessionsSnapshotJson()`** (called by synchronous `@JavascriptInterface` `BootHostBridge.listSessions()`) MUST remain 100% lock-free (`store.listSessionsSnapshotJson()` `AtomicReference.get()` only — zero `awaitPendingWrites`, zero locks, zero disk I/O).
  - **Acyclic Lock DAG**: `awaitPendingWrites` -> `sessionLifecycleLock` -> `SessionLogStore.lock`.
- **Cross-Process Round-Trip (`UnifiedDiagnosticsCiE2eMediumOracleTest.kt`)**:
  - Boot a real loopback `LocalDiagnosticsServer` backed by real `SessionTelemetryManager` + `SessionLogStore` + `AndroidHostBridgeCore` + `OtlpOutboxExporter` (configured with a loopback OTLP HTTP collector) on `127.0.0.1:0`.
  - Spawn real `node android/app/src/main/assets/kucode-cli.cjs` subprocesses with `KUCODE_ADMIN_PORT`, `KUCODE_ADMIN_TOKEN`, and W3C `TRACEPARENT` (`00-<traceId>-<parentSpanId>-01`) verifying end-to-end:
    1. `kucode android capabilities` (`version === 1`, `installMode === "files_app"`) and `kucode android install <workspace-apk>` (`state === "manual_install_required"`).
    2. `kucode doctor --runtime-only --json`: `host-bridge` passes against live `GET /host-status`; `kucode.doctor` event and `INTERNAL` span (matching `traceId` and `parentSpanId`) are persisted and immediately visible to `kucode logs` without artificial sleep/polling.
    3. `kucode build -- node -e "..." <secretArg>`: records `proot.command` `CLIENT` span + start/end events sharing `traceId`, strips `KUCODE_ADMIN_TOKEN` and `KUCODE_ADMIN_PORT` from the child process environment, propagates child `TRACEPARENT`, and never logs child CLI arguments (including secret strings passed on the command line).
    4. `kucode logs list --json`, `kucode logs show latest --ai`, `kucode logs export latest <aiPath> --ai`, `kucode logs export latest <otlpPath> --otlp --full`, and `kucode logs otlp-flush latest` (delivering OTLP JSON payload to the loopback OTLP HTTP collector).
    5. `node scripts/otlp-triage.mjs` executed on `<aiPath>`, `<otlpPath>`, and the `SessionLogStore` session directory exits `0`, outputs JSON with `untrustedData: true`, `readOnly: true`, `abnormal: false`, contains both `kucode.doctor` and `proot.command` spans with matching `traceId`, and contains zero occurrences of `KUCODE_ADMIN_TOKEN` or injected child secrets.
    6. `BootHostBridge.listSessions()` returns valid JSON via `listSessionsSnapshotJson()` without acquiring locks or invoking `awaitPendingWrites`, and `KUCODE_LOGS_FALLBACK_PATH` offline fallback serves redacted AI Markdown when the server is unreachable while never exposing `KUCODE_ADMIN_TOKEN`.

### `AC-2` — Confined, Backward-Compatible Environment Overrides in `kucode-cli.cjs`
- **Precedence**: Explicit JS `options.*` > non-empty `process.env.KUCODE_*` > built-in guest defaults (`/opt/openvscode-server`, `/workspace`, `[process.env.HOME || '/root', '/workspace', '/var/log/kucode']`, `/var/log/kucode/latest-ai-report.md`). When `KUCODE_*` env vars are unset or empty, behavior and `NOT RUN` host semantics remain 100% identical to `v0.12.0`.
- **Confinement & Path Validation Rules** (no symlink traversal via `fs.lstatSync`, no `\0` NUL bytes, absolute paths only):
  1. **`KUCODE_OPENVSCODE_DIR`** (when non-empty and corresponding `options.*` is unset):
     - MUST be an absolute path (`path.isAbsolute(val)`), contain no `\0`, and `fs.lstatSync(val)` MUST exist as a non-symlink directory (`!stat.isSymbolicLink() && stat.isDirectory()`).
     - Resolves `<dir>/bin/openvscode-server` (`runtime-binaries`), `<dir>/node_modules/node-pty` (`pty`), and `<dir>/node_modules/@parcel/watcher` (`watcher`).
     - If `KUCODE_OPENVSCODE_DIR` itself is relative, contains `\0`, is a symlink, does not exist, or is not a directory, **`runtime-binaries`, `pty`, and `watcher` MUST each report `status: 'FAIL'`** (never `NOT RUN`).
     - When `KUCODE_OPENVSCODE_DIR` is a valid real non-symlink directory:
       - `runtime-binaries` reports `PASS` iff `<dir>/bin/openvscode-server` is a regular executable file (else `FAIL`).
       - `pty` and `watcher` resolve `<dir>/node_modules/node-pty` and `<dir>/node_modules/@parcel/watcher` if that package exists on disk (`NOT RUN` only when that optional native module directory is absent inside a minimal fixture; `PASS`/`FAIL` via `checkPty`/`checkWatcher` when present).
  2. **`KUCODE_WORKSPACE_DIR`** (when non-empty and `options.workspaceDir` is unset):
     - MUST be absolute, contain no `\0`, and `fs.lstatSync(val)` MUST be a non-symlink directory (`!stat.isSymbolicLink() && stat.isDirectory()`).
     - Used as the watch target directory for `watcher`. If invalid, relative, symlinked, missing, or not a directory, **`watcher` MUST report `status: 'FAIL'`** (before attempting to load or skip `@parcel/watcher`).
  3. **`KUCODE_MOUNT_DIRS`** (when non-empty and `options.mountDirs` is unset):
     - Split on `path.delimiter` (`:`) and trim/filter empty segments; treated as explicit mounts (`hasExplicitMounts = true`).
     - If segment count is `0` or `> 16`, or if any segment is non-absolute, contains `\0`, fails `fs.lstatSync`, is a symlink (`stat.isSymbolicLink()`), is not a directory, or fails the `O_CREAT | O_EXCL` (`wx`) sentinel write/read/unlink round-trip, **`bind-mounts` MUST report `status: 'FAIL'`** (never `NOT RUN`).
  4. **`KUCODE_LOGS_FALLBACK_PATH`** (when non-empty and `options.offlineFallbackPath` is unset):
     - Used by `runLogs` ONLY when the host bridge request fails without an HTTP status (`!err.httpStatus && format === 'ai' && rawSelector === 'latest'`).
     - MUST be absolute, contain no `\0`, and `fs.lstatSync(val)` MUST be a regular non-symlink file (`!stat.isSymbolicLink() && stat.isFile()`). If invalid, symlinked, missing, or not a regular file, rethrow the original connection error.
     - Fallback file contents MUST pass through `redactAdminToken(...)` before returning or writing to `--out` / export file.
- **Version Alignment**: Update `User-Agent` header in `kucode-cli.cjs` (`network-ca` check) to `KuCode-Doctor/0.12.1`.

### `AC-3` — Loopback CI Host Bridge (`scripts/ci-host-bridge.mjs`) & `aura-real-device-verify.sh` Phase 6 Ordering
- **`scripts/aura-real-device-verify.sh`**:
  - In Phase 6 (`observability`), run `kucode doctor --json >"$OUT_DIR/logs/kucode-doctor.json" 2>"$OUT_DIR/logs/observability-doctor.err"` **before** `kucode logs list --json` and `kucode logs show latest --ai --summary`.
  - Guarantee that when a live host bridge is active, `kucode.doctor`'s Span/Event is already persisted in the session before `flight-recorder-latest-ai.md` is captured (`buildSpanOrEvent=yes`), while preserving all existing checks and outputs (`flight-recorder-sessions.json`, `flight-recorder-latest-ai.md`, `logs/kucode-doctor.json`).
- **`scripts/ci-host-bridge.mjs`** (zero-dependency Node ESM):
  - Exports `startCiHostBridge(options)` (`{ port = 0, token, workspaceDir, packageName = "dev.koduki.kucode.debug", appName = "KuCode Dev", buildSha = "ci", runtimeVersion = "0.12.1-ci" }` -> async `{ port, token, sessionId, close() }`) and acts as a standalone CLI (`node scripts/ci-host-bridge.mjs [--port <n>] [--token-file <path>] [--ready-file <path>] [--workspace-dir <path>]`, supporting `--help` -> exit `0` and graceful `SIGINT`/`SIGTERM` shutdown).
  - Security parity with `LocalDiagnosticsServer`: binds strictly to `127.0.0.1`, rejects `Origin` / `Sec-Fetch-Site` headers (`403`), enforces loopback `Host` (`127.0.0.1`, `localhost`, `[::1]`) (`403`), enforces 1 MiB body limit (`413`), verifies `X-KuCode-Token` with `crypto.timingSafeEqual` (`403`), returns `404` on retired `/diagnostics` and `/logs`, and redacts secrets (`X-KuCode-Token` value, `?tkn=`/`token=`/`access_token=`/`code=`, `Authorization: Bearer ...`, `ghp_*`, `github_pat_*`, `sk-*`, `AIza*`) across all stored events, spans, and rendered bundles.
  - Implements:
    - `GET /host-status`
    - `GET /api/v1/android/capabilities` (`{ version: 1, canInstall: false, installMode: "files_app", notifications: true, packageName }`)
    - `POST /event` (JSON & text + `traceparent` / `traceId` / `spanId`)
    - `POST /span` (complete span & `phase: "start"|"end"` + `traceparent` / `traceId` / `spanId`)
    - `GET /sessions`
    - `GET /sessions/<selector>` (`?format=ai|raw|json|otlp` and `&granularity=summary-and-errors|full`, generating Section 1..6 `# KuCode AI セッション診断バンドル (Flight Recorder)` Markdown and OTLP JSON accepted by `scripts/otlp-triage.mjs` with `abnormal: false` when zero errors occurred)
    - `POST /otlp/flush`

### `AC-4` — Native ARM64 Bundled Runtime E2E (`scripts/ci-arm64-runtime-e2e.sh`) & `.github/workflows/ci.yml` Hardening
- **`scripts/ci-arm64-runtime-e2e.sh`**:
  - Supports `-h`/`--help` (exit `0`). On non-ARM64 hosts (`uname -m` not `aarch64` or `arm64`), prints a `NOT RUN` notice and exits `2`.
  - On ARM64 Linux (`ubuntu-24.04-arm`):
    1. Materializes & verifies `runtime-assets.lock.json` via `python3 scripts/runtime-assets.py fetch` and `verify` (unless assets are already present in-tree).
    2. Extracts `debian-arm64-rootfs.tgz` and `openvscode-server-linux-arm64.tgz` into an isolated temporary rootfs, stages `kucode-tools`, `kucode-android`, `/usr/local/bin/kucode` (`0755`), and `/usr/local/bin/node -> /opt/openvscode-server/node`, writes `/etc/profile.d/kucode-env.sh` + `/etc/bash.bashrc` hook so `~/.local/bin` precedes `/usr/local/bin` and `/usr/bin` in both `bash -lc` and `bash -ic`, and launches `scripts/ci-host-bridge.mjs` on loopback using the bundled ARM64 `/opt/openvscode-server/node`.
    3. Ensures `bubblewrap` (`bwrap`) is installed, and runs inside `sudo bwrap` (`--dev /dev` for `devpts`/`node-pty`, `--proc /proc`, `--tmpfs /dev/shm`, `--tmpfs /tmp`, `--ro-bind` host `/etc/ssl/certs/ca-certificates.crt`, dereferenced host `/etc/resolv.conf` or `1.1.1.1`/`8.8.8.8` fallback, and `--ro-bind` ARM64 JDK `/usr/lib/jvm/default-java` with `JAVA_HOME`):
       - **(a)** Boots real ARM64 `openvscode-server` with `--extensions-dir` containing `kucode-tools` & `kucode-android`, verifies HTTP readiness via `/opt/openvscode-server/node` `fetch(...)`, verifies `remoteagent.log` creation, and checks server/extension logs for zero activation/manifest errors.
       - **(b)** Runs `kucode doctor --network --json`, asserting `version === 1`, `ok === true`, `summary.fail === 0`, `summary.notRun === 0`, and `PASS` on all 8 checks (`sdk-abi`, `runtime-binaries`, `pty`, `watcher`, `bind-mounts`, `system-ca`, `host-bridge`, `network-ca`).
       - **(c)** Runs `bash /workspace/scripts/aura-real-device-verify.sh --phase preflight,observability --out <tmp>`, asserting `env-arch`, `kucode-capabilities`, `sdk-doctor`, `shell-path-parity`, and `flight-recorder-export` (`buildSpanOrEvent=yes`) pass in `results.json` while all manual hardware gates remain `NOT RUN`; then exports `--otlp --full` via `kucode logs export` and runs `node scripts/otlp-triage.mjs` on both `flight-recorder-latest-ai.md` and the OTLP JSON bundle, asserting `abnormal === false`, `kucode.doctor` span presence, and zero leaked admin tokens.
    4. Cleans up temporary rootfs and terminates the bridge process cleanly in an `EXIT` trap.
- **`.github/workflows/ci.yml`** (only unlocked protected path):
  - In `android-apk` (`ubuntu-latest`):
    - Syntax-check `scripts/ci-host-bridge.mjs`, `scripts/verify-r8-dex-symbols.mjs`, and `bash -n scripts/ci-arm64-runtime-e2e.sh`.
    - Stage `kucode-tools` and `kucode-android` into `$smoke_dir/extensions/` during the x64 OpenVSCode live smoke test, assert zero extension activation/manifest errors in `stdout.log` and `user/logs/**`, and run `"$server/node" android/app/src/main/assets/kucode-cli.cjs doctor --runtime-only` with `KUCODE_OPENVSCODE_DIR="$server"`, `KUCODE_WORKSPACE_DIR="$smoke_dir/workspace"`, `KUCODE_MOUNT_DIRS="$smoke_dir/workspace:$smoke_dir/user"`, asserting `ok === true` and `summary.fail === 0`.
    - Invoke `node scripts/verify-r8-dex-symbols.mjs --apk "$RELEASE_APK"` during the APK verification step.
  - Add parallel job `arm64-runtime-e2e` (`runs-on: ubuntu-24.04-arm`, `timeout-minutes: 15`, `if: hashFiles('runtime-assets.lock.json') != ''`) checking out code, setting up Java 17 (Temurin) for ARM64 `JAVA_HOME`, and running `bash scripts/ci-arm64-runtime-e2e.sh`.
  - Keep `runtime-bootstrap` (`needs: android-apk`) intact. Update `release` job to `needs: [android-apk, arm64-runtime-e2e]` and `if: startsWith(github.ref, 'refs/tags/v') && needs.android-apk.result == 'success' && (needs.arm64-runtime-e2e.result == 'success' || needs.arm64-runtime-e2e.result == 'skipped')`, while preserving exact step names `'Publish GitHub Release on v* tag'` and `'Publish pinned runtime assets (never clobber)'` and `--clobber` rules.

### `AC-5` — Release APK R8 DEX Symbol & `@JavascriptInterface` Retention Verifier (`scripts/verify-r8-dex-symbols.mjs`)
- Zero-dependency Node ESM exporting:
  - `parseRequiredManifestClasses(manifestXml)`
  - `parseBootHostBridgeJavascriptMethods(kotlinSource)`
  - `verifyDexdumpText(dexdumpOutput, requirements)`
  - `verifyApkR8Symbols({ apkPath, manifestPath, bootBridgePath, dexdumpBin })`
  - `runCli(argv)`
- CLI flags: `--apk <apkPath>` (required unless `--help`), `--manifest <path>` (default `android/app/src/main/AndroidManifest.xml`), `--boot-bridge <path>` (default `android/app/src/main/java/dev/koduki/kucode/BootHostBridge.kt`), `--dexdump <path>` (optional override; otherwise searches `$ANDROID_HOME/build-tools/*/dexdump` highest version then `PATH`), `-h`/`--help` (exit `0`).
- Parses all `dev.koduki.kucode.*` components (`application`, `activity`, `provider`, `service`) from `AndroidManifest.xml` and all `@JavascriptInterface` public method names (`>= 15` methods) from `BootHostBridge.kt`.
- Extracts `classes*.dex` from the APK to a temporary directory (always cleaned up in `finally`), runs `dexdump -a` across all `classes*.dex` files, and asserts:
  1. Every Manifest component class descriptor (`Ldev/koduki/kucode/<ClassName>;`) is present as a class descriptor in DEX output.
  2. `Ldev/koduki/kucode/BootHostBridge;` is present in DEX output, and every `@JavascriptInterface` method parsed from `BootHostBridge.kt` appears inside `BootHostBridge`'s DEX class block with `Landroid/webkit/JavascriptInterface;` visible annotation intact.
  3. Throws an error / exits `1` listing the exact missing or stripped class/method/annotation on failure.

### `AC-6` — `v0.12.1` (`versionCode = 21`) Parity & Truthfulness Invariant
- Bump all 6 production version-parity targets (plus `kucode-cli.cjs` `User-Agent` and version assertions in existing non-oracle unit tests `tests/kucode-extension.test.cjs`, `PosixRuntimeConfigTest.kt`, `VsCodeExtensionAssetTest.kt`) to **`0.12.1`** / **`versionCode = 21`**:
  1. `android/app/build.gradle.kts` (`versionCode = 21`, `versionName = "0.12.1"`)
  2. `android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt` (`RUNTIME_VERSION = "0.12.1-debian12-openvscode-1.109.5"`)
  3. `android/app/src/main/assets/kucode-tools/package.json` (`"version": "0.12.1"`)
  4. `android/app/src/main/assets/kucode-tools/extension.js`
  5. `android/app/src/main/assets/kucode-tools/acp-webview.js`
  6. `android/app/src/main/assets/kucode-tools/acp-client.js`
- Oracle tests MUST use forward-compatible lower bounds (`versionCode >= 21`, semver `>= 0.12.1`) and dynamic cross-file equality (`no-hardcoded-exact-oracle-version` compliant).
- `docs/aura-self-host-acceptance.md` MUST keep `**Status: NOT RUN on XREAL AURA.**` and all Manual gates `NOT RUN`.

### `AC-7` — Physical XREAL AURA Real-Device Acceptance (`NOT RUN`)
- Recorded strictly as `NOT RUN` (`passed: false`, `verification: "manual-hardware"`) per `spec.md` §5.5 until verified on physical XREAL AURA hardware after `v0.12.1` release.

---

## 3. Scope Budget, Clean-Room Oracles, Disjoint Wave Plan & Rollback

### Scope Budget (`scopeLimits`)
- Estimated production code delta: **~730 lines** across 1 cohesive PR, well under `recommendedMaxProductionLines = 3000` (`recommendedMaxAnalysisPasses = 2`).

### Clean-Room Oracle Test Targets (`S3a_ORACLE_TEST_GEN`)
1. `tests/oracle/unified-diagnostics-ci-e2e.oracle.test.cjs` — verifies `AC-2`, `AC-3`, `AC-4`, `AC-5`, and `AC-6` (CLI env overrides + symlink/NUL confinement + redaction, `scripts/ci-host-bridge.mjs` security & bundle/triage round-trip, `scripts/aura-real-device-verify.sh` Phase 6 ordering, `scripts/ci-arm64-runtime-e2e.sh` non-ARM64 `NOT RUN` exit `2` + ARM64 harness contracts, `scripts/verify-r8-dex-symbols.mjs` synthetic `dexdump` pass/fail + real Manifest/BootHostBridge parsing, `.github/workflows/ci.yml` x64 smoke + ARM64 job + `release` gating, and forward-compatible `>= 0.12.1` / `versionCode >= 21` cross-file parity).
2. `android/app/src/test/java/dev/koduki/kucode/oracle/UnifiedDiagnosticsCiE2eMediumOracleTest.kt` (`@Category(MediumTest::class)`) — verifies `AC-1` (live loopback `LocalDiagnosticsServer` + `SessionTelemetryManager` + `SessionLogStore` + `AndroidHostBridgeCore` + `OtlpOutboxExporter` + loopback OTLP HTTP collector + real `kucode-cli.cjs` subprocesses `android capabilities`/`install`/`doctor`/`build`/`logs` with W3C `TRACEPARENT` + `scripts/otlp-triage.mjs` parsing + lock-free `BootHostBridge.listSessions()` + `KUCODE_LOGS_FALLBACK_PATH` offline redaction).

### Disjoint Implementation Wave Plan (`S3b_IMPL_WORKFLOW`)

| Wave | Worker | Tier (`model`) | Strictly Disjoint `owned_files` |
| --- | --- | --- | --- |
| **Wave 1** | **W1: CLI Overrides & Extension Parity** | `complex` (`inherit`) | `android/app/src/main/assets/kucode-cli.cjs`, `android/app/src/main/assets/kucode-tools/package.json`, `android/app/src/main/assets/kucode-tools/extension.js`, `android/app/src/main/assets/kucode-tools/acp-webview.js`, `android/app/src/main/assets/kucode-tools/acp-client.js`, `tests/kucode-android.test.cjs`, `tests/kucode-extension.test.cjs` |
| **Wave 1** | **W2: Telemetry Barrier & Host Parity** | `complex` (`inherit`) | `android/app/src/main/java/dev/koduki/kucode/SessionTelemetryManager.kt`, `android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt`, `android/app/build.gradle.kts`, `android/app/src/test/java/dev/koduki/kucode/PosixRuntimeConfigTest.kt`, `android/app/src/test/java/dev/koduki/kucode/VsCodeExtensionAssetTest.kt`, `android/app/src/test/java/dev/koduki/kucode/SessionTelemetryManagerTest.kt` |
| **Wave 1** | **W3: ARM64 Runner, Bridge & R8 Verifier** | `complex` (`inherit`) | `scripts/ci-host-bridge.mjs`, `scripts/ci-arm64-runtime-e2e.sh`, `scripts/verify-r8-dex-symbols.mjs`, `scripts/aura-real-device-verify.sh`, `tests/aura-device-verify.test.cjs`, `tests/ci-tooling.test.cjs` |
| **Wave 2** | **W4: CI/CD Workflow Integration** | `complex` (`inherit`) | `.github/workflows/ci.yml` |

### Rollback Plan
- Revert the squash-merge commit on `main` (and delete GitHub Release / tag `v0.12.1` if rollback is required immediately after release).
- Zero persistent user-data (`runtime/rootfs`, `/root`, `/workspace`, `<filesDir>/diagnostics`, `<filesDir>/otlp-outbox`) schema changes are introduced.
