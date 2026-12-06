# Spec: XREAL AURA Real-Device Diagnostics Fixes (`v0.10.7`)

- **Slug**: `aura-selfhost-diagnostics-20261206`
- **Branch**: `fix/aura-selfhost-diagnostics-20261206`
- **Delivery Target**: `release-tag` (`v0.10.7`, `versionCode = 18`)
- **Source Diagnostics**: `/home/antigravity/kucode-aura-selfhost-diagnostics-20261206.zip` (`HEAD e5c566f`, KuCode `v0.10.6` on XREAL Android XR Puck `aarch64`)
- **Explicit Protected/Contract Unlocks Requested in S2 (`--allow-protected`)**:
  - `spec.md` (§5.3 alignment with `v0.10.6+` `files_app` install delegation)
  - `docs/adr/0012-aura-self-host-standard-linux.md` (Decision #7 alignment with `files_app` install delegation)
  - Note: `android/app/src/test/java/dev/koduki/kucode/oracle/SelfHostProotAndShellCleanupMediumOracleTest.kt` (`finally` cleanup lines 124, 193, 239) is updated strictly by `oracle-test-author` during `S3a_ORACLE_TEST_GEN` and committed **before** `state.mjs lock-oracle`.

---

## 1. Goals & Non-Goals

### Goals
1. Eliminate PRoot `--link2symlink` `DirectoryNotEmptyException` in `RuntimeFiles.deleteTreeNoFollowWithHook` when `.l2s.*` shadow files are unlinked before hard links or renamed mid-traversal (`BundledArchiveExtractionTest` real-device failure).
2. Fix `OpenVsCodeLauncher.sendPosixSignal` failing silently with `ENOENT` on Debian minimal rootfs lacking `procps` (`/bin/kill`, `/usr/bin/kill`), resolving all 5 Medium process-reaping/timeout failures (`OpenVsCodeLauncherTest`, `PosixShellExecutorTest`, `SelfHostProotAndShellCleanupMediumOracleTest`) and updating test `finally` cleanups.
3. Prevent `scripts/aura-real-device-verify.sh` from falsely recording `apk-verify: PASS` or offering stale `app-debug.apk` in `--interactive-install` when Gradle fails before `:app:assembleDebug` or sources are newer than the built APK.
4. Replace fixed 300s wall-clock `session/prompt` timeout in `kucode-tools/acp-client.js` with an activity-based idle timeout (paused during pending user permission prompts) plus a bounded absolute hard cap, exposed via restricted application setting `kucode.acp.promptIdleTimeoutMs`.
5. Isolate Node tests (`tests/kucode-acp.test.cjs`, `tests/kucode-extension.test.cjs`, `scripts/aura-real-device-verify.sh`, `scripts/aura-self-host-e2e.sh`) from live KuCode `KUCODE_ADMIN_PORT`, `KUCODE_ADMIN_TOKEN`, and `TRACEPARENT` so self-tests never pollute production Flight Recorder sessions.
6. Pre-check `python3 -c 'import venv, ensurepip'` in `scripts/aura-language-smoke.sh` so minimal Debian without `python3-venv` records `NOT RUN` instead of `FAIL`, and document `#26` ARM64 toolchain setup commands.
7. Align `spec.md` §5.3, `docs/adr/0012-aura-self-host-standard-linux.md`, and `docs/aura-self-host-acceptance.md` with `v0.10.6+` Android Files (`files_app`) install delegation (and add a status comment to GitHub Issue `#22` post-merge), while bumping KuCode to **`v0.10.7` (`versionCode = 18`)**.

### Non-Goals
- Do NOT modify `runtime-assets.lock.json`, `scripts/guards/**`, `.github/workflows/**`, `.githooks/**`, `proguard-rules.pro`, `network_security_config.xml`, or `kucode-android/`.
- Do NOT reintroduce `REQUEST_INSTALL_PACKAGES` or `java.lang.ProcessHandle` in `android/app/src/main/**/*.kt`.
- Do NOT claim physical XREAL AURA device pass based on x86_64 host/CI runs (`spec.md` §5.5).
- Do NOT close `#17`–`#27` automatically until physical XREAL AURA verification succeeds.

---

## 2. Normative Behavioral Contracts

### `AC-1` — PRoot `--link2symlink` Safe Tree Deletion (`RuntimeFiles.kt`)
- Preserve exact public/internal function signatures:
  - `internal fun deleteTreeNoFollow(root: Path)`
  - `internal fun deleteTreeNoFollow(root: File)`
  - `internal fun deleteTreeNoFollowWithHook(root: Path, onBeforeDelete: (Path) -> Unit = {})`
- Preserve strict `LinkOption.NOFOLLOW_LINKS` semantics (never traverse directory symlinks, unlink dangling symlinks safely) and `NoSuchFileException` tolerance.
- During `Files.walkFileTree` inside `deleteTreeNoFollowWithHook`:
  - In `visitFile`: defer entries whose `fileName` starts with `".l2s."` rather than unlinking them before sibling hard links in the same directory, allowing PRoot `--link2symlink` reference counting to decrement and reap shadow files automatically.
  - In `postVisitDirectory(dir, exc)`:
    - Immediately rethrow `exc` if `exc != null && exc !is NoSuchFileException`.
    - Before deleting `dir`, scan direct entries of `dir` via `Files.newDirectoryStream(dir)` (catching `NoSuchFileException` and unwrapping `DirectoryIteratorException` cause as `IOException` unless `cause is NoSuchFileException`), and for any remaining `.l2s.*` non-directory/symlink entry invoke `onBeforeDelete(entry)` + `Files.deleteIfExists(entry)` (checking `LinkOption.NOFOLLOW_LINKS`).
    - Attempt `onBeforeDelete(dir)` + `Files.deleteIfExists(dir)`.
    - If `Files.deleteIfExists(dir)` throws `DirectoryNotEmptyException`, re-verify `!Files.exists(dir, NOFOLLOW_LINKS)` / not symlink / is directory, and execute a bounded retry loop (max `MAX_L2S_RETRY = 8` passes):
      - Drain direct entries of `dir` (`DirectoryIteratorException` unwrapped unless `NoSuchFileException`).
      - If 0 entries remain and a subsequent delete still fails, or if ANY remaining entry does **not** start with `".l2s."` (e.g., genuine concurrent file recreation like `recreated.txt`), or if retry budget exhausts: rethrow `DirectoryNotEmptyException` immediately.
      - Otherwise delete the remaining `.l2s.*` non-directory entries (invoking `onBeforeDelete(entry)` first) and re-attempt `onBeforeDelete(dir)` + `Files.deleteIfExists(dir)`.
- **Edge Case Guarantee**: Invoking `onBeforeDelete(dir)` before each `Files.deleteIfExists(dir)` attempt ensures `SelfHostProotAndShellCleanupOracleTest.ac1_deleteTreeNoFollow_propagatesGenuineIoFailures` (which recreates `recreated.txt` inside `onBeforeDelete(raceSub)`) deterministically propagates `DirectoryNotEmptyException`.

### `AC-2` — External-`kill`-Independent POSIX Signaling (`OpenVsCodeLauncher.kt` & Test `finally`)
- Keep `internal fun sendPosixSignal(pid: Long, signalName: String): Boolean` signature unchanged so callable references (`::sendPosixSignal`) remain unambiguous; extract testable implementation `internal fun sendPosixSignalWithCandidates(pid: Long, signalName: String, killCandidates: List<String> = DEFAULT_KILL_CANDIDATES, shCandidates: List<String> = DEFAULT_SH_CANDIDATES, pathEnv: String? = System.getenv("PATH")): Boolean`.
- Maintain strict pure-JVM boundary in `OpenVsCodeLauncher.kt`: zero `java.lang.ProcessHandle`, zero `import android.*`, zero `android.system.Os.kill` reflection (which would silently no-op under `unitTests.isReturnDefaultValues = true`), zero new `@Suppress`.
- Input validation:
  - Reject `pid <= 1L` -> return `false`.
  - Normalize `signalName` (`trim().uppercase()`) against strict allowlist `setOf("TERM", "KILL", "INT", "HUP", "QUIT")`; reject all others -> return `false`.
- Binary resolution & fallback:
  1. Search `killCandidates` (`["/system/bin/kill", "/bin/kill", "/usr/bin/kill"]`) or executable `kill` on `pathEnv` (`PATH`, using `File.pathSeparator`). If found, spawn `[killBin, "-$normalizedSignal", pid.toString()]`. If external `kill` actually executes and exits non-zero (e.g., `ESRCH`), return `false` without fallback.
  2. Only if no external `kill` candidate exists or `ProcessBuilder.start()` throws `IOException` (`ENOENT`), search `shCandidates` (`["/bin/sh", "/system/bin/sh", "/usr/bin/sh"]`) or executable `sh` on `pathEnv`, and spawn:
     `[shBin, "-c", "kill -\"$1\" \"$2\"", "kucode-kill", normalizedSignal, pid.toString()]`.
     Positional arguments prevent shell injection and `kill -$sig $pid` is compatible with Debian `dash`, Android `mksh`, and `bash`.
  3. Preserve 2s wait timeout with `destroyForcibly()`, `Thread.interrupted()` save/clear/restore, and closing all 3 process streams in `finally`.
- Update `finally` cleanup in `OpenVsCodeLauncherTest.kt` (L444) and `SelfHostProotAndShellCleanupMediumOracleTest.kt` (L124, L193, L239) from raw `ProcessBuilder("kill", ...)` to `[sh, "-c", "kill -KILL \"$1\"", "kucode-kill", grandchildPid.toString()]` with bounded wait and stream closure.

### `AC-3` — Verification Script Stale-APK Truthfulness Guard (`scripts/aura-real-device-verify.sh`)
- Initialize `BUILD_GRADLE_FAILED=false` (and remove stale `$OUT_DIR/apk.sha256` before starting Phase 3f when `SKIP_GRADLE == false`).
- When `SKIP_GRADLE == false` and `gradle_rc != 0`:
  - Record `gradle-build-and-tests` as `FAIL`.
  - Set `BUILD_GRADLE_FAILED=true`.
  - Record `apk-verify` as `NOT RUN` with detail noting Gradle failed before `:app:assembleDebug` and refusing to verify stale `app-debug.apk`. Do NOT run `sha256sum`, `zipalign`, or `apksigner`, and do NOT write `$OUT_DIR/apk.sha256`.
- When `SKIP_GRADLE == false` and `gradle_rc == 0`: keep existing `apk-verify` behavior (`zipalign` + `apksigner`, marking `NOT RUN` if either tool is missing).
- When `SKIP_GRADLE == true`: keep `gradle-build-and-tests` and `apk-verify` as `NOT RUN`.
- In Phase 4 (`bridge-install-launch` when `--interactive-install` is enabled):
  - Refuse (`NOT RUN`) if `BUILD_GRADLE_FAILED == true`, OR if `$OUT_DIR/results.jsonl` records `gradle-build-and-tests` `FAIL` without a subsequent `PASS`, OR if `$OUT_DIR/apk.sha256` exists and does not match the current SHA-256 of `$BUILT_APK`.
  - When `KUCODE_VERIFY_APK` is **unset** (default workspace APK path) and `--interactive-install` runs standalone (`--phase bridge`), verify `$BUILT_APK` is not older (`-newer`) than modified sources under `android/app/src/main` (excluding `assets/runtime/`) or `android/app/build.gradle.kts`; if older, refuse with `NOT RUN` directing the user to re-run `--phase build`.

### `AC-4` — ACP `session/prompt` Activity-Based Idle Timeout + Hard Cap (`kucode-tools/`)
- **`package.json`**: Add `kucode.acp.promptIdleTimeoutMs` with `"type": "number"`, `"scope": "application"`, `"restricted": true`, `"default": 300000`, `"minimum": 10000`, `"maximum": 1800000`. Existing `kucode.acp.{defaultAgent,permissionMode,agents}` MUST remain `"scope": "application"` and `"restricted": true`.
- **`acp-webview.js`**:
  - Read `acp.promptIdleTimeoutMs` strictly via `getApplicationSetting(cfg, 'acp.promptIdleTimeoutMs', 300000)` (never workspace/folder overrides). Normalize valid finite numbers to clamped integer bounds `[10000, 1800000]` (invalid/non-finite/non-positive falls back to `300000`).
  - Pass `promptIdleTimeoutMs` and `promptMaxTimeoutMs` (`1800000`, overridable in `AcpChatViewProvider` constructor `options` for tests) to `AcpSessionClient`.
  - Ensure `_sendPrompt` failure/timeout cleans up any orphaned WebView permission prompts (`this._cancelAllPendingPermissions()`).
- **`acp-client.js`**:
  - Define & export `DEFAULT_PROMPT_IDLE_TIMEOUT_MS = 300_000` and `DEFAULT_PROMPT_MAX_TIMEOUT_MS = 1_800_000`.
  - Constructor accepts `options.promptIdleTimeoutMs` (fallback `options.requestTimeoutMs || DEFAULT_PROMPT_IDLE_TIMEOUT_MS`) and `options.promptMaxTimeoutMs` (fallback `DEFAULT_PROMPT_MAX_TIMEOUT_MS`), allowing sub-second positive durations in tests.
  - Non-prompt RPCs (`initialize`, `session/new`, `session/load`, `session/list`, `authenticate`, `session/set_mode`, `session/set_config_option`) retain fixed wall-clock timers.
  - `session/prompt` uses two independent timers:
    1. **Idle timer (`promptIdleTimeoutMs`)**: reset via `_touchPromptActivity()` on matching-session `session/update` notifications (and non-notification activity during turn), agent stderr chunks (non-empty), agent-initiated requests (`session/request_permission`, `fs/*`, `terminal/*` arrival + response write), and terminal `stdout`/`stderr` output & exit/error events.
    2. **Absolute hard cap timer (`promptMaxTimeoutMs`)**: never reset by activity; prevents runaway infinite hangs.
  - **Permission Prompt Wait Pause**: track active `session/request_permission` waits in a per-connection Set (`_activePermissionWaits`, cleared on disconnect/exit). While `_activePermissionWaits.size > 0`, pause/clear `idleTimer` so user approval delays > `promptIdleTimeoutMs` do not abort the turn; when the last permission resolves and its response is written, re-arm a fresh `idleTimer` (hard cap `maxTimer` remains active).
  - On either idle or hard-cap expiration: send best-effort `this.cancel()` (`session/cancel`) inside `try/catch`, clean up timers, and reject with an explicit timeout error (`idle` vs `max`).
  - On response, `_writeJson` error, `disconnect()`, or process exit/error: clear BOTH idle & hard-cap timers AND the 1500ms kill timer in `disconnect()`, ensuring zero dangling Node event-loop handles.

### `AC-5` — Self-Host Test Telemetry Isolation (`scripts/` & `tests/`)
- `scripts/aura-real-device-verify.sh` (Phase 3b `oracles-node` and Phase 3e `node-tests`) and `scripts/aura-self-host-e2e.sh` execute Node test commands under `env -u KUCODE_ADMIN_PORT -u KUCODE_ADMIN_TOKEN -u TRACEPARENT`.
- `tests/kucode-acp.test.cjs` and `tests/kucode-extension.test.cjs` delete `KUCODE_ADMIN_PORT`, `KUCODE_ADMIN_TOKEN`, and `TRACEPARENT` at module load AND in `test.beforeEach` (and restore cleanly in tests that intentionally spin up local loopback mock servers).
- Result: Running `tests/*.test.cjs`, `run-oracle-tests.mjs`, or `aura-real-device-verify.sh` with inherited live `KUCODE_ADMIN_PORT` / `KUCODE_ADMIN_TOKEN` / `TRACEPARENT` sends **zero** HTTP requests to the live host port.

### `AC-6` — Language Smoke `python3-venv` Pre-Check & `#26` Toolchain Docs
- `scripts/aura-language-smoke.sh`: before invoking `python3 -m venv`, verify `python3` exists AND `python3 -c 'import venv, ensurepip'` exits 0. If `venv`/`ensurepip` is missing on Debian minimal, record `python\tNOT RUN\t0` in `results.tsv`, write an actionable `missing python3-venv / ensurepip (apt-get install -y python3-venv)` note to `$out/python.log`, and set `failed=1`.
- Document `#26` ARM64 toolchain installation commands (`apt-get install` / `npm install -g typescript` / `mise`) in `docs/aura-self-host-acceptance.md` and `.agents/skills/aura-device-verify/SKILL.md`.

### `AC-7` — `v0.10.6` `files_app` Alignment & `v0.10.7` (`versionCode = 18`) Parity
- Update `spec.md` §5.3, `docs/adr/0012-aura-self-host-standard-linux.md` (Decision #7), and `docs/aura-self-host-acceptance.md` to accurately reflect `v0.10.6+` `KuCodeDocumentsProvider` + `Intent.ACTION_VIEW` Files-app handoff (`installMode: "files_app"`, `state: "manual_install_required"`, no `REQUEST_INSTALL_PACKAGES`) while preserving APK path/signature/target validation, Stable refusal (`dev.koduki.kucode`), foreground launch, `FileProvider` diagnostic sharing, `**Status: NOT RUN on XREAL AURA.**`, Debian 12 findings, and `| NOT RUN |` Manual gates table.
- Bump version across all 6 production targets to **`0.10.7`** / **`versionCode = 18`** (`RUNTIME_VERSION = "0.10.7-debian12-openvscode-1.109.5"`) and update unit assertions in `PosixRuntimeConfigTest.kt`, `VsCodeExtensionAssetTest.kt`, and `tests/kucode-extension.test.cjs` (keeping `'0.10.3'` prompt compatibility test untouched).
- Oracle tests enforce lower-bound semver (`>= 0.10.7`, `versionCode >= 18`) + dynamic cross-file parity (`no-hardcoded-exact-oracle-version` Guard B compliant).
- Post-merge: post a status comment to GitHub Issue `#22` noting `v0.10.6` `files_app` spec alignment (do NOT close `#22` without physical AURA evidence).

### `AC-8` — Physical XREAL AURA Real-Device Acceptance Gate (`NOT RUN`)
- Recorded strictly as `NOT RUN` per `spec.md` §5.5 until re-run on physical XREAL AURA hardware after `v0.10.7` release.

---

## 3. Disjoint Wave 1 / Wave 2 Ownership Plan

- **Wave 1 (3 Parallel Workers)**:
  - **Worker 1 (`complex` / `inherit`)**: `android/app/src/main/java/dev/koduki/kucode/RuntimeFiles.kt`, `android/app/src/main/java/dev/koduki/kucode/OpenVsCodeLauncher.kt`, `android/app/src/test/java/dev/koduki/kucode/RuntimeFilesTest.kt`, `android/app/src/test/java/dev/koduki/kucode/OpenVsCodeLauncherTest.kt`
  - **Worker 2 (`complex` / `inherit`)**: `android/app/src/main/assets/kucode-tools/acp-client.js`, `android/app/src/main/assets/kucode-tools/acp-webview.js`, `android/app/src/main/assets/kucode-tools/package.json`, `android/app/src/main/assets/kucode-tools/extension.js`, `tests/kucode-acp.test.cjs`, `tests/kucode-extension.test.cjs`
  - **Worker 3 (`standard` / `flash`)**: `scripts/aura-real-device-verify.sh`, `scripts/aura-self-host-e2e.sh`, `scripts/aura-language-smoke.sh`, `tests/aura-device-verify.test.cjs`, `docs/aura-self-host-acceptance.md`, `.agents/skills/aura-device-verify/SKILL.md`, `spec.md`, `docs/adr/0012-aura-self-host-standard-linux.md`
- **Wave 2 (1 Sequential Worker, `standard` / `flash`)**:
  - `android/app/build.gradle.kts`, `android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt`, `android/app/src/test/java/dev/koduki/kucode/PosixRuntimeConfigTest.kt`, `android/app/src/test/java/dev/koduki/kucode/VsCodeExtensionAssetTest.kt`

---

## 4. Clean-Room Oracle Test Targets (`S3a_ORACLE_TEST_GEN`)
- `android/app/src/test/java/dev/koduki/kucode/oracle/AuraSelfhostDiagnosticsOracleTest.kt` (new)
- `android/app/src/test/java/dev/koduki/kucode/oracle/AuraSelfhostDiagnosticsMediumOracleTest.kt` (new, `@Category(MediumTest::class)`)
- `android/app/src/test/java/dev/koduki/kucode/oracle/SelfHostProotAndShellCleanupMediumOracleTest.kt` (`finally` cleanup L124/L193/L239, committed before `lock-oracle`)
- `tests/oracle/aura-selfhost-diagnostics-20261206.oracle.test.cjs` (new)

---

## 5. Rollback Plan
- Revert the squash merge commit on `main` (and delete GitHub tag/release `v0.10.7` if not yet distributed).
- Persistent user state (`runtime/rootfs`, `/root`, `/workspace`, SDK caches) is untouched by APK upgrades or reverts.
