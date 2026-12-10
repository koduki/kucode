# Spec: MediaStore.Downloads Export, Share Sheet & WebView Download Integration (`v0.13.0`)

- **Issue**: `koduki/kucode#59`
- **Slug**: `android-downloads-export-share`
- **Branch**: `feat/android-downloads-export-share`
- **Delivery Target**: `release-tag` (`v0.13.0`, `versionCode = 22`, `RUNTIME_VERSION = "0.13.0-debian12-openvscode-1.109.5"`)
- **Explicit Protected/Contract Path Unlocks Requested in S2 (`--allow-protected`)**:
  - `spec.md` (ONLY `spec.md`, which matches `contractPatterns`; `AndroidManifest.xml`, `android/app/proguard-rules.pro`, `android/app/src/main/res/xml/network_security_config.xml`, `.github/workflows/**`, `.githooks/**`, `scripts/guards/**`, `.agents/**`, `runtime-assets.lock.json`, and `LICENSE*` remain locked and untouched)

---

## 1. Goals & Non-Goals

### Goals
1. **Export to `MediaStore.Downloads` (`Download/KuCode/`)**: Allow exporting strictly confined `/workspace` regular files into Android shared storage `Download/KuCode/` via `MediaStore.Downloads` (API 29+, guaranteed by `minSdk = 34`, zero extra storage permissions) so exported artifacts immediately appear in **Files by Google -> Downloads** and MTP.
2. **Share Sheet via Generalized `FileProvider` + `Intent.ACTION_SEND`**: Stage strictly confined `/workspace` regular files into `${applicationId}.diagnostic-share` (`cacheDir/file-share/<uuid>/<safeDisplayName>`) and open Android's standard `Intent.createChooser` (`ACTION_SEND`) sheet while keeping KuCode in the foreground.
3. **Host Bridge API (`LocalDiagnosticsServer` & `AndroidHostBridgeCore`)**: Expose `POST /api/v1/android/export` and `POST /api/v1/android/share` alongside additive capability fields in `GET /api/v1/android/capabilities`, preserving constant-time `X-KuCode-Token` auth, CSRF `Origin`/`Sec-Fetch-Site`/Host checks, and pure-JVM testability without Robolectric.
4. **CLI (`kucode-cli.cjs`) & VS Code Extension (`kucode-tools`)**:
   - Add `kucode export <path> [--name <displayName>] [--mime <mimeType>]` and `kucode share <path> [--mime <mimeType>]` (plus `kucode android export` / `kucode android share` aliases).
   - Add Explorer right-click commands `kucode.exportToDownloads` and `kucode.shareViaAndroid` in `kucode-tools` (preserving the exact 5-file directory lock and zero cross-module references with `kucode-android`).
5. **Editor WebView Standard `Download...` (`MainActivity.kt` & `WebViewDownloadPolicy.kt`)**: Implement `WebView.setDownloadListener` on the editor WebView so `openvscode-server`'s Explorer `Download...` saves directly to `Download/KuCode/` for BOTH:
   - `blob:http://127.0.0.1:<editorPort>/...` (files `<= 32 MiB`, via a per-page nonce-gated main-frame JS shim + `evaluateJavascript` polling with **zero `@JavascriptInterface`** on `editorWebView`), and
   - `http://127.0.0.1:<editorPort>/...` (files `<= 256 MiB`, via loopback `HttpURLConnection` with `CookieManager` `vscode-tkn` and `instanceFollowRedirects = false`).
6. **UI, Documentation & `v0.13.0` Version Parity**: Align `boot.html`, `PosixRuntimeConfig.buildWelcomeReadme()` (`/workspace/README.md`), `spec.md` (§1.2(3) & §5.3), and `docs/aura-self-host-acceptance.md`, and bump all 6 production version targets plus `kucode-cli.cjs` `User-Agent` to `0.13.0` / `versionCode = 22`.

### Non-Goals
- Do **NOT** add `MANAGE_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE`, `READ_MEDIA_*`, or `REQUEST_INSTALL_PACKAGES` to `AndroidManifest.xml`.
- Do **NOT** export or share directories, FIFOs/special files, or files outside `/workspace` (including `/root`, `/android`, or any symlinked ancestor/leaf such as `/workspace/android -> /android`).
- Do **NOT** overwrite existing files in `Download/KuCode/` on duplicate filenames; rely on Android `MediaStore.Downloads` non-destructive auto-disambiguation (`file (1).ext`).
- Do **NOT** remove `PosixRuntimeConfig.androidSdcardDir` or its PRoot path-mapping behavior (preserved for locked compatibility tests `XrDiagnosticsImprovementsOracleTest.kt` and `PosixRuntimeConfigTest.kt`).
- Do **NOT** add `@JavascriptInterface` to `editorWebView` or modify `android/app/proguard-rules.pro`.
- Do **NOT** alter the existing 4 abstract members of `AndroidBridgePlatform` (required by locked `UnifiedDiagnosticsCiE2eMediumOracleTest.kt`).
- Do **NOT** add a 6th file inside `android/app/src/main/assets/kucode-tools/` (`acp-multi-agent-hub.oracle.test.cjs` enforces exact 5 files) or refactor literal `extensionVersion: '0.13.0'` assignments in `extension.js`.
- Do **NOT** mark physical XREAL AURA hardware acceptance gates as passed from Linux CI or host JVM/Node tests (`spec.md` §5.5: physical checks remain `NOT RUN`).

---

## 2. Security, Confinement, Size Limits & Redaction Policy

1. **Manifest, ProGuard & FileProvider**:
   - `android/app/src/main/AndroidManifest.xml` remains untouched (no storage permissions, no `REQUEST_INSTALL_PACKAGES`).
   - `android/app/proguard-rules.pro` remains untouched (`BootHostBridge` only `@JavascriptInterface`; zero `@JavascriptInterface` on `editorWebView`).
   - `android/app/src/main/res/xml/diagnostic_share_paths.xml` keeps `<cache-path name="diagnostic-share" path="diagnostic-share/" />` and adds `<cache-path name="file-share" path="file-share/" />` under existing `${applicationId}.diagnostic-share` `FileProvider` authority (maintaining Stable/Dev isolation).
   - Zero new `@Suppress` or `@SuppressLint` annotations in Kotlin (`repo-guards.mjs` `no-new-kotlin-suppress`).

2. **Strict `/workspace` Regular-File Confinement (`NOFOLLOW_LINKS` Segment Traversal)**:
   - `guestPath` MUST be non-blank, `< 4096` characters, contain no NUL (`\u0000`) or backslash (`\`), start with `"/workspace/"`, have non-empty relative path segments, no trailing `/`, no empty segments (`//`), and no `.` or `..` segments.
   - `workspaceDir = File(filesDir, "workspace")` MUST exist, be a directory, and NOT be a symbolic link (`!Files.isSymbolicLink(workspaceDir.toPath())`).
   - Resolve `workspaceReal = workspaceDir.toPath().toRealPath()` and walk EVERY path segment sequentially (`current = current.resolve(segment)`), asserting `!Files.isSymbolicLink(current)` at EVERY intermediate ancestor directory AND at the leaf (this rejects `/workspace/android -> /android` as well as any symlinked directory or leaf file).
   - Verify `Files.readAttributes(hostPath, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS).isRegularFile` (rejecting directories, FIFOs, sockets, device nodes, and missing files) and confirm `hostPath.toRealPath().startsWith(workspaceReal)`.
   - Open source bytes via `Files.newByteChannel(hostPath, setOf(StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS))` (`O_NOFOLLOW`), re-checking `channel.size() <= maxBytes` before copying and aborting immediately if cumulative copied bytes exceed `maxBytes` (TOCTOU protection).

3. **Size Limits**:
   - `POST /api/v1/android/export`: `MAX_EXPORT_BYTES = 268_435_456L` (256 MiB).
   - `POST /api/v1/android/share`: `MAX_SHARE_BYTES = 104_857_600L` (100 MiB).
   - WebView `blob:` download: `MAX_BLOB_DOWNLOAD_BYTES = 33_554_432L` (32 MiB).
   - WebView loopback `http:` download: `MAX_HTTP_DOWNLOAD_BYTES = 268_435_456L` (256 MiB).

4. **Filename & MIME Validation**:
   - **Explicit `displayName`** (when non-null): reject blank, `/`, `\`, `\u0000`, ASCII control chars (`< 0x20`, `0x7F`), `.` or `..`, FAT-reserved chars (`:*?"<>|`), leading `.`, or length `> 200` with `IllegalArgumentException` (HTTP `400`).
   - **Derived `displayName`** (when `explicitName == null`): sanitize `sourceFileName` by replacing disallowed chars with `_`, stripping leading dots, clamping length `<= 200` preserving extension, and falling back to `"export.bin"`.
   - **Explicit `mimeType`** (when non-null): must match `^[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+$`, length `<= 127`, no `*` wildcards, no whitespace/CRLF/control chars, no `;` parameters (`IllegalArgumentException` -> HTTP `400`).
   - **Derived `mimeType`** (when `explicitMime == null`): lookup lowercase extension via built-in table (`.txt` -> `text/plain`, `.md` -> `text/markdown`, `.json` -> `application/json`, `.log` -> `text/plain`, `.csv` -> `text/csv`, `.html`/`.htm` -> `text/html`, `.xml` -> `application/xml`, `.pdf` -> `application/pdf`, `.zip` -> `application/zip`, `.gz`/`.tgz` -> `application/gzip`, `.tar` -> `application/x-tar`, `.apk` -> `application/vnd.android.package-archive`, `.png` -> `image/png`, `.jpg`/`.jpeg` -> `image/jpeg`, `.webp` -> `image/webp`, `.svg` -> `image/svg+xml`, `.mp4` -> `video/mp4`, plus common code/config types), then optional `platformLookup(ext)` (`MimeTypeMap`), validate strict syntax, and fall back to `"application/octet-stream"`.

5. **MediaStore `IS_PENDING` Atomic Lifecycle**:
   - Insert `MediaStore.Downloads` row with `IS_PENDING = 1` and `RELATIVE_PATH = "Download/KuCode"`.
   - Stream bytes with a 64 KiB buffer enforcing `maxBytes`.
   - On completion, set `IS_PENDING = 0` and query back the actual stored `DISPLAY_NAME` so OS-disambiguated names (`file (1).ext`) are accurately returned in JSON.
   - On ANY exception, byte overflow, cancellation, or WebView renderer destruction, invoke `deletePending()` in `catch`/`finally` so no orphan `IS_PENDING = 1` rows remain.

6. **Share Staging Lifecycle & Acyclic Threading**:
   - Stage into `cacheDir/file-share/<uuid>/<safeDisplayName>` after verifying `file-share` under `cacheDir` is not a symlink.
   - Prune oldest staged `<uuid>` subdirectories using `deleteTreeNoFollow` keeping at most `maxRetainedEntries - 1` prior entries (`DEFAULT_MAX_RETAINED_SHARE_ENTRIES = 3`).
   - Perform all path validation, streaming, and staging on `LocalDiagnosticsServer` worker threads (`kucode-diag-worker-*`), then dispatch ONLY `FileProvider.getUriForFile` + `Intent.createChooser` (`ACTION_SEND`, `EXTRA_STREAM`, `ClipData.newUri`, `FLAG_GRANT_READ_URI_PERMISSION`) onto `MainLooper` via bounded 3s `runOnMainThreadBlocking`. `MainLooper` NEVER waits on `LocalDiagnosticsServer`, `downloadExecutor`, or file/network I/O.
   - If the Activity is backgrounded (`!lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)`) or chooser launch fails (`launched == false`), delete `<uuid>/` immediately and return HTTP `409`.

7. **Telemetry & Secret/Filename Redaction**:
   - `LocalDiagnosticsServer` audit logs record ONLY `method path -> statusCode (durationMs)` (never request body, filenames, `/workspace/...` paths, or tokens).
   - HTTP `400`/`500` error `"message"` fields use structural descriptions ONLY — NEVER echoing raw `guestPath`, host paths, or `displayName`; unexpected `IOException` messages are passed through `LogRedactor.redact(...)` / genericized.
   - `MainActivity` WebView download telemetry logs ONLY source kind (`blob`/`http`), byte count, or `LogRedactor.redactExternalBrowserUrl(url)` — NEVER raw filenames, `?tkn=`, `vscode-tkn`, or per-page JS download nonce.
   - `kucode-cli.cjs` and `kucode-tools/extension.js` pass all error messages through `redactAdminToken(...)` and never emit raw filenames or tokens to Flight Recorder.

---

## 3. Normative Contracts & Public Interfaces (`AC-1`..`AC-8`)

### `AC-1` — Manifest, `FileProvider` & ProGuard Invariants
- `AndroidManifest.xml` does NOT declare `MANAGE_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE`, `READ_MEDIA_*`, or `REQUEST_INSTALL_PACKAGES`.
- `android/app/src/main/res/xml/diagnostic_share_paths.xml` declares both:
  - `<cache-path name="diagnostic-share" path="diagnostic-share/" />`
  - `<cache-path name="file-share" path="file-share/" />`
- `android/app/proguard-rules.pro` retains `@JavascriptInterface` on `BootHostBridge` only; `editorWebView` has zero `@JavascriptInterface` bridges.

### `AC-2` — `GET /api/v1/android/capabilities` & `POST /api/v1/android/export`
- **`GET /api/v1/android/capabilities`** (`200`):
  - Preserves `version: 1`, `canInstall: false`, `installMode: "files_app"`, `notifications`, `packageName`.
  - Adds `exportSupported: Boolean`, `shareSupported: Boolean`, `exportRelativePath: "Download/KuCode"`, `maxExportBytes: 268435456`, `maxShareBytes: 104857600`.
- **`POST /api/v1/android/export`**:
  - Request JSON: `{"path": "/workspace/...", "displayName"?: "...", "mimeType"?: "..."}` (if `displayName` or `mimeType` is present with `JSONObject.NULL`, treat as omitted; if present as non-string or blank string, return `400`).
  - `200`: `{"version": 1, "state": "exported", "relativePath": "Download/KuCode", "displayName": "<storedName>", "mimeType": "<mime>", "bytes": <long>, "contentUri": "<uri>", "message": "Exported to Download/KuCode/<storedName>"}`
  - `400`: `{"version": 1, "state": "failed", "message": "<structural error without raw path/filename>"}`
  - `503`: when `fileTransferPlatform == null`
  - `500`: on MediaStore/disk `IOException` (`deletePending()` executed before returning)

### `AC-3` — `POST /api/v1/android/share` & Pure-JVM `AndroidHostBridgeCore` Contracts
- **`POST /api/v1/android/share`**:
  - Request JSON: `{"path": "/workspace/...", "mimeType"?: "..."}` (absent or `JSONObject.NULL` = omitted; non-string or blank = `400`).
  - `200`: `{"version": 1, "state": "shared", "displayName": "<safeName>", "mimeType": "<mime>", "bytes": <long>, "contentUri": "<fileProviderUri>", "message": "Opened Android share sheet for <safeName>"}`
  - `400`: validation/confinement/size (`> 100 MiB`)/MIME error (structural message without raw path/filename).
  - `409`: `{"version": 1, "state": "failed", "message": "Keep KuCode in foreground to open Android share sheet."}` (staged `<uuid>/` directory deleted immediately).
  - `503`: when `fileTransferPlatform == null`.
  - `500`: on staging `IOException` (`<uuid>/` deleted immediately).
- **Pure-JVM Kotlin Types (`package dev.koduki.kucode`)**:
  - `internal object WorkspaceFileTransferPolicy`:
    - `const val MAX_EXPORT_BYTES: Long = 268_435_456L`
    - `const val MAX_SHARE_BYTES: Long = 104_857_600L`
    - `const val EXPORT_RELATIVE_PATH: String = "Download/KuCode"`
    - `const val FILE_SHARE_CACHE_SUBDIR: String = "file-share"`
    - `const val DEFAULT_MAX_RETAINED_SHARE_ENTRIES: Int = 3`
    - `data class ValidatedWorkspaceFile(val guestPath: String, val hostPath: java.nio.file.Path, val sourceFileName: String, val sizeBytes: Long)`
    - `data class CompletedExport(val displayName: String, val relativePath: String, val mimeType: String, val bytes: Long, val contentUri: String)`
    - `interface PendingDownloadHandle { fun openOutputStream(): java.io.OutputStream; fun markCompleted(): CompletedExport; fun deletePending() }`
    - `interface PendingDownloadSink { fun insertPending(displayName: String, mimeType: String, relativePath: String): PendingDownloadHandle }`
    - `fun resolveWorkspaceRegularFile(guestPath: String, filesDir: java.io.File, maxBytes: Long): ValidatedWorkspaceFile`
    - `fun sanitizeExportDisplayName(explicitName: String?, sourceFileName: String): String`
    - `fun validateOrDeriveMimeType(explicitMime: String?, displayName: String, platformLookup: (String) -> String? = { null }): String`
    - `fun executePendingExport(source: ValidatedWorkspaceFile, displayName: String, mimeType: String, maxBytes: Long, sink: PendingDownloadSink): CompletedExport`
    - `fun stageFileForShare(source: ValidatedWorkspaceFile, cacheDir: java.io.File, safeDisplayName: String, maxBytes: Long = MAX_SHARE_BYTES, maxRetainedEntries: Int = DEFAULT_MAX_RETAINED_SHARE_ENTRIES): java.io.File`
    - `fun cleanupStagedShareFile(stagedFile: java.io.File, cacheDir: java.io.File)`
  - `internal data class ShareLaunchResult(val launched: Boolean, val contentUri: String?, val errorMessage: String? = null)`
  - `internal interface AndroidFileTransferPlatform`:
    - `val cacheDir: java.io.File`
    - `fun lookupMimeType(extension: String): String? = null`
    - `fun createDownloadSink(): WorkspaceFileTransferPolicy.PendingDownloadSink`
    - `fun shareStagedFile(stagedFile: java.io.File, displayName: String, mimeType: String): ShareLaunchResult`
  - `internal interface AndroidBridgePlatform` (UNCHANGED 4 members: `ownPackageName`, `filesDir`, `areNotificationsEnabled()`, `openFilesApp()`).
  - `internal class AndroidHostBridgeCore(private val platform: AndroidBridgePlatform, private val maxApkBytes: Long = MAX_APK_BYTES, private val fileTransferPlatform: AndroidFileTransferPlatform? = null)` with unchanged `handle(method, path, body, openFiles, launch)` signature.

### `AC-4` — Path Confinement, Auth/CSRF & Zero-Leakage Telemetry (`MediumTest` E2E)
- Live loopback `LocalDiagnosticsServer` + `AndroidHostBridgeCore` + `SessionLogStore` rejects missing/wrong `X-KuCode-Token` (`401`), rejects non-loopback `Host` / `Origin` / `Sec-Fetch-Site` (`403`), enforces all `/workspace/` symlink/traversal/size/MIME boundaries (`400`), and guarantees `SessionLogStore` rendered bundles (`--ai`, `--raw`, `--json`, `--otlp`) and error responses contain ZERO occurrences of raw filenames, `/workspace/...` paths, `X-KuCode-Token`, or `vscode-tkn`.

### `AC-5` — Editor WebView `DownloadListener` & `WebViewDownloadPolicy`
- **Pure-JVM `internal object WebViewDownloadPolicy` (`package dev.koduki.kucode`)**:
  - `const val MAX_BLOB_DOWNLOAD_BYTES: Long = 33_554_432L`
  - `const val MAX_HTTP_DOWNLOAD_BYTES: Long = 268_435_456L`
  - `const val BLOB_CHUNK_BYTES: Int = 262_144`
  - `enum class DownloadSourceKind { BLOB, HTTP_LOOPBACK }`
  - `data class DownloadTarget(val kind: DownloadSourceKind, val url: String, val maxBytes: Long)`
  - `data class DownloadMetadata(val displayName: String, val mimeType: String)`
  - `data class BlobBridgeResponse(val ok: Boolean, val status: String, val readId: String? = null, val suggestedName: String? = null, val mimeType: String? = null, val totalBytes: Long = -1L, val chunkBase64: String? = null, val done: Boolean = false, val errorCode: String? = null)`
  - `fun classifyDownloadUrl(rawUrl: String?, editorServerPort: Int): DownloadTarget?`:
    - Returns `DownloadTarget(BLOB, url, MAX_BLOB_DOWNLOAD_BYTES)` ONLY when `rawUrl` is `blob:http://127.0.0.1:<editorServerPort>/...` or `blob:http://localhost:<editorServerPort>/...` (strictly matching `editorServerPort > 0`, no `userInfo`).
    - Returns `DownloadTarget(HTTP_LOOPBACK, url, MAX_HTTP_DOWNLOAD_BYTES)` ONLY when `rawUrl` is `http://127.0.0.1:<editorServerPort>/...` or `http://localhost:<editorServerPort>/...` (no `userInfo`).
    - Returns `null` for `file:`, `content:`, `javascript:`, `data:`, external `http(s):`, wrong ports (e.g. `adminPort`), or `blob:https://...` / `blob:null/...`.
  - `fun parseContentDispositionFilename(contentDisposition: String?): String?`: supports RFC 5987 `filename*=UTF-8''...` (percent-decoded, highest priority) and `filename="..."` / unquoted `filename=...`.
  - `fun sanitizeDownloadFilename(rawName: String?): String`: strips any path prefixes (`/` and `\`), control chars, FAT-reserved characters, leading dots, enforces `<= 200` chars preserving extension, and falls back to `"download.bin"`.
  - `fun normalizeContentTypeToMime(rawContentType: String?): String?`: extracts media type before `;`, lowercases, validates strict MIME syntax (`a/b`, no `*`), returns `null` if invalid or `"application/octet-stream"` when unknown.
  - `fun resolveDownloadMetadata(url: String, contentDisposition: String?, rawMimeType: String?, suggestedName: String? = null, platformLookup: (String) -> String? = { null }): DownloadMetadata`.
  - `fun buildEditorDownloadHookScript(nonce: String): String`: builds main-frame JS shim keyed by non-enumerable `window['__kucodeDl_' + nonce]` that hooks `URL.createObjectURL` (retaining Blobs `<= 32 MiB`, bounded to 16 entries / 64 MiB total), `URL.revokeObjectURL` (retaining revoked blobs for 15s and pinning active `readId` reads until `finish(readId)`), and `HTMLAnchorElement.prototype.click` (recording `anchor.download`), exposing `start(url)`, `poll(readId, offset)`, and `finish(readId)`.
  - `fun parseBlobBridgeResponse(rawEvaluateResult: String?): BlobBridgeResponse`: parses double-encoded JSON string returned by WebView `evaluateJavascript`.
- **`MainActivity.kt` Wiring**:
  - Injects `buildEditorDownloadHookScript(nonce)` on main-frame editor origin (`onPageStarted` rotating nonce + idempotent `onPageFinished` check).
  - `editorWebView.setDownloadListener(...)` classifies URL, captures `CookieManager.getInstance().getCookie(url)` on MainLooper for `HTTP_LOOPBACK`, executes streaming download onto `MediaStore.Downloads` (`Download/KuCode/`) on a bounded `downloadExecutor` (max 2 concurrent workers, queue 4, shut down on `onDestroy`), disables redirects on `HttpURLConnection`, respects `editorWebViewGeneration`, deletes `IS_PENDING` row on any failure, and shows non-blocking UI feedback.

### `AC-6` — CLI (`kucode-cli.cjs`) & VS Code Extension (`kucode-tools`)
- **`android/app/src/main/assets/kucode-cli.cjs`**:
  - Supports:
    - `kucode export <path> [--name <displayName>] [--mime <mimeType>]`
    - `kucode share <path> [--mime <mimeType>]`
    - `kucode android export <path> [--name <displayName>] [--mime <mimeType>]`
    - `kucode android share <path> [--mime <mimeType>]`
  - Resolves `<path>` with `path.resolve(rawPath)` (NO `realpathSync`, keeping symlink segments visible to Host Bridge's `NOFOLLOW_LINKS` check). Rejects missing path, NUL byte `\0`, empty `--name`/`--mime`, or unknown flags locally with exit `1`.
  - Calls `POST /api/v1/android/export` or `/share` with `120000` ms timeout, outputs JSON `{version: 1, ...}` to stdout, exits `0` on `exported`/`shared` and `1` on errors/failures, redacts `KUCODE_ADMIN_TOKEN` via `redactAdminToken(...)`, and emits zero filenames/paths/tokens to Flight Recorder.
- **`android/app/src/main/assets/kucode-tools/`**:
  - Keeps **exact 5 files** (`acp-client.js`, `acp-webview.js`, `extension.js`, `icon.svg`, `package.json`), `untrustedWorkspaces.supported === "limited"`, and zero references to `kucode-android`.
  - `package.json`: declares commands `kucode.exportToDownloads` and `kucode.shareViaAndroid` and registers both in `menus["explorer/context"]` with `"when": "!explorerResourceIsFolder && resourceScheme == file"`, `"group": "7_kucode_transfer@1"` / `"7_kucode_transfer@2"`.
  - `extension.js`: resolves `uri.fsPath` when `uri?.scheme === 'file' && typeof uri.fsPath === 'string'`, else falls back to `vscode.window.activeTextEditor?.document?.uri` (when `scheme === 'file'`); calls `callHost('POST', '/api/v1/android/export' | '/share', JSON.stringify({ path }), { contentType: 'application/json; charset=utf-8', timeoutMs: 120000 })`; shows `showInformationMessage` on success and `showErrorMessage` with `redactAdminToken` on failure.

### `AC-7` — `v0.13.0` (`versionCode = 22`) Parity & UI/Docs Alignment
- **6 Production Version Parity Targets (`0.13.0` / `versionCode = 22`) + CLI `User-Agent`**:
  1. `android/app/build.gradle.kts` (`versionCode = 22`, `versionName = "0.13.0"`)
  2. `android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt` (`RUNTIME_VERSION = "0.13.0-debian12-openvscode-1.109.5"`)
  3. `android/app/src/main/assets/kucode-tools/package.json` (`"version": "0.13.0"`)
  4. `android/app/src/main/assets/kucode-tools/extension.js` (`EXTENSION_VERSION = '0.13.0'` + literal `extensionVersion: '0.13.0'`)
  5. `android/app/src/main/assets/kucode-tools/acp-webview.js` (`|| '0.13.0'`)
  6. `android/app/src/main/assets/kucode-tools/acp-client.js` (`|| '0.13.0'`)
  - Plus `android/app/src/main/assets/kucode-cli.cjs`: `'User-Agent': 'KuCode-Doctor/0.13.0'`.
- **UI & Docs Alignment**:
  - `android/app/src/main/assets/boot.html`: update `#storageHint` to document `kucode export` / Explorer Export / WebView `Download...` (`Download/KuCode/` in Files by Google) and `kucode share` / Explorer Share Sheet alongside SAF (`KuCode` / `KuCode Logs`).
  - `PosixRuntimeConfig.buildWelcomeReadme()`: document `kucode export`, `kucode share`, Explorer context menu, and WebView `Download...` while keeping all existing `kucode doctor` / `kucode logs list` / `kucode logs show prev` text intact.
  - `spec.md` (§1.2(3) & §5.3): replace outdated `MANAGE_EXTERNAL_STORAGE` / `/android/sdcard` wording with `MediaStore.Downloads` (`Download/KuCode/`, 256 MiB), `FileProvider` + `ACTION_SEND` (100 MiB), WebView `DownloadListener` (32 MiB `blob:` / 256 MiB loopback HTTP), and `KuCodeDocumentsProvider` SAF (`NOFOLLOW_LINKS`, zero extra storage permissions).
  - `docs/aura-self-host-acceptance.md`: document `kucode export` & `kucode share` under `## CLI contracts` and add a new **`NOT RUN`** manual verification gate for `Download/KuCode/` / share sheet / WebView `Download...` while keeping `**Status: NOT RUN on XREAL AURA.**` and all Manual gates `NOT RUN`.

### `AC-8` — Physical XREAL AURA Real-Device Acceptance (`NOT RUN`)
- Recorded strictly as `NOT RUN` (`passed: false`, `verification: "manual-hardware"`) per `spec.md` §5.5 until verified on physical XREAL AURA hardware after `v0.13.0` release.

---

## 4. Scope Budget, Clean-Room Oracles, Disjoint Wave Plan & Rollback

### Scope Budget (`scopeLimits`)
- Estimated production delta: **~1,050–1,250 lines** across Kotlin, JS, XML, Gradle, and docs — well under `recommendedMaxProductionLines = 3000` and `recommendedMaxAnalysisPasses = 2`. Fits cleanly in **1 cohesive PR**.

### Clean-Room Oracle Test Targets (`S3a_ORACLE_TEST_GEN`)
1. `android/app/src/test/java/dev/koduki/kucode/oracle/AndroidDownloadsExportShareOracleTest.kt` (JVM small tests covering `AC-1`, `AC-2`, `AC-3`, `AC-4`, `AC-5`).
2. `android/app/src/test/java/dev/koduki/kucode/oracle/AndroidDownloadsExportShareMediumOracleTest.kt` (`@Category(MediumTest::class)` E2E covering `AC-4` loopback `LocalDiagnosticsServer` + auth/CSRF + zero-leakage telemetry).
3. `tests/oracle/android-downloads-export-share.oracle.test.cjs` (Node E2E & parity covering `AC-6` CLI/extension behavior + `AC-7` dynamic forward-compatible version parity `>= 0.13.0` / `>= 22` and UI/docs alignment, compliant with `no-hardcoded-exact-oracle-version`).

### Disjoint Implementation Wave Plan (`S3b_IMPL_WORKFLOW`)

| Wave | Worker | Tier (`model`) | Strictly Disjoint `owned_files` |
| --- | --- | --- | --- |
| **Wave 1** | **W1A: Pure-JVM Transfer & WebView Policies** | `complex` (`inherit`) | `android/app/src/main/java/dev/koduki/kucode/WorkspaceFileTransferPolicy.kt`, `android/app/src/main/java/dev/koduki/kucode/WebViewDownloadPolicy.kt`, `android/app/src/test/java/dev/koduki/kucode/WorkspaceFileTransferPolicyTest.kt`, `android/app/src/test/java/dev/koduki/kucode/WebViewDownloadPolicyTest.kt` |
| **Wave 1** | **W1B: `kucode-tools` Commands, Menus & Parity** | `standard` (`flash`) | `android/app/src/main/assets/kucode-tools/package.json`, `android/app/src/main/assets/kucode-tools/extension.js`, `android/app/src/main/assets/kucode-tools/acp-webview.js`, `android/app/src/main/assets/kucode-tools/acp-client.js`, `tests/kucode-extension.test.cjs` |
| **Wave 1** | **W1C: `kucode-cli.cjs` Export/Share & Parity** | `standard` (`flash`) | `android/app/src/main/assets/kucode-cli.cjs`, `tests/kucode-android.test.cjs` |
| **Wave 2** | **W2A: Host Bridge, Share Sheet & MainActivity WebView** | `complex` (`inherit`) | `android/app/src/main/java/dev/koduki/kucode/AndroidHostBridge.kt`, `android/app/src/main/java/dev/koduki/kucode/PosixRuntimeManager.kt`, `android/app/src/main/java/dev/koduki/kucode/MainActivity.kt`, `android/app/src/main/res/xml/diagnostic_share_paths.xml`, `android/app/src/test/java/dev/koduki/kucode/AndroidInstallPolicyTest.kt` |
| **Wave 2** | **W2B: Remaining `v0.13.0` Parity & UI/Docs Alignment** | `standard` (`flash`) | `android/app/build.gradle.kts`, `android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt`, `android/app/src/main/assets/boot.html`, `spec.md`, `docs/aura-self-host-acceptance.md`, `android/app/src/test/java/dev/koduki/kucode/PosixRuntimeConfigTest.kt`, `android/app/src/test/java/dev/koduki/kucode/VsCodeExtensionAssetTest.kt` |

### Delivery & Rollback Plan
- **Delivery**: After green CI & Codex review, squash-merge PR to `main`, verify `CI / CD` on `main`, create and push annotated tag `v0.13.0`, and verify GitHub Release asset publication (`S7_POST_DEPLOY_VERIFY`).
- **Rollback**: Revert the squash-merge commit on `main` (and delete tag / GitHub Release `v0.13.0` if rollback is needed immediately after release). Zero schema changes or destructive migrations are applied to persistent `/workspace`, `/root`, `runtime/rootfs`, or SDK caches.
