# Feature Contract: Self-Host PRoot & Shell Cleanup + KuCode `v0.10.5`

- **Slug**: `self-host-proot-and-shell-cleanup`
- **Target Version**: `0.10.5` (`versionCode = 16`, `RUNTIME_VERSION = "0.10.5-debian12-openvscode-1.109.5"`)
- **Delivery Target**: `release-tag` (`v0.10.5` annotated tag + GitHub Release after squash merge to `main`)
- **Status**: `S2_CONTRACT_LOCK` (awaiting human approval before `S3a_ORACLE_TEST_GEN`)

---

## 1. Overview, Context & Goals

Real-device self-host build diagnostics from XREAL AURA (`v0.10.3`, `commit 750b1c2`, bundled diagnostic report) surfaced four concrete reliability, developer-ergonomics, build-hygiene, and release-parity issues:

1. **PRoot `--link2symlink` Deletion Crash (`RuntimeFiles.kt`)**:
   - `BundledArchiveExtractionTest` failed on-device in `finally { deleteTreeNoFollow(root) }` with `java.nio.file.NoSuchFileException` when deleting `.l2s.<name>.<count>` shadow files under PRoot `--link2symlink`. Unlinking symlinks decrements PRoot's hardlink/shadow reference count to `0` and immediately removes `.l2s.*` while still buffered in `DirectoryStream`, causing `Files.walkFileTree` + `Files.delete` to abort cleanup.
2. **Grandchild Hang on Timeout & Cancellation (`OpenVsCodeLauncher.kt` & `PosixShellExecutor.kt`)**:
   - `PosixShellExecutorTest.execute_capturesOutputExitCodeTimeoutAndPropagatesCancellation` took `60.092s` (`30s + 30s`) because `sh -c "sleep 30"` leaves grandchild `sleep 30` alive holding stdout/stderr pipes open when `terminateServer(process)` only signals direct child `sh`, and `PosixShellExecutor.execute()` blocks inside `coroutineScope` waiting on `readerJob`'s `BufferedReader.read()` before reaching outer `catch (CancellationException)` or completing timeout cleanup.
3. **Self-Host SDK Ergonomics, Build Warnings & AURA Toolchain Documentation**:
   - `kucode sdk doctor` reports `javaHome: "unknown"` when `JAVA_HOME` is unset in non-login shells even when `java`/`javac` exist.
   - `PosixRuntimeConfig.buildDefaultBashrc()` does not source `/etc/profile.d/kucode-env.sh`, leaving non-login interactive `bash` shells without `ANDROID_HOME`, `JAVA_HOME`, or user/SDK-first `PATH` ordering.
   - `AndroidManifest.xml` specifies redundant `android:extractNativeLibs="true"` alongside `useLegacyPackaging = true` in `build.gradle.kts`, triggering an AGP 8.9.1 warning.
   - `RuntimeInstallerTest.kt` contains 5 nullable `File?` `parentFile.mkdirs()` warnings.
   - `docs/android-arm64-probe.md` and `docs/aura-self-host-acceptance.md` need concise records of verified Debian 12 (`glibc 2.36`) XREAL AURA toolchain findings while keeping unexecuted device/manual gates strictly `NOT RUN`.
4. **Release `v0.10.5` (`versionCode = 16`) & Historical Oracle Parity Fix**:
   - Bump all 6 production version locations and related unit tests to `0.10.5` / `versionCode = 16`.
   - Relax hardcoded `0.10.4` / `15` assertions in `tests/oracle/xr-diagnostics-improvements.oracle.test.cjs` (lines 1812–1847) to `>= 0.10.4` (`versionCode >= 15`) with dynamic 6-file cross-parity (matching `acp-copilot-ux.oracle.test.cjs` and `agy-installer-fix.oracle.test.cjs`).

---

## 2. Non-Goals & Constraints

- **Protected / Supply-Chain Files Untouched**: No edits to `runtime-assets.lock.json`, `scripts/build-proot-android.sh`, `scripts/fetch-runtime-assets.sh`, `.github/workflows/**`, `.githooks/**`, `scripts/guards/**`, `.agents/**`, `LICENSE`, `THIRD_PARTY_NOTICES.md`, or `LICENSES/**`.
- **Module & Security Boundaries Preserved**:
  - Zero cross-references between `kucode-android` and `kucode-tools`.
  - Keep `security.workspace.trust.enabled: true` and `kucode.acp.*` application-scoped (`restricted: true`).
  - Preserve `NOFOLLOW_LINKS`, path confinement, and `LogRedactor`.
  - Preserve `targetSdk = 35`, `abiFilters += listOf("arm64-v8a")`, `useLegacyPackaging = true`, and `noCompress += listOf("tgz", "tar", "xz")` in `android/app/build.gradle.kts`.
- **Android Compatibility & Suppress Policy**:
  - **NO** direct references to `java.lang.ProcessHandle` (must compile and run cleanly on Android API 34+ pure JVM).
  - **NO** `android.*` imports added to pure-JVM classes (`RuntimeFiles.kt`, `OpenVsCodeLauncher.kt`, `PosixShellExecutor.kt`, `PosixRuntimeConfig.kt`).
  - **ZERO** new `@Suppress` or `@SuppressLint` annotations (`repo-guards.mjs` Guard 3).
- **Truthfulness Invariant (`spec.md` §5.5)**:
  - Host JVM/Node tests and Linux CI do **not** establish XREAL AURA physical-device compatibility. Physical install/launch and manual AURA gates MUST remain recorded as `NOT RUN` (`AC-7`).
- **`scopeLimits` Check**:
  - Estimated production diff is ~260–380 lines (~10–13% of `recommendedMaxProductionLines: 3000`). A single cohesive PR is appropriate; no vertical split required.

---

## 3. Normative Public & Internal Contracts

### Area 1 — `RuntimeFiles.kt` (`deleteTreeNoFollow` / `deleteTreeNoFollowWithHook`) [`AC-1`]

Production recursive-delete audit confirms `RuntimeFiles.kt` `deleteTreeNoFollow` is the **only** recursive delete helper in production code (used by `AndroidHostBridge`, `CaTrustSync`, `RuntimeInstaller`, `SessionLogStore`, `VsCodeExtensionAsset`, and `WorkspaceDocumentStore`).

- **Required Signatures**:
  - `internal fun deleteTreeNoFollow(root: Path)` *(preserved 1-arg signature)*
  - `internal fun deleteTreeNoFollow(root: File)` *(preserved 1-arg signature)*
  - `internal fun deleteTreeNoFollowWithHook(root: Path, onBeforeDelete: (Path) -> Unit = {})` *(distinct helper name to avoid Kotlin `::deleteTreeNoFollow` callable-reference overload ambiguity)*
- **Behavioral Contract**:
  1. If `!Files.exists(root, LinkOption.NOFOLLOW_LINKS)`, return immediately without error.
  2. If `Files.isSymbolicLink(root) || !Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)`, invoke `onBeforeDelete(root)`, call `Files.deleteIfExists(root)`, and return.
  3. Otherwise traverse `root` using `Files.walkFileTree(root, visitor)` (2-arg overload => `EnumSet.noneOf(FileVisitOption::class.java)` => strict `NOFOLLOW_LINKS`, never following directory symlinks and never failing on dangling symlinks):
     - `visitFile(file: Path, attrs: BasicFileAttributes)`: invoke `onBeforeDelete(file)`, call `Files.deleteIfExists(file)`, return `FileVisitResult.CONTINUE`.
     - `visitFileFailed(file: Path, exc: IOException)`: if `exc is NoSuchFileException`, return `FileVisitResult.CONTINUE`; otherwise rethrow `exc`.
     - `postVisitDirectory(dir: Path, exc: IOException?)`: if `exc != null && exc !is NoSuchFileException`, throw `exc`; invoke `onBeforeDelete(dir)`; call `Files.deleteIfExists(dir)`; return `FileVisitResult.CONTINUE`.
  4. Genuine I/O failures (e.g., `AccessDeniedException`, `DirectoryNotEmptyException`, or other non-`NoSuchFileException` `IOException`s) MUST NOT be swallowed and MUST propagate.

---

### Area 2 — `OpenVsCodeLauncher.kt` & `PosixShellExecutor.kt` [`AC-2`, `AC-3`]

#### 2.1 Pure-JVM `/proc/<pid>/stat` Process-Tree Reaping (`OpenVsCodeLauncher.kt`)

- **Required Internal Data Types & Functions**:
  - `internal data class ProcStatInfo(val pid: Long, val ppid: Long, val state: Char, val startTimeTicks: Long)`
  - `internal data class ProcTarget(val pid: Long, val startTimeTicks: Long)`
  - `internal fun parseProcStatLine(statText: String, expectedPid: Long? = null): ProcStatInfo?`
    - Parses Linux `/proc/<pid>/stat` line `<pid> (<comm>) <state> <ppid> ... <starttime>`.
    - Locates `openIdx = statText.indexOf('(')` and `closeIdx = statText.lastIndexOf(')')` (safely handling whitespace and nested `)` inside `comm`). Returns `null` if malformed or `openIdx <= 0 || closeIdx <= openIdx`.
    - Parses `pid` before `(`, returns `null` if invalid or if `expectedPid != null && pid != expectedPid`.
    - Splits the substring after `)` on whitespace; requires more than 19 tokens (`tokens.size > 19`).
    - Extracts `state = tokens[0].firstOrNull()` (returns `null` if missing), `ppid = tokens[1].toLongOrNull()`, `startTimeTicks = tokens[19].toLongOrNull()` (Field 22 of `/proc/<pid>/stat`). Returns `null` if any numeric parse fails.
  - `internal fun readSelfPid(procDir: File = File("/proc")): Long?`
    - Resolves canonical target name of `File(procDir, "self")` (falling back to parsing `File(procDir, "self/stat")` field 1) as a positive `Long`, or `null` if unavailable.
  - `internal fun readProcStatSnapshot(procDir: File = File("/proc")): Map<Long, ProcStatInfo>`
    - Scans numeric subdirectories `<pid>` in `procDir`, parses `<pid>/stat` with `expectedPid = pid`, and **skips dead/zombie entries (`state == 'Z' || state == 'X'`)** so zombie processes neither look live nor stall grace waits.
  - `internal fun collectDescendantTargets(rootPid: Long, nodes: Map<Long, ProcStatInfo>, hostPid: Long?): List<ProcTarget>`
    - Returns `emptyList()` immediately if `rootPid <= 1L || (hostPid != null && rootPid == hostPid) || rootPid !in nodes`.
    - Walks `ppid -> children` using cycle-safe BFS (`visited` set) starting from `rootPid`.
    - Returns descendant `ProcTarget(pid, startTimeTicks)` entries excluding `rootPid`, any `pid <= 1L`, and any `pid == hostPid`.
  - `internal fun terminateProcessTree(process: Process, procDir: File = File("/proc"), sendSignal: (Long, String) -> Boolean = ::sendPosixSignal, hostPid: Long? = readSelfPid(procDir), graceTimeoutMs: Long = 750L, forceTimeoutMs: Long = 750L)`
    - **Step 1 (Pre-kill Snapshot)**: Extract `rootPid = extractProcessPid(process)`. Before calling `process.destroy()`, capture `initialNodes = readProcStatSnapshot(procDir)` (skipping if `rootPid == null || rootPid <= 1L || rootPid == hostPid`), record `rootStartTime = initialNodes[rootPid]?.startTimeTicks`, and collect `initialTargets = collectDescendantTargets(rootPid, initialNodes, hostPid)`.
    - **Step 2 (TERM Phase)**: Call `process.destroy()`. Then, for each `target` in `initialTargets`, re-read `<procDir>/<target.pid>/stat`, verify `pid > 1L`, `pid != hostPid`, live (`state != 'Z' && state != 'X'`), and `info.startTimeTicks == target.startTimeTicks` (PID-reuse protection), and only if all hold call `sendSignal(target.pid, "TERM")`.
    - **Step 3 (Grace Wait)**: Poll up to `graceTimeoutMs` (25ms intervals; preserve and restore thread interrupt flag safely across `Thread.sleep` so an interrupted caller still finishes reaping) until `!process.isAlive` and no snapshotted target remains live in `procDir` with matching `startTimeTicks`.
    - **Step 4 (Re-snapshot + KILL Phase)**: If `process.isAlive` or any snapshotted target remains live with matching `startTimeTicks`:
      - Re-snapshot `procDir` (`resnap`).
      - Merge surviving verified `initialTargets` (catches grandchildren reparented to PID 1 when their parent died during TERM) with newly discovered descendants under any surviving verified target — including `rootPid` ONLY if `resnap[rootPid]?.startTimeTicks == rootStartTime` (and `rootPid > 1L && rootPid != hostPid`).
      - Call `process.destroyForcibly()`.
      - For each target in the merged KILL list, re-verify `<procDir>/<pid>/stat` (`pid > 1L`, `pid != hostPid`, live, and `startTimeTicks` matches) right before calling `sendSignal(target.pid, "KILL")`.
      - Poll up to `forceTimeoutMs` until `!process.isAlive` and targets exit or timeout elapses.
  - `internal fun terminateServer(process: Process)`
    - Preserves exact 1-argument signature, delegating to `terminateProcessTree(process)`.
  - `reclaimOrphanServerIfNeeded(...)`:
    - Keeps targeting focused on the verified `recordedPid` (so synthetic/non-live-`/proc` unit tests and PRoot `--kill-on-exit` stay intact), adding an explicit `recordedPid == readSelfPid()` check alongside `recordedPid <= 1L`.

#### 2.2 `PosixShellExecutor.execute(...)` Lock/Lifecycle & Non-Deadlock [`AC-3`]

- **Independent Reader Scope (Eliminating `coroutineScope` Join Deadlock)**:
  - Launch the `BufferedReader` draining job (`readerJob`) on an independent `CoroutineScope(SupervisorJob() + Dispatchers.IO)` held in `PosixShellExecutor.companion`, **never** inside `coroutineScope { ... }`, so a blocked `BufferedReader.read()` (from orphaned grandchild FDs or mock `InputStream`s ignoring `close()`) cannot block timeout returns or coroutine cancellation.
- **Lock Ordering (Zero Nested Locks / Zero I/O Under Lock)**:
  - `mountDirLock`: guards `ensureMountDirs(paths)` before starting the child process.
  - `outputLock`: strict leaf lock guarding reads and mutations on `output: StringBuilder` and `truncated: Boolean` (fixing concurrent read/write races between `readerJob` and timeout/completion snapshots without performing any I/O while held).
- **Lifecycle Behavior**:
  1. Close child `started.outputStream` immediately after spawn.
  2. Poll `started.waitFor(waitMs, TimeUnit.MILLISECONDS)` where `waitMs = remainingMs.coerceIn(1L, 50L)`, calling `currentCoroutineContext().ensureActive()` before each check.
  3. **On Timeout (`!finished`)**:
     - Call `terminateServer(started)`.
     - Close `started.inputStream` (`runCatching`).
     - Wait briefly (`withTimeoutOrNull(300L) { readerJob.join() }`) and then `readerJob.cancel()`.
     - Snapshot `output` / `truncated` under `outputLock` and return `CommandResult(exitCode = 124, output = body + "\n[Timed out after ${timeoutSeconds}s]")`.
  4. **On Normal Completion (`finished`)**:
     - Wait `withTimeoutOrNull(2_000L) { readerJob.join() }`.
     - If `!readerJob.isCompleted`, close `started.inputStream` and `readerJob.cancel()`.
     - Return `CommandResult(started.exitValue(), snapshotOutput())`.
  5. **On `CancellationException`**:
     - Never swallowed; immediately invoke `runCatching { terminateServer(it) }`, `runCatching { it.inputStream.close() }`, `readerJob?.cancel()`, and rethrow `cancel`.
  6. **Cap & Liveness Guarantees**:
     - `maxOutputChars` cap + `"\n...[output truncated at $maxOutputChars chars]"` notice preserved while draining excess bytes.
     - Real `sh -c "sleep 30"` with `timeoutSeconds = 1` finishes in `< 3s` with both `sh` and `sleep 30` terminated.
     - Coroutine cancellation of `sh -c "sleep 30"` finishes in `< 3s`, propagates `CancellationException`, and terminates both `sh` and `sleep 30`.
     - A mock `Process` whose `InputStream.read()` blocks even after `close()` still completes timeout (returning `124`) and propagates `CancellationException` in `< 3s` without deadlocking.

---

### Area 3 — Self-Host SDK Ergonomics, Manifest/Test Warnings & AURA Docs [`AC-4`, `AC-5`]

#### 3.1 `kucode-cli.cjs` `resolveJavaHome` & `sdk doctor` [`AC-4`]

- Export `resolveJavaHome(tools = {}, env = process.env, options = {})` from `android/app/src/main/assets/kucode-cli.cjs` (`module.exports.resolveJavaHome = resolveJavaHome`):
  1. If `env?.JAVA_HOME` is a non-empty string after `.trim()`, return the trimmed value.
  2. Probe candidate tools in order: `tools?.javac?.real`, then `tools?.java?.real`.
     - If `real` is an absolute string and `path.basename(path.dirname(real)) === 'bin'`, compute `jdk = path.dirname(path.dirname(real))`.
     - If `jdk && jdk !== '/'` and `fs.statSync(path.join(jdk, 'release')).isFile()`, return `jdk`.
  3. Probe `defaultJavaHome = options?.defaultJavaHome || '/usr/lib/jvm/default-java'`:
     - If `fs.statSync(path.join(defaultJavaHome, 'release')).isFile()` AND `fs.statSync(path.join(defaultJavaHome, 'bin', 'java')).isFile()` + `fs.accessSync(..., fs.constants.X_OK)`, return `defaultJavaHome`.
  4. Otherwise return `'unknown'`.
- Wire `main(['sdk', 'doctor'])` to set `javaHome: resolveJavaHome(tools, process.env)` (no project-local files executed).

#### 3.2 `PosixRuntimeConfig.buildDefaultBashrc()` & Manifest/Test/Docs Cleanup [`AC-5`]

- **`PosixRuntimeConfig.buildDefaultBashrc()`**:
  - Sources `/etc/profile.d/kucode-env.sh` when readable:
    ```sh
    if [ -r /etc/profile.d/kucode-env.sh ]; then
      . /etc/profile.d/kucode-env.sh
    fi
    ```
    **before** the existing `$HOME/.local/bin` fallback guard so non-login interactive `bash` shells on fresh/reset `/root` inherit `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `XDG_*`, `JAVA_HOME`, and user/SDK-first `PATH` ordering (`~/.local/bin`, `mise/shims`, `.cargo/bin`, `cmdline-tools/latest/bin`, `platform-tools` before `/usr/local/bin` and `/usr/bin`).
  - Must pass `bash -n` syntax validation, must never overwrite existing user `~/.bashrc` (`RuntimeInstaller` only writes when missing), and must never execute project-local scripts.
- **`android/app/src/main/AndroidManifest.xml`**:
  - Remove redundant `android:extractNativeLibs="true"` attribute from `<application>`.
  - `android/app/build.gradle.kts` retains `packaging { jniLibs { useLegacyPackaging = true } }`, `targetSdk = 35`, `abiFilters += listOf("arm64-v8a")`, and `noCompress += listOf("tgz", "tar", "xz")` (satisfying Guard 7 `android-build-invariants`).
- **`android/app/src/test/java/dev/koduki/kucode/RuntimeInstallerTest.kt`**:
  - Replace the 5 nullable `File?` calls `parentFile.mkdirs()` (lines 34, 37, 38, 66, 68) with safe calls `parentFile?.mkdirs()` (zero Kotlin nullable-receiver compiler warnings).
- **`docs/android-arm64-probe.md` & `docs/aura-self-host-acceptance.md`**:
  - Record verified Debian 12 (`glibc 2.36`) XREAL AURA toolchain findings concisely:
    - `cmdline-tools;24.0` invokes an embedded `x86_64` `android` binary (exit `127` / Exec format error on ARM64); verified working replacement is Java-based `cmdline-tools;19.0`.
    - Google Android CLI (`linux_arm64`) requires `GLIBC_2.38`, failing on Debian 12's `glibc 2.36`.
    - Google Maven `aapt2:8.9.1` lacks a `linux_arm64` artifact (`404`), and `aapt2:9.5.3` requires its sibling `lib64/libc_musl.so`, whereas static `aarch64` `aapt2`/`zipalign` (`lzhiyong/android-sdk-tools` `37.0.0`, ELF `AArch64`) passed `:app:assembleDebug` and `zipalign -c -P 16 4` verification on-device.
  - Strictly preserve `NOT RUN` status on all physical `kucode android install`/`launch` and Manual Gates rows per `spec.md` §5.5.

---

### Area 4 — Release Version `v0.10.5` (`versionCode = 16`) & Historical Oracle Relaxation [`AC-6`]

- **6 Production Files Updated in Exact Parity**:
  1. `android/app/build.gradle.kts`: `versionCode = 16`, `versionName = "0.10.5"`
  2. `android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt`: `const val RUNTIME_VERSION = "0.10.5-debian12-openvscode-1.109.5"`
  3. `android/app/src/main/assets/kucode-tools/package.json`: `"version": "0.10.5"`
  4. `android/app/src/main/assets/kucode-tools/extension.js`: `EXTENSION_VERSION = '0.10.5'` and `extensionVersion: '0.10.5'`
  5. `android/app/src/main/assets/kucode-tools/acp-webview.js`: `|| '0.10.5'`
  6. `android/app/src/main/assets/kucode-tools/acp-client.js`: `|| '0.10.5'`
- **Existing Non-Oracle Tests Updated**:
  - `android/app/src/test/java/dev/koduki/kucode/PosixRuntimeConfigTest.kt`
  - `android/app/src/test/java/dev/koduki/kucode/VsCodeExtensionAssetTest.kt`
  - `tests/kucode-extension.test.cjs`
- **Clean-Room Version Oracle Contract (`[AC-6]`)**:
  - `tests/oracle/self-host-proot-and-shell-cleanup.oracle.test.cjs` asserts `versionCode >= 16`, `versionName >= 0.10.5`, and exact dynamic cross-file parity across all 6 production files above (so future releases remain forward-compatible).
- **Explicit S2 Approval for Historical Oracle Relaxation (`S3a`)**:
  - `tests/oracle/xr-diagnostics-improvements.oracle.test.cjs` lines `1812–1847` (`[AC-11]`) currently hardcode exact equality on `0.10.4` / `versionCode = 15`.
  - Under explicit S2 human approval, during `S3a_ORACLE_TEST_GEN`, `oracle-test-author` relaxes lines `1812–1847` to `versionCode >= 15`, `versionName >= 0.10.4` with dynamic cross-file parity across all 6 production files (matching `acp-copilot-ux.oracle.test.cjs` and `agy-installer-fix.oracle.test.cjs`).
  - All S3a oracle edits (new oracle files + `xr-diagnostics-improvements.oracle.test.cjs` relaxation) are committed **before** running `state.mjs lock-oracle`, keeping `allowedProtectedPaths = []` so both `PreToolUse` (`guard-boundaries.mjs`) and `.githooks/pre-commit` (`check-staged-boundaries.mjs`) enforce hard oracle locks throughout `S3b` and `S5`.

---

## 4. Clean-Room Oracle Targets (`S3a_ORACLE_TEST_GEN`)

1. `android/app/src/test/java/dev/koduki/kucode/oracle/SelfHostProotAndShellCleanupOracleTest.kt` — `AC-1`, `AC-2`, `AC-3` (mock stream non-deadlock), `AC-5` (`buildDefaultBashrc`)
2. `android/app/src/test/java/dev/koduki/kucode/oracle/SelfHostProotAndShellCleanupMediumOracleTest.kt` — `AC-3` (`@Category(MediumTest::class)` real OS subprocess tree timeout/cancel/cap in `< 3s`)
3. `tests/oracle/self-host-proot-and-shell-cleanup.oracle.test.cjs` — `AC-4`, `AC-5` (`bash -n`, manifest, docs), `AC-6` (`v0.10.5` / `versionCode >= 16` parity across all 6 files)
4. `tests/oracle/xr-diagnostics-improvements.oracle.test.cjs` *(lines `1812–1847` only, S2-approved relaxation to `>= 0.10.4` + dynamic parity before `lock-oracle`)*

---

## 5. Layer / Wave Ownership Plan (`S3b_IMPL_WORKFLOW`)

### Wave 1 — Up to 3 Parallel Workers (Strictly Disjoint `owned_files`)

| Worker | Tier (`Model`) | Owned Files | Scope |
| --- | --- | --- | --- |
| **Worker 1** | `complex` (`inherit`) | `android/app/src/main/java/dev/koduki/kucode/RuntimeFiles.kt`, `android/app/src/main/java/dev/koduki/kucode/OpenVsCodeLauncher.kt`, `android/app/src/main/java/dev/koduki/kucode/PosixShellExecutor.kt`, `android/app/src/test/java/dev/koduki/kucode/RuntimeFilesTest.kt`, `android/app/src/test/java/dev/koduki/kucode/OpenVsCodeLauncherTest.kt`, `android/app/src/test/java/dev/koduki/kucode/PosixShellExecutorTest.kt` | Area 1 (`deleteTreeNoFollow` / `NoSuchFileException` + hook) & Area 2 (`/proc` process-tree reaping, `PosixShellExecutor` non-blocking timeout/cancel & leaf lock) |
| **Worker 2** | `standard` (`flash`) | `android/app/src/main/assets/kucode-cli.cjs`, `android/app/src/main/assets/kucode-tools/package.json`, `android/app/src/main/assets/kucode-tools/extension.js`, `android/app/src/main/assets/kucode-tools/acp-webview.js`, `android/app/src/main/assets/kucode-tools/acp-client.js`, `tests/kucode-android.test.cjs`, `tests/kucode-extension.test.cjs` | Area 3 (`resolveJavaHome` + `sdk doctor`) & Area 4 (JS/tools `0.10.5` version bump + Node tests) |
| **Worker 3** | `standard` (`flash`) | `android/app/src/main/AndroidManifest.xml`, `android/app/src/test/java/dev/koduki/kucode/RuntimeInstallerTest.kt`, `docs/android-arm64-probe.md`, `docs/aura-self-host-acceptance.md` | Area 3 (remove redundant `extractNativeLibs`, fix 5 nullable `parentFile?.mkdirs()` warnings, record Debian 12 AURA findings keeping manual gates `NOT RUN`) |

### Wave 2 — Sequential Integration Worker (Runs After Wave 1 Completes)

| Worker | Tier (`Model`) | Owned Files | Scope |
| --- | --- | --- | --- |
| **Worker 4** | `standard` (`flash`) | `android/app/build.gradle.kts`, `android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt`, `android/app/src/test/java/dev/koduki/kucode/PosixRuntimeConfigTest.kt`, `android/app/src/test/java/dev/koduki/kucode/VsCodeExtensionAssetTest.kt` | Area 3 (`buildDefaultBashrc()` sourcing `/etc/profile.d/kucode-env.sh`) & Area 4 (`versionCode = 16`, `versionName = "0.10.5"`, `RUNTIME_VERSION = "0.10.5-debian12-openvscode-1.109.5"`, JVM test updates) |

---

## 6. Rollback Plan

- Code/release rollback: Revert the squash merge commit on `main` (or delete tag/release `v0.10.5` if post-merge tag verification fails).
- Device data safety: Changes do not alter on-device storage schemas or wipe `runtime/rootfs`, `/root`, `/workspace`, or SDK caches (`versionCode = 16` preserves all persistent mounts across APK upgrades).
