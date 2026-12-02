# Feature Spec: Real-Device Diagnostics Fixes (ACP WebView CSP, OAuth URL Redaction & Benign Triage)

- **Slug**: `diagnostics-csp-redactor-triage`
- **Branch**: `fix/diagnostics-csp-redactor-triage`
- **Delivery Target**: `merge-only` (squash merge to `main`, delete branch, no release tag)
- **Allowed Protected Paths**: None (`[]`)

---

## 1. Problem Statement & Real-Device Evidence

A 24-minute Flight Recorder diagnostic bundle from a physical XREAL Android XR Puck (`axrpuck`, `dev.koduki.kucode.debug 0.10.1-debug`, commit `90556e8`) revealed:
1. **ACP WebView CSP Violation (6 `ERROR` events, 3 per panel open)**:
   `AcpChatViewProvider.buildWebviewHtml()` enforces a strict CSP (`style-src ${cspSource} 'nonce-${nonce}';`) without `'unsafe-inline'`, yet emits three inline HTML `style="..."` attributes (`#setupDesc`, `#permTitle`, `#stopBtn`). Chromium WebView blocks all three, causing `#stopBtn` ("停止") to appear visible on initial load and stripping styles from `#setupDesc` and `#permTitle`.
2. **OAuth Query Parameter Leakage in External Browser Logs**:
   When launching Google OAuth via `POST /open-url` and `SessionTelemetryManager.recordExternalBrowserLaunch`, query parameters such as `state`, `client_id`, `code_challenge`, `redirect_uri`, and `scope` were logged verbatim in `events.head.jsonl` / AI diagnostic bundles. `LogRedactor.QUERY_SECRET_REGEX` (and its mirror in `acp-webview.js`) also lacked OAuth/PKCE parameter keys (`code_challenge`, `code_verifier`, `nonce`, `login_hint`, `session_state`, `device_code`, `user_code`, `oauth_token`, `oauth_verifier`).
3. **High Benign Alert Noise in Flight Recorder Triage**:
   Harmless Chromium WebView / OpenVSCode Web messages (Web shutdown lifecycle notice, unsupported `Permissions-Policy` features, OpenVSCode same-origin iframe/worker sandbox notices, and `toggleFullScreen(): requestFullscreen failed`) flooded `events.alerts.jsonl` as `ERROR`/`WARN`, obscuring genuine anomalies.

---

## 2. Goals & Non-Goals

### Goals
1. Eliminate all inline HTML `style="..."` attributes from `AcpChatViewProvider.buildWebviewHtml()` in `android/app/src/main/assets/kucode-tools/acp-webview.js` while keeping strict CSP (`style-src ${cspSource} 'nonce-${nonce}';`) intact and ensuring `#stopBtn` is hidden by default and toggled properly during prompting.
2. Extend `LogRedactor` (`LogRedactor.kt`) and `redactErrorMessage` (`acp-webview.js`) to redact OAuth/PKCE/auth query parameters (`code_challenge`, `code_verifier`, `nonce`, `login_hint`, `session_state`, `device_code`, `user_code`, `oauth_token`, `oauth_verifier`) while preserving existing `LogRedactorTest` contract (`state=ok` unredacted in generic `LogRedactor.redact`).
3. Add `LogRedactor.redactExternalBrowserUrl(rawUrl: String): String` and apply it in `LocalDiagnosticsServer` (`POST /open-url` audit log) and `SessionTelemetryManager.recordExternalBrowserLaunch` so external browser launch logs strip all query/fragment parameters (including `state` and `client_id`) and record only `origin + path` (with `?[REDACTED]` marker when query/fragment was present).
4. Extend `SessionLogStore.classifyBenignReason(message: String)` with 4 confirmed harmless XREAL AURA / OpenVSCode Web / Chromium WebView patterns while keeping `[unhandledrejection]`, `Unable to read file ... (Canceled: Canceled)`, CSP violations, and real errors as alerts.

### Non-Goals
- Modifying `boot.html` (no CSP meta tag, zero real-device CSP errors).
- Implementing `WebChromeClient.onShowCustomView` fullscreen support in `MainActivity.kt`.
- Modifying `SCHEMA_VERSION` (`kucode-session-v1`), `runtime-assets.lock.json`, or any protected boundary files.
- Bumping release version or publishing a `v*` GitHub Release tag (`deployTarget: "merge-only"`).
- Claiming physical XREAL AURA real-device re-verification from Linux CI/JVM/Node tests (remains `NOT RUN`).

---

## 3. Public Contracts & Behavioral Requirements

### 3.1 ACP WebView CSP Compliance (`android/app/src/main/assets/kucode-tools/acp-webview.js`)
- `AcpChatViewProvider.prototype.buildWebviewHtml(webview)` MUST retain the strict CSP meta tag:
  `default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';`
  and MUST NOT contain `'unsafe-inline'` or `'unsafe-hashes'`.
- The HTML markup outside `<script ...>...</script>` MUST NOT contain any inline `style="..."` or `style='...'` attribute on any element (including `#setupDesc`, `#permTitle`, and `#stopBtn`).
- The `<style nonce="${nonce}">` block MUST define CSS rules covering:
  - `#setupDesc` (or its class): `font-size: 12px`, muted color (`#9ca3af` / `var(--muted)`), `white-space: pre-wrap`.
  - `#permTitle` (or its class): warning color (`#fbbf24` / `var(--warn)`), `font-weight: 600`.
  - `#stopBtn`: hidden by default (`display: none`), and shown when prompting is active (via CSS class toggle e.g. `#stopBtn.visible { display: inline-block; }` and `stopBtn.classList.toggle('visible', Boolean(active))`, ensuring `setPromptingUi(true)` visibly reveals `#stopBtn` and `setPromptingUi(false)` hides it without relying on inline `style=""` fallback to `display: none`).

### 3.2 OAuth Redaction & External Browser URL Sanitization
- **`LogRedactor.redact(raw: String, extraSecrets: Collection<String> = emptyList()): String`** (`android/app/src/main/java/dev/koduki/kucode/LogRedactor.kt`):
  - MUST redact values for query/fragment parameters (case-insensitive):
    `tkn`, `token`, `access_token`, `refresh_token`, `id_token`, `client_secret`, `code`, `api_key`, `apikey`, `key`, `secret`, `password`, `passwd`, `x-amz-signature`, `x-amz-security-token`, `code_challenge`, `code_verifier`, `nonce`, `login_hint`, `session_state`, `device_code`, `user_code`, `oauth_token`, `oauth_verifier`.
  - MUST NOT redact benign `state=ok` in generic `LogRedactor.redact(...)` calls (preserving existing `LogRedactorTest` contract).
- **`LogRedactor.redactExternalBrowserUrl(rawUrl: String): String`**:
  - Given an `http` or `https` URL with a query string and/or fragment (e.g., `https://accounts.google.com/o/oauth2/auth?client_id=123&code_challenge=abc&state=xyz#frag`), returns `scheme://authority/path?[REDACTED]` (e.g., `https://accounts.google.com/o/oauth2/auth?[REDACTED]`) with ZERO query or fragment values leaked (including `state`, `client_id`, `code_challenge`, `redirect_uri`, `scope`).
  - Given an `http` or `https` URL with NO query and NO fragment (e.g., `https://github.com/login/device`), returns `https://github.com/login/device` unchanged (with any embedded userinfo password redacted via `LogRedactor.redact`).
  - Given an `http` or `https` URL with a non-default port (e.g., `https://example.com:8443/auth?state=secret`), preserves the port (`https://example.com:8443/auth?[REDACTED]`).
  - Given a malformed/non-parseable string, falls back safely to stripping any `?`/`#` suffix (appending `?[REDACTED]` if stripped) and passing through `LogRedactor.redact(...)`.
- **`LocalDiagnosticsServer` (`POST /open-url`)**:
  - Passes the original unredacted `targetUrl` to `onOpenExternalUrl(targetUrl)` so browser launch succeeds.
  - Passes `LogRedactor.redactExternalBrowserUrl(targetUrl)` to `audit(code, ...)` so no OAuth query parameters appear in `host.api` audit events.
- **`SessionTelemetryManager.recordExternalBrowserLaunch`**:
  - Uses `LogRedactor.redactExternalBrowserUrl(rawUri)` when recording `android.intent` events (`Opened/Failed to open external browser via ...`).
- **`acp-webview.js` (`redactErrorMessage`)**:
  - Redacts the same extended OAuth query/fragment parameter list (`code_challenge`, `code_verifier`, `nonce`, `login_hint`, `session_state`, `device_code`, `user_code`, `oauth_token`, `oauth_verifier`) in addition to existing keys.

### 3.3 Flight Recorder Benign Noise Classification (`android/app/src/main/java/dev/koduki/kucode/SessionLogStore.kt`)
- `SessionLogStore.classifyBenignReason(message: String): String?` MUST classify the following 4 patterns as benign (returning a non-null string starting with `"benign: "`):
  1. Message containing `"Long running operations during shutdown are unsupported in the web"` (case-insensitive).
  2. Message matching `Unrecognized feature: '(usb|serial|hid|local-network-access)'` (case-insensitive).
  3. Message containing `"An iframe which has both allow-scripts and allow-same-origin for its sandbox attribute can escape its sandboxing"` OR `"The web worker extension host is started in a same-origin iframe"` (case-insensitive).
  4. Message containing `"toggleFullScreen(): requestFullscreen failed"` (case-insensitive).
- When recorded via `SessionLogStore.recordEvent(EventLevel.ERROR / EventLevel.WARN, ...)`, messages matching any of the 4 patterns MUST be downgraded to `INFO` with `benignNote` populated, increment `benignNoiseCount`, and NOT increment `errorCount`/`warnCount` or appear in `events.alerts.jsonl`.
- `SessionLogStore.classifyBenignReason(message)` MUST return `null` (preserving alert severity) for:
  - `"[unhandledrejection] [object Event]"`
  - `"Error: Unable to read file 'vscode-remote://127.0.0.1:18766/workspace/.vscode/settings.json' (Canceled: Canceled)"`
  - `"Applying inline style violates the following Content Security Policy directive ..."`
  - `"An unknown error occurred. Please consult the log for more details."`

---

## 4. Clean-Room Oracle Test Plan (`S3a`)

- **Node Oracle**: `tests/oracle/diagnostics-csp-redactor-triage.oracle.test.cjs`
  - Covers `AC-1` (strict CSP, zero inline `style=` attributes in `buildWebviewHtml`, CSS rules for `#setupDesc`/`#permTitle`/`#stopBtn`, and prompting UI visibility toggle without inline style fallback bug) and `AC-2` (`acp-webview.js` OAuth error redaction parity via `AcpChatViewProvider` turn error span reporting).
- **Kotlin Oracle**: `android/app/src/test/java/dev/koduki/kucode/oracle/DiagnosticsTriageOracleTest.kt`
  - Covers `AC-3` (`LogRedactor.redact` OAuth PKCE/auth params + `state=ok` preservation + `LogRedactor.redactExternalBrowserUrl`), `AC-4` (`LocalDiagnosticsServer` `/open-url` end-to-end audit redaction while preserving full URL passed to `onOpenExternalUrl`), and `AC-5` (`SessionLogStore.classifyBenignReason` + `recordEvent` downgrading for the 4 new patterns and non-benign alert preservation).
- **Hardware Gate**: `AC-6` (physical XREAL AURA device verification) recorded as `NOT RUN`.

---

## 5. Layer & File Ownership Plan (`S3b`)

- **Wave 1 (Parallel, 2 `standard` / `flash` workers with strictly disjoint file ownership)**:
  - **Worker A (JS Extension)**:
    - `android/app/src/main/assets/kucode-tools/acp-webview.js`
    - `tests/kucode-acp.test.cjs` (optional unit test additions)
  - **Worker B (Kotlin Host & Telemetry)**:
    - `android/app/src/main/java/dev/koduki/kucode/LogRedactor.kt`
    - `android/app/src/main/java/dev/koduki/kucode/LocalDiagnosticsServer.kt`
    - `android/app/src/main/java/dev/koduki/kucode/SessionTelemetryManager.kt`
    - `android/app/src/main/java/dev/koduki/kucode/SessionLogStore.kt`
    - `android/app/src/test/java/dev/koduki/kucode/LogRedactorTest.kt` (optional unit test additions)
    - `android/app/src/test/java/dev/koduki/kucode/SessionLogStoreTest.kt` (optional unit test additions)

---

## 6. Rollback Plan

- `git revert <merge-commit>` cleanly restores prior `acp-webview.js`, `LogRedactor.kt`, `LocalDiagnosticsServer.kt`, `SessionTelemetryManager.kt`, and `SessionLogStore.kt` with zero impact on persistent user data (`runtime/rootfs`, `/root`, `/workspace`, SDK caches) or `kucode-session-v1` schema compatibility.
