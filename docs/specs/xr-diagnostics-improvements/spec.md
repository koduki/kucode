# Feature Specification: XR Real-Device Diagnostics, ACP Auto Fix & Copilot Chat UI (`v0.10.4`)

- **Slug**: `xr-diagnostics-improvements`
- **Branch**: `feat/xr-diagnostics-improvements`
- **Target Version**: `0.10.4` (`versionCode = 15`, `RUNTIME_VERSION = "0.10.4-debian12-openvscode-1.109.5"`)
- **Delivery Target**: `release-tag` (merge PR to `main`, verify CI, then publish annotated tag `v0.10.4` and GitHub Release)
- **Protected Paths Requested**: None (`allowedProtectedPaths: []`)

---

## 1. Goals
Address all five actionable improvement areas discovered from the 72-minute XREAL Android XR Puck (`axrpuck`, Android 14 API 34, WebView 158) real-device diagnostic & Flight Recorder session (`v0.10.3`), plus two user-requested ACP improvements (fixing `auto` permission mode & overhauling the ACP chat UI to closely match GitHub Copilot Chat), and ship as `v0.10.4`:

1. **Area 1 — Eliminate `@xterm/addon-ligatures` 404 Errors & Improve `unhandledrejection` Event Diagnostics**:
   - Explicitly disable terminal font ligatures in KuCode's managed VS Code Machine defaults (`"terminal.integrated.fontLigatures.enabled": false`) so OSS `openvscode-server` does not attempt to load the absent `@xterm/addon-ligatures/lib/addon-ligatures.js`.
   - Extract the injected editor WebView diagnostic hook into pure-JVM `PosixRuntimeConfig.buildEditorDiagnosticHookScript(): String` and serialize DOM `Event` promise rejections with `type`, `target.tagName`, and `target.src || target.href` instead of `[object Event]`.
2. **Area 2 — Proactive Battery Optimization Exclusion Guidance**:
   - Surface live `batteryOptIgnored` and `notificationsEnabled` status in `PosixRuntimeManager.StatusSnapshot`, `LocalDiagnosticsServer` (`GET /host-status`), and `boot.html` (inline warning banner/indicator via CSS classes only — no inline `style=` or `innerHTML`).
   - Expose authenticated `POST /battery-settings` on `LocalDiagnosticsServer` wired to `MainActivity.openBatteryOptimizationSettings()`.
   - Add `kucode.openBatterySettings` command/menu item in `kucode-tools` plus a non-blocking, once-per-version, permanently dismissible startup notice when `batteryOptIgnored === false`.
3. **Area 3 — Persist & Restore Last Workspace Across Restarts and Renderer Recovery**:
   - Extract, validate, and sanitize loopback editor workspace queries (`folder=<guestPath>` or `workspace=<uri>`) strictly stripping `tkn` and rejecting path traversal, control chars, or untrusted schemes.
   - Persist the sanitized workspace in `MainActivity` (`SharedPreferences`) on navigation (`onPageFinished` / `doUpdateVisitedHistory`), validate on-disk existence on `Dispatchers.IO` during runtime startup, and restore on next launch / `onRenderProcessGone` with safe fallback to `folder=/workspace`.
4. **Area 4 — Thermal/CPU Efficiency, Batched Diagnostics Probes & Guest Process Observability**:
   - Batch independent PRoot bind-mount probes (all 3–4 mounts in 1 PRoot run) and simple shell probes (`CA/apt`, `DNS`, `CLI` in 1 PRoot run) inside `DiagnosticsRunner.collect()` while emitting individual per-check `CheckItem`s and preserving existing helper signatures (`nativeProbeCommand`, `networkChecks`).
   - Add an `ActivityFingerprint` dirty check and thermal-aware throttling (`Thermal >= MODERATE` extends periodic PSS + report refresh interval from 3 ticks to 9 ticks) in `SessionTelemetryManager`.
   - Sample same-UID guest descendant processes (`guestRssMb`, `guestProcessCount`) via a pure-JVM `/proc` scanner parameterized by kernel `pageSizeBytes` (supporting both 4KB and 16KB pages), persisting into `MetricSnapshot` and exporting to OTLP when `>= 0`.
5. **Area 5 — Flight Recorder S/N Ratio, Event-Preserving Metrics, Span Summary & Dual Extension Sync Logging**:
   - Suppress routine `I/ImeTracker` `onRequestShow`/`onRequestHide` spam in `SessionTelemetryManager.filterAndClassifyLogcatLine` while keeping `I/cr_Ime` and all `W/E/F` `ImeTracker` lines.
   - Add 5 real-device OS/Chromium/XR-mouse benign classifiers to `SessionLogStore.classifyBenignReason` while keeping locked genuine alerts (`[unhandledrejection] [object Event]`, `Unable to read file ... (Canceled: Canceled)`, `An unknown error occurred`, CSP inline style violations) strictly non-benign (`null`).
   - Upgrade `SessionLogStore.selectRepresentativeMetrics` to always preserve anomaly/event-triggered rows alongside head + evenly spaced middle + tail rows within `maxRows`.
   - Render `## 6. スパン要約 (Spans Summary)` AFTER `## 5.` in `SessionLogStore.buildAiMarkdownReportInternal` so `analyze-flight-recorder.mjs` Sections 1–5 parsing remains unaffected.
   - Log BOTH `kucode-android` and `kucode-tools` sync paths in `RuntimeInstaller.prepareRuntimeDirectories` while preserving custom `installExtension` test override compatibility.
6. **Area 6 — Release Version Bump (`v0.10.4`)**:
   - Bump app, runtime, and `kucode-tools` versions to `0.10.4` (`versionCode = 15`, `RUNTIME_VERSION = "0.10.4-debian12-openvscode-1.109.5"`).
7. **Area 7 — Fix ACP `auto` Permission Mode, Add Copilot-Style Bypass Approvals (`allowAll`) & Surface Agent `modes`**:
   - Maintain strict safe-kinds policy for `auto` (`SAFE_AUTO_KINDS`: `read`, `edit`, `search`, `move`, `think`; `FORBIDDEN_AUTO_KINDS`: `execute`, `terminal`, `shell`, `delete`, `fetch`, `other`; `allow_once`-only — NEVER `allow_always`).
   - Add a Copilot-style **Bypass Approvals (`allowAll`)** mode that auto-approves all tool calls including `execute`/`terminal`/`shell` commands without prompting (while still enforcing per-request Workspace Trust and emitting redacted audit events for non-safe/command auto-approvals), plus a session-only one-click `switchToAllowAllSession` transition.
   - Cache `tool_call` / `tool_call_update` metadata (`kind`, `locations`, `rawInput`, `title`) by `toolCallId` per session and merge monotonically/tamper-proofly into `session/request_permission` before calling `classifyAutoApprove`.
   - Expand `PATH_INPUT_KEYS` (Antigravity/Copilot keys & snake_case keys), multi-field `locations` extraction (`path`, `filePath`, `file_path`, `file`, `uri`), safe local `file://` URI decoding (rejecting non-local/other URI schemes), and double-encoded JSON `rawInput` handling.
   - Normalize `allow_once` / `allow-once` option kind matching (`selectAllowOptionForMode`), surface `auto` pause reasons in `#permBar` and `reportHostEvent`, and wire ACP `modes` / `current_mode_update` / `session/set_mode`.
8. **Area 8 — GitHub Copilot Chat UI Overhaul (`acp-webview.js`)**:
   - Redesign the ACP sidebar chat webview to feel closely aligned with GitHub Copilot Chat (borderless SVG icon header, `#emptyState` welcome view with starter chips, subtle rounded user bubble vs flat borderless assistant stream with `Copy`, unified collapsible thinking/working step timeline, Copilot-style `Files Changed` card with `Keep`/`Undo`/`Diff`, unified rounded `.composer-box` with inline context strip + bottom footer pills (`Ask (都度確認)` / `Auto (読取・編集)` / `Bypass (コマンド含む)` with `.perm-bypass` highlight) + `#modeSelect` + circular send/stop + keyboard-navigable `/` & `#` menu, rounded `#permBar` with `Auto` pause reason and `コマンドも自動承認 (このセッション)` action, and safe DOM-only Markdown enhancements) while preserving pure-black OST XR compatibility and strict nonce-CSP / zero-`innerHTML` / zero-inline-`style` invariants.

## 2. Non-Goals
- Do NOT modify any protected files (`.github/workflows/**`, `scripts/guards/**`, `runtime-assets.lock.json`, `proguard-rules.pro`, `network_security_config.xml`, etc.).
- Do NOT alter `kucode-android/` extension code or add any cross-references between `kucode-android/` and `kucode-tools/`.
- Do NOT add a 4th JS file under `kucode-tools/` (keep `VsCodeExtensionAsset.ASSET_FILES` unchanged).
- Do NOT relax `FORBIDDEN_AUTO_KINDS` (`execute`/`terminal`/`shell`/`delete`/`fetch`/`other`) or allow `auto` to select `allow_always`.
- Do NOT auto-grant Android permissions or bypass user consent dialogs for `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`.
- Do NOT modify or weaken any existing locked oracle tests (`DiagnosticsTriageOracleTest.kt`, `OtelFlightRecorderOracleTest.kt`, `acp-copilot-ux.oracle.test.cjs`, `diagnostics-csp-redactor-triage.oracle.test.cjs`).
- Do NOT wipe persistent user data (`runtime/rootfs`, `/root`, `/workspace`, `vscode-data`, SDK caches) during the `0.10.3 -> 0.10.4` upgrade.
- Do NOT claim physical XREAL AURA hardware verification passed based on host JVM/Node tests (keep physical device gates `NOT RUN`).

---

## 3. Public Contracts & Exact Behavioral Specifications

### 3.1 Area 1 — Terminal Font Ligatures & Editor Diagnostic Hook
1. **`PosixRuntimeConfig.buildMinimalVsCodeSettingsObject(): JSONObject`**:
   - MUST include `"terminal.integrated.fontLigatures.enabled": false`.
   - `mergeDefaultVsCodeSettings(existingJson)` MUST merge `"terminal.integrated.fontLigatures.enabled": false` into existing strict JSON settings that lack this key, without overwriting an explicit user value (e.g. `true`) and without altering JSONC files (returns `null`).
2. **`PosixRuntimeConfig.buildEditorDiagnosticHookScript(): String`**:
   - Pure-JVM method returning the JavaScript snippet injected by `MainActivity` on loopback editor `onPageStarted`.
   - MUST mask `navigator.clipboard.readText` as `undefined` (preserving existing behavior).
   - MUST guard idempotently with `window.__kucodeDiagHooked`.
   - `window.addEventListener('error', ...)`: logs `'[window.onerror] ' + msg`, ignoring `'ResizeObserver loop'`.
   - `window.addEventListener('unhandledrejection', ...)`:
     - When `r` is a DOM `Event` (or event-like object with `typeof r === 'object' && r !== null && typeof r.type === 'string' && 'target' in r` and no `stack`/`message`):
       - Formats as `"[unhandledrejection] Event(type=<r.type>, target=<tagName or constructor>, src=<target.src || target.href || ''>)"` (omitting `, src=...` if empty).
       - Example for `<script src="http://127.0.0.1:18765/.../addon-ligatures.js">`:
         `[unhandledrejection] Event(type=error, target=SCRIPT, src=http://127.0.0.1:18765/.../addon-ligatures.js)`
       - MUST NOT produce `[object Event]` for Event/event-like objects.
     - When `r` has `stack` or `message`: logs `"[unhandledrejection] " + (r.stack || r.message)`.
     - Otherwise: logs `"[unhandledrejection] " + String(r)`.
   - `SessionLogStore.classifyBenignReason("[unhandledrejection] [object Event]")` MUST remain `null`.

### 3.2 Area 2 — Battery Optimization Guidance
1. **`PosixRuntimeManager.StatusSnapshot` & `RuntimeStatusStore`**:
   - Add default-valued fields to `StatusSnapshot`:
     - `val batteryOptIgnored: Boolean = false`
     - `val notificationsEnabled: Boolean = false`
   - `StatusSnapshot.toJsonString()` MUST include `"batteryOptIgnored"` and `"notificationsEnabled"` booleans.
   - `RuntimeStatusStore.snapshot(hasAllFilesAccess: Boolean, batteryOptIgnored: Boolean = false, notificationsEnabled: Boolean = false)` and `update(hasAllFilesAccess: Boolean, batteryOptIgnored: Boolean = false, notificationsEnabled: Boolean = false, transform: ...)` MUST maintain source compatibility for existing 1-arg callers (defaulting both booleans to `false`).
2. **`LocalDiagnosticsServer`**:
   - Constructor adds optional callbacks:
     - `onGetHostStatus: () -> String = { """{"state":"IDLE","batteryOptIgnored":true,"notificationsEnabled":true,"hasAllFilesAccess":true}""" }`
     - `onOpenBatterySettings: () -> Unit = {}`
   - **`GET /host-status`**:
     - Requires valid `X-KuCode-Token`, loopback `Host`, and rejects browser `Origin` / cross-site `Sec-Fetch-Site`.
     - Returns HTTP `200`, `Content-Type: application/json; charset=utf-8`, body from `onGetHostStatus()` containing JSON with at least `batteryOptIgnored` (boolean), `notificationsEnabled` (boolean), `hasAllFilesAccess` (boolean), and `state` (string).
     - Audits via `onAuditRequest`.
   - **`POST /battery-settings`**:
     - Same auth/origin/host guards.
     - Invokes `onOpenBatterySettings()` and returns HTTP `200`, `text/plain; charset=utf-8`, body `"ok"`.
     - Audits via `onAuditRequest`.
3. **`boot.html`**:
   - Displays a visible inline warning banner/badge (using CSS classes only, e.g., `.hidden`, `.warn-banner`; NO inline `style="..."` and NO `innerHTML`) when `status.batteryOptIgnored === false`, prompting the user to open Battery Optimization settings via the existing `#batterySettingsBtn` button.
   - Hides the warning when `status.batteryOptIgnored === true` or `status.batteryOptIgnored === undefined`.
4. **`kucode-tools/package.json` & `kucode-tools/extension.js`**:
   - Register command `kucode.openBatterySettings` (`title: "バッテリー最適化除外を開く"`, category `"KuCode"`), exposed in the KuCode sidebar menu (`kucode.openMenu`) and command palette, calling `POST /battery-settings` with `X-KuCode-Token`.
   - Export `maybePromptBatteryOptimization(context, options)` (also invoked asynchronously during `activate(context)`):
     - Runs ONLY when `KUCODE_ADMIN_PORT`, `KUCODE_ADMIN_TOKEN`, and `context.globalState` are available.
     - Tracks `activationGen` so `deactivate()` cancels any in-flight prompt.
     - Checks `context.globalState.get('kucode.batteryPromptDismissed') === true` and `context.globalState.get('kucode.batteryPromptLastVersion') === EXTENSION_VERSION`; if either holds, does NOT prompt.
     - Queries `GET /host-status`; parses JSON safely (silently no-ops on non-200, non-JSON, or network error).
     - If `status.batteryOptIgnored === false`:
       - Records `kucode.batteryPromptLastVersion = EXTENSION_VERSION` in `globalState`.
       - Calls `vscode.window.showInformationMessage(...)` with actions `"設定を開く"` and `"今後表示しない"`.
       - Choosing `"設定を開く"` invokes `POST /battery-settings`.
       - Choosing `"今後表示しない"` sets `kucode.batteryPromptDismissed = true` in `globalState`.

### 3.3 Area 3 — Persist & Restore Last Workspace
1. **`PosixRuntimeConfig` Pure-JVM Workspace Contract**:
   - Constant: `const val DEFAULT_EDITOR_WORKSPACE_QUERY = "folder=$GUEST_WORKSPACE"` (`"folder=/workspace"`).
   - `fun extractEditorWorkspaceQuery(rawUrl: String?, editorServerPort: Int): String?`:
     - Parses `rawUrl`; returns `null` unless scheme is `http`, host is `127.0.0.1` or `localhost`, and port equals `editorServerPort` (`> 0`).
     - Extracts ONLY the `folder` or `workspace` query parameter (`workspace` takes precedence if both appear; strictly ignores/strips `tkn` and all other query params).
     - Passes candidate through `sanitizeEditorWorkspaceQuery(...)`.
   - `fun sanitizeEditorWorkspaceQuery(rawQuery: String?): String?`:
     - Accepts either `"folder=<value>"` or `"workspace=<value>"` (leading `?` tolerated and stripped).
     - Rejects null/blank, length > 1024, control characters (`< 0x20` or `0x7F`), null bytes (`%00`), backslashes (`\`), any `tkn` parameter, and path traversal segments (`..`, `%2e%2e`).
     - For `folder=<path>`: URL-decodes `<path>`, requires absolute POSIX path starting with `/` (without `..` or `//`), and re-formats as `"folder=<encodedPath>"` preserving `/` unencoded (`folder=/workspace`, `folder=/workspace/my%20proj`).
     - For `workspace=<uriOrPath>`: allows absolute guest POSIX path `/...` ending in `.code-workspace`, `vscode-userdata:/User/Workspaces/<safe-name>.code-workspace`, or loopback `vscode-remote://(127.0.0.1|localhost):<port>/...` ending in `.code-workspace`. Strictly rejects untrusted schemes (`javascript:`, `file:`, `http:`, `https:`, `data:`, non-loopback `vscode-remote://`).
   - `fun resolveAndValidateEditorWorkspaceQuery(rawQuery: String?, paths: PosixRuntimeConfig.Paths): String`:
     - Sanitizes `rawQuery`; if `null`, returns `DEFAULT_EDITOR_WORKSPACE_QUERY`.
     - Maps guest paths to host directories/files (`/workspace`, `/workspace/android/shared`, `/android/shared`, `/workspace/android/sdcard`, `/android/sdcard`, `/root`, `/var/log/kucode`, `/tmp`, `rootfsDir`, and `vscode-userdata:/User/Workspaces/<file>` -> `File(paths.vscodeDataDir, "user/User/Workspaces/<file>")`) with canonical root-prefix confinement (rejecting symlink escape outside the mapped host root) and checks `isDirectory` / `isFile`. Falls back to `DEFAULT_EDITOR_WORKSPACE_QUERY` when missing or invalid.
2. **`RuntimeStatusStore`**:
   - Stores `editorWorkspaceQuery: String = PosixRuntimeConfig.DEFAULT_EDITOR_WORKSPACE_QUERY` inside `RuntimeState`.
   - `setEditorWorkspaceQuery(rawQuery: String?)`: sanitizes via `PosixRuntimeConfig.sanitizeEditorWorkspaceQuery(rawQuery) ?: PosixRuntimeConfig.DEFAULT_EDITOR_WORKSPACE_QUERY` and updates state atomically.
   - `serverUrl` formats as `"http://127.0.0.1:${state.port}/?${state.editorWorkspaceQuery}"` (default: `"http://127.0.0.1:18765/?folder=/workspace"`).
   - `editorLaunchUrl()` formats as `"http://127.0.0.1:${state.port}/?${state.editorWorkspaceQuery}&tkn=$token"` (default: `"http://127.0.0.1:18765/?folder=/workspace&tkn=abc123"`).
3. **`MainActivity` & `PosixRuntimeManager`**:
   - `MainActivity` extracts sanitized workspace query in both `onPageFinished` and `doUpdateVisitedHistory` for loopback editor URLs and calls `runtimeManager.updatePersistedWorkspace(query)` (updating `RuntimeStatusStore` and persisting via `SharedPreferences.apply()` — NEVER storing `tkn`).
   - `PosixRuntimeManager.startInternal()` validates the persisted query on `Dispatchers.IO` via `resolveAndValidateEditorWorkspaceQuery(saved, paths)` and applies it to `RuntimeStatusStore` before transitioning to `READY`.
   - `MainActivity.recoverEditorWebViewAfterRendererGone()` uses `runtimeManager.editorLaunchUrl()`, automatically restoring the persisted workspace.

### 3.4 Area 4 — Batched Diagnostics Probes, Thermal Throttling & Guest Process Metrics
1. **`DiagnosticsRunner` Probe Batching**:
   - Preserve existing `nativeProbeCommand`, `httpsSystemCaProbeCommand`, `networkChecks()`, and `fileExchangeCommand` signatures/behaviors.
   - Add pure-JVM testable batching helpers:
     - `data class BindMountTarget(val hostDir: File, val guestDir: String)`
     - `internal fun batchedBindMountCommand(entries: List<Pair<String, UUID>>, delimiter: String): String` (runs each check without `set -e` short-circuiting, emitting `<delimiter>:<index>:<exitCode>`)
     - `internal fun parseBatchedBindMountOutput(output: String, count: Int, delimiter: String): Map<Int, Int>`
     - `internal fun batchedShellChecksCommand(checks: List<Pair<String, String>>, delimiter: String): String` (runs each check in an isolated subshell `( ... )` framed by `<delimiter>:START:<index>` / `<delimiter>:END:<index>:<exitCode>`)
     - `internal fun parseBatchedShellChecksOutput(output: String, checks: List<Pair<String, String>>, delimiter: String): List<CheckItem>`
   - `DiagnosticsRunner.collect()` batches bind-mount probes (1 PRoot run) and simple shell checks (`CA/apt`, `DNS`, `CLI` in 1 PRoot run), keeping the 3 HTTP/HTTPS network probes parallel under `Semaphore(3)`.
2. **Guest Process RSS & Count (`/proc` Scanner + `MetricSnapshot` + OTLP)**:
   - Pure-JVM data class & parser on `SessionTelemetryManager.Companion`:
     - `data class GuestProcessStats(val totalRssMb: Long = -1L, val processCount: Int = -1)`
     - `internal fun readGuestProcessStats(rootGuestPid: Long?, procDir: File = File("/proc"), hostPid: Int = -1, pageSizeBytes: Long = 4096L): GuestProcessStats`
     - Parses `/proc/<pid>/stat` via `indexOf('(')` / `lastIndexOf(')')` (handling spaces/parens in `comm`), walks descendants of `rootGuestPid` (including `rootGuestPid`, excluding `hostPid`), computes `totalRssMb = (totalRssPages * safePageSizeBytes) / (1024L * 1024L)` supporting both 4KB and 16KB pages, and returns `GuestProcessStats(-1L, -1)` if `rootGuestPid <= 0` or `/proc` is missing/unreadable.
   - `SessionLogStore.MetricSnapshot`: append `val guestRssMb: Long = -1L, val guestProcessCount: Int = -1`, JSON serialize/deserialize with `-1` defaults, render in Section 2 table (`-` when `< 0`, preserving `| +...` row prefix).
   - `OtlpJsonSerializer`: emit `kucode.guest.rss_mb` (`MiBy`) and `kucode.guest.process_count` (`1`) iff `>= 0`.
3. **Dirty-Check & Thermal-Aware Periodic Report Refresh**:
   - `SessionLogStore.currentActivityFingerprint(): String` tracks `totalEvents`, `spanMutationSeq`, `nonPeriodicOrAlertMetricSeq`, `lastRuntimeState`, `lastServerAlive` — NOT incremented by routine stable `periodic_*` metrics (`lowMemory == false`, unchanged `serverAlive`, `thermalStatus` in `NONE`/`LIGHT`/`UNKNOWN`).
   - `SessionTelemetryManager.Companion`:
     - `internal fun shouldSamplePssAndCheckRefresh(tick: Int, lastThermalStatus: String): Boolean` (`tick % 9 == 0` for `MODERATE`/`SEVERE`/`CRITICAL`/`EMERGENCY`/`SHUTDOWN`; else `tick % 3 == 0`).
     - `internal fun shouldRefreshAiReport(currentFingerprint: String?, lastRefreshedFingerprint: String?): Boolean` (`currentFingerprint != null && currentFingerprint != lastRefreshedFingerprint`).

### 3.5 Area 5 — Flight Recorder S/N Ratio, Event-Preserving Metrics, Span Summary & Dual Extension Sync Log
1. **`SessionTelemetryManager.filterAndClassifyLogcatLine(rawLine: String)`**:
   - Drops routine `I/ImeTracker` lines containing `onRequestShow` or `onRequestHide` (returns `null`).
   - Retains `I/cr_Ime` as `INFO` and all `W/E/F` `ImeTracker` lines.
2. **`SessionLogStore.classifyBenignReason(message: String)`**:
   - Add 5 new benign rules returning `"benign: ..."`:
     1. `Not starting debugger since process cannot load the jdwp agent` -> `"benign: Android ART release build JDWP agent disabled"`
     2. `(AudioCapabilities|VideoCapabilities)` + `Unsupported mime` -> `"benign: Android MediaCodec unsupported MIME probe"`
     3. `ClassLoader referenced unknown path: /system/framework/tcmclient.jar` OR `Unable to open '/system/framework/(QXPerformance|tcmiface)\.dm'` -> `"benign: vendor framework optional library probe"`
     4. `cr_media` + (`BLUETOOTH_CONNECT permission is missing` OR `Requires BLUETOOTH permission`) -> `"benign: Chromium WebView optional Bluetooth media check"`
     5. `InputEventReceiver: Attempted to finish an input event but the input event receiver has already been disposed` OR (`VRI[PopupWindow:` + `Dropping event due to root view being removed`) -> `"benign: Android PopupWindow dismiss hover/input race"`
   - MUST continue returning `null` (real alert) for `[unhandledrejection] [object Event]`, `Unable to read file ... (Canceled: Canceled)`, `An unknown error occurred`, and CSP inline style violations.
3. **`SessionLogStore.selectRepresentativeMetrics(all: List<MetricSnapshot>, maxRows: Int)`** (`internal`):
   - Returns `<= maxRows` snapshots in strictly chronological order, prioritizing index `0`, last index, non-`periodic_*` triggers, `lowMemory == true`, and `serverAlive`/`thermalStatus` transitions, filling remaining budget with head/tail context and evenly spaced middle rows.
4. **`SessionLogStore.buildAiMarkdownReportInternal` — `## 6. スパン要約 (Spans Summary)`**:
   - Reads collapsed `spans.jsonl` and appends `## 6. スパン要約 (Spans Summary)` AFTER `## 5.` (never renumbering Sections 1..5), summarizing per-span-name `Count`, `OK`, `ERR`, `Open/Unset`, `Avg ms`, `Max ms`, and redacted error `statusMessage`s.
5. **`RuntimeInstaller` Dual Extension Sync Logging**:
   - Keep `private val installExtension: ((File) -> File)? = null` constructor compatibility; when `null` (production default), install AND log `[runtime] Synced built-in extension: ...` for BOTH `kucode-android` and `kucode-tools`; when overridden in tests, invoke only the override without calling `openAsset`.

### 3.6 Area 6 — Version Bump (`v0.10.4`)
- `android/app/build.gradle.kts`: `versionCode = 15`, `versionName = "0.10.4"`
- `PosixRuntimeConfig.kt`: `RUNTIME_VERSION = "0.10.4-debian12-openvscode-1.109.5"`
- `android/app/src/main/assets/kucode-tools/package.json`: `"version": "0.10.4"`
- `android/app/src/main/assets/kucode-tools/extension.js`: `extensionVersion: '0.10.4'`
- `android/app/src/main/assets/kucode-tools/acp-webview.js`: `'0.10.4'`
- `android/app/src/main/assets/kucode-tools/acp-client.js`: `'0.10.4'`

### 3.7 Area 7 — ACP `auto` Permission Mode Fix, Copilot-Style Bypass Approvals (`allowAll`) & Agent `modes`
1. **`acp-client.js` Exports & Security Invariants**:
   - Keep `SAFE_AUTO_KINDS = ['read', 'edit', 'search', 'move', 'think']`, `FORBIDDEN_AUTO_KINDS = ['execute', 'terminal', 'shell', 'delete', 'fetch', 'other']`, and `FORBIDDEN_INPUT_KEYS` (`command`, `cmd`, `script`, `shell`, `url`, `uri`) strictly intact.
   - Expand `PATH_INPUT_KEYS` (lowercased) with snake_case & Antigravity/Copilot keys: `file_path`, `filepaths`, `file_paths`, `filename`, `file_name`, `targetpath`, `target_path`, `targetfile`, `target_file`, `sourcepath`, `source_path`, `sourcefile`, `source_file`, `destpath`, `dest_path`, `destinationpath`, `destination_path`, `oldpath`, `old_path`, `newpath`, `new_path`, `absolutepath`, `absolute_path`, `directorypath`, `directory_path`, `searchpath`, `search_path`, `searchdirectory`, `search_directory`, `workdir`, `working_directory`, `workingdirectory`, `basedir`, `base_dir`, `folder`, `folderpath`, `folder_path`, `root`, `rootpath`, `root_path`, `location`, `locations` (alongside existing `path`, `filepath`, `file`, `target`, `source`, `dest`, `destination`, `cwd`, `dir`, `directory`, `paths`, `files`).
   - Export **`normalizeToolCandidatePath(rawValue)`**:
     - Rejects non-string, blank, `\0`, `%00`.
     - Decodes local `file://` URIs via `new URL` + `url.fileURLToPath` ONLY when `hostname === '' || hostname.toLowerCase() === 'localhost'` and `search === ''`, `hash === ''`, `username === ''`, `password === ''` (rejecting remote `file://evil.com/...` and query/fragment smuggling).
     - Rejects ANY other URI scheme (`/^[a-zA-Z][a-zA-Z0-9+.-]*:/`, e.g. `https://`, `http://`, `data:`, `vscode-remote://`, `ssh://`) so non-file URIs cannot be treated as relative workspace paths.
   - Multi-field `locations` validation in `classifyAutoApprove(params, workspaceRoot)`:
     - Fails closed (`forbidden_input_field`) if any `loc.url` is non-empty.
     - Extracts **all** non-empty fields among `loc.path`, `loc.filePath`, `loc.file_path`, `loc.file`, `loc.uri` (no `else if` short-circuiting) and validates every normalized path via `resolveSafeWorkspacePath`.
   - Unwrap double-encoded JSON strings in `inspectToolRawInput` up to depth 2 (failing closed on malformed JSON).
   - Export **`mergeToolCallMetadata(cachedMeta, incomingToolCall)`** and **`mergeToolCallParams(incomingParams, cachedMeta)`**:
     - **Monotonic `kind` (no downgrade)**: if cached `kind` is non-empty and NOT in `SAFE_AUTO_KINDS`, keep cached `kind`; else if incoming `kind` is non-empty, use incoming `kind`; else keep cached `kind`.
     - **Additive `locations`**: union of cached + incoming `locations` (deduped, bounded to 64 entries) so no path is dropped.
     - **Tamper-proof `rawInput`**: never allow empty/undefined incoming fields to erase cached `FORBIDDEN_INPUT_KEYS` or malformed/forbidden string inputs; when both cached and incoming provide differing values for a `PATH_INPUT_KEYS` key, preserve **both** as a deduplicated array so every path is verified.
   - **`AcpSessionClient` `modes` support**:
     - Reset `this.modes = null` in `disconnect()`.
     - Handle `session/update` with `sessionUpdate === 'current_mode_update'` to update `this.modes.currentModeId`.
     - In `setMode(modeId)`, update `this.modes` from response or `currentModeId` and return `this.modes`.
2. **`acp-webview.js` Exports, `selectAllowOptionForMode`, Bypass Mode & Session Cache**:
   - Export **`normalizePermissionOptionKind(kind)`**: normalizes trim/lowercase/hyphen-to-underscore (`'allow-once'`, `'ALLOW_ONCE'` -> `'allow_once'`; `'allow-always'` -> `'allow_always'`).
   - Export **`selectAllowOptionForMode(options, mode)`**:
     - For `mode === 'auto'`: matches ONLY `normalizePermissionOptionKind(o.kind) === 'allow_once'` (or **only** when `o.kind` is absent/empty, `normalizePermissionOptionKind(o.optionId) === 'allow_once'`). Strictly **NEVER** selects `allow_always` or any `reject*`/`deny*`/`cancel*` option.
     - For `mode === 'allowAll'` (Copilot-style Bypass Approvals — auto-approves all tools including `execute`/`terminal`/`shell` commands without prompting): prefers normalized `allow_once` first (so switching back to `Auto`/`Ask` mid-session immediately re-enables prompts), then `allow_always`, then `allow`, then any non-reject/non-deny/non-cancel option whose `optionId` or `name` clearly indicates approval (`/\b(?:allow(?:[_-](?:once|always))?|approve|yes|accept|proceed|confirm|run)\b/i` and NOT `/\b(?:reject|deny|cancel|abort|no)\b/i`). NEVER matches a reject/deny/cancel option.
   - Export **`formatAutoFallbackReason(reasonCode)`**: returns redacted human-readable label + code for every `classifyAutoApprove` rejection reason and `'no_allow_once_option'`.
   - `AcpChatViewProvider` maintains bounded `toolCallMetadataCache` (max 256 entries per session, cleared on `_disconnectClient`, `exit`, `newSession`, `selectAgent`, `_reopenSession`, `onDidDispose`, `dispose`), monotonically merged on `tool_call` / `tool_call_update` when active client & session match.
   - `_handlePermissionFromAgent(params)` re-checks `vscode.workspace.isTrusted !== false` (cancels immediately if untrusted, even in `allowAll`), merges cached metadata via `mergeToolCallParams(params, cachedMeta)`, calls `classifyAutoApprove(mergedParams, getWorkspaceRoot())`, and uses `selectAllowOptionForMode(options, this.permissionMode)`:
     - When `this.permissionMode === 'allowAll'` and an allow option is selected: auto-approves immediately without prompting, and if `autoCheck.allowed !== true` (non-safe / command execution), emits a redacted audit event via `this.reportHostEvent('info', 'ext.acp', ...)` containing `mode=allowAll`, `kind`, and short redacted `title` (never raw command arguments/secrets).
     - When `this.permissionMode === 'auto'` falls back to manual confirmation: logs a redacted info event via `this.reportHostEvent('info', 'ext.acp', ...)` containing `reasonCode`, `kind`, and short redacted `title`, and includes `autoReason`, `autoReasonLabel`, `kind`, and `permissionMode` in the posted `permissionRequest` payload.
   - Add session-only **`switchToAllowAllSession`** message handler in `AcpChatViewProvider`:
     - Blocked in untrusted workspaces (added alongside `switchToAutoSession` and `setMode` to the untrusted workspace guard in `_handleWebviewMessage`).
     - Sets `this.permissionMode = 'allowAll'`, does **NOT** call `cfg.update()` (session-only; global persistence requires explicit `#permSelect` selection), posts `{ type: 'permissionMode', mode: 'allowAll' }`, resolves `msg.permId` with `msg.optionId` if provided, and logs a redacted audit event via `this.reportHostEvent('info', 'ext.acp', ...)`.
   - Surface `this.modes` via `bootstrap`, `{ type: 'modes', modes }`, `current_mode_update`, and `setMode` message handler (blocking `'setMode'` when workspace is untrusted).

### 3.8 Area 8 — GitHub Copilot Chat UI Overhaul (`acp-webview.js`) & Manifest Description
1. **Copilot-Aligned Layout & Pure-Black OST XR Styling**:
   - Preserve `--bg: var(--vscode-sideBar-background, #000000)` and high-contrast pure-black XR aesthetics.
   - Compact borderless header with inline static SVG icon buttons (`#newBtn`, `#historyBtn`, `#connectBtn`, `#settingsBtn`) with accessible `title`/`aria-label` matching `/history/i`, `/reconnect/i`, `/settings/i`.
   - Empty welcome view (`#emptyState`, sibling of `#messages` inside `.messages-wrap`, toggled via `.hidden`) with hero icon, subtitle, and clickable starter prompt chips (e.g. `Explain active file`, `Fix diagnostics`, `Review changes`) that hide once messages appear.
   - Distinct turn styles: subtle rounded User bubble (with inline context attachment pills) vs flat borderless Assistant stream with agent label and response footer (`Copy` button).
   - Unified collapsible working/thinking step timeline grouping `Thinking` + tool execution steps (`✓`/`⟳`/`✕` + clickable file links) that auto-collapses to a compact summary pill (`Thinking` / `Completed N steps`).
   - Structured Copilot-style `Files Changed` card (`#changesBar`) above composer showing `N files changed`, `Keep` (dismiss card) + `Undo` (`data-role="undo-btn"`) actions, and per-file `M`/`A` badge + `Diff` action.
   - Unified rounded `.composer-box` with top context strip (`+ Context`, implicit context toggle, removable `@` chips), borderless auto-grow `<textarea rows=...>` (using `rows` attribute, never `el.style.*`), bottom footer pill controls (`#permSelect` with option values `ask`, `auto`, `allowAll` and clear labels `Ask (都度確認)`, `Auto (読取・編集)`, `Bypass (コマンド含む)`, toggling `.perm-bypass` CSS highlight class whenever `allowAll` is active; `#agentSelect`; `#modeSelect` / `#configBar`) + circular Send / Stop buttons (`#stopBtn` CSS `display: none`, `#stopBtn.visible` CSS `display: inline-block`, toggled via `stopBtn.classList.toggle('visible', Boolean(active))`), plus vertical keyboard-navigable (`ArrowUp`/`ArrowDown`/`Enter`/`Tab`/`Escape`) `/` & `#` popover menu (`#slashHints`).
   - Rounded inline permission card (`#permBar`) showing tool `kind` badge, `Auto` pause reason banner (`autoReasonLabel`), and concise action buttons (`Allow`, `このセッションは Auto` via `switchToAutoSession` when in `ask`, **`コマンドも自動承認 (このセッション)`** via `switchToAllowAllSession` when in `ask` or `auto` and a safe allow option exists via normalized option matching rather than blind `opts[0]`, and `Cancel`), keeping `#permTitle` styled with `color: var(--warn); font-weight: 600;` and `#setupDesc` with `font-size: 12px; color: var(--muted); white-space: pre-wrap;`.
   - Update `kucode-tools/package.json` description for `kucode.acp.permissionMode` to clearly explain `allowAll: Bypass（コマンド実行含めすべて自動承認）` while preserving `enum: ["ask", "auto", "allowAll"]`, `default: "ask"`, `scope: "application"`, `restricted: true`.
   - Safe DOM-only Markdown rendering (`createElement` + `textContent` only) supporting ordered lists (`1. `), blockquotes (`> `), horizontal rules (`---`), italic (`*em*`), and `http(s)://` `[label](url)` links (non-http(s) links rendered as plain text).
2. **Strict CSP & DOM Sandbox Compatibility Invariants**:
   - Strict CSP: `default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';` (no `'unsafe-inline'`).
   - Zero inline `style="..."` in HTML, zero `setAttribute('style', ...)`, zero `el.style.*`, zero `.innerHTML`/`.outerHTML`/`.insertAdjacentHTML`/`document.write`.
   - Exactly ONE `<script nonce="${nonce}">` block parseable by `new Function(...)`; use `.children.length` (not `.childElementCount`) and feature-detect `document.createElementNS` for sandbox compatibility.

---

## 4. Layer & Disjoint 5-Worker 2-Wave File Ownership Plan
- **Estimated Total Production Diff**: ~1,860–1,960 lines across 16 files (~64% of `scopeLimits.recommendedMaxProductionLines = 3000`; single cohesive PR).
- **Wave 1 (3 Parallel Workers — Strictly Disjoint `owned_files`)**:
  1. **Worker 1 (`complex` / `inherit`)**: `DiagnosticsRunner.kt`, `SessionLogStore.kt`, `SessionTelemetryManager.kt`, `OtlpJsonSerializer.kt`, `DiagnosticsRunnerTest.kt`, `SessionLogStoreTest.kt`
  2. **Worker 2 (`complex` / `inherit`)**: `PosixRuntimeConfig.kt`, `RuntimeStatusStore.kt`, `RuntimeInstaller.kt`, `LocalDiagnosticsServer.kt`, `android/app/build.gradle.kts`, `PosixRuntimeConfigTest.kt`, `RuntimeStatusStoreTest.kt`, `RuntimeInstallerTest.kt`, `LocalDiagnosticsServerTest.kt`
  3. **Worker 3 (`complex` / `inherit`)**: `android/app/src/main/assets/kucode-tools/acp-client.js`, `android/app/src/main/assets/kucode-tools/acp-webview.js`, `tests/kucode-acp.test.cjs`
- **Wave 2 (2 Parallel Workers — Strictly Disjoint `owned_files`, Runs After Wave 1)**:
  4. **Worker 4 (`complex` / `inherit`)**: `PosixRuntimeManager.kt`, `MainActivity.kt`
  5. **Worker 5 (`standard` / `flash`)**: `boot.html`, `android/app/src/main/assets/kucode-tools/package.json`, `android/app/src/main/assets/kucode-tools/extension.js`, `VsCodeExtensionAssetTest.kt`, `tests/kucode-extension.test.cjs`

---

## 5. Clean-Room Oracle Test Targets (`S3a_ORACLE_TEST_GEN`)
- `android/app/src/test/java/dev/koduki/kucode/oracle/XrDiagnosticsImprovementsOracleTest.kt`
- `tests/oracle/xr-diagnostics-improvements.oracle.test.cjs`

---

## 6. Rollback Plan
- All changes are confined to a single squash-merged PR on `main`; reverting the single merge commit restores `v0.10.3` cleanly.
- On-device upgrades from `v0.10.3` -> `v0.10.4` preserve persistent Debian rootfs, `/root`, `/workspace`, and `vscode-data`; managed `openvscode` extraction uses staged swap + automatic `rollbackInstallation()` if `READY` fails.
- Persisted workspace preference (`SharedPreferences`) falls back automatically to `folder=/workspace` if malformed or missing on disk.
- New `MetricSnapshot` fields (`guestRssMb`, `guestProcessCount`) default to `-1` for full backward compatibility with `kucode-session-v1` JSONL files.
- `acp-client.js` / `acp-webview.js` fail closed on any unknown kind, forbidden input key, untrusted workspace, or non-`allow_once` option in `auto` mode.
