# Specification: ACP Multi-Agent Session Hub & Mission Control UX (`acp-multi-agent-hub`)

- **Slug:** `acp-multi-agent-hub`
- **Target Release:** `v0.11.0` (`versionCode = 18`, `RUNTIME_VERSION = "0.11.0-debian12-openvscode-1.109.5"`)
- **Delivery Target:** `release-tag` (squash merge to `main`, push annotated tag `v0.11.0`, verify GitHub Release APK/AAB artifacts)
- **Baseline:** KuCode `0.10.6` (`versionCode = 17`, ADR-0005, ADR-0006, ADR-0011, ADR-0012, ADR-0013, `spec.md` §1.2 & §5)
- **Allowed Protected Path Unlocks:** `[]` (none)

---

## 1. Goals

Upgrade KuCode's built-in ACP (`kucode-tools`) from a single-process chat panel into a **local central multi-agent session hub inside KuCode** with modern agent-first UX, optimized for XREAL AURA / OpenVSCode (`#000000` OST pure-black, strict nonce CSP, physical keyboard):

1. **Decoupled Concurrent ACP Execution Hub (`AcpSessionManager`)**:
   - Separate agent process execution from UI view lifecycles so multiple ACP sessions (across `antigravity`, `copilot`, `gemini`, `claude`, `codex`, `opencode`, and custom agents) run concurrently in the background without killing active turns when switching sessions, opening/closing panels, or starting parallel tasks.
   - Support ACP protocol `session/resume` and `session/close` (capability-gated) alongside `session/load`, `session/list`, and `local_handoff`.
   - Enforce a bounded process pool (`kucode.acp.maxConcurrentSessions`, default `4`, range `1..8`, `scope: "application"`, `restricted: true`) with LRU hibernation of oldest `idle` / `completed_unread` sessions only when capacity is reached—never evicting `running`, `awaiting_approval`, queued, or visible sessions.
2. **Shared-Workspace Concurrency Safety & Overlap Conflict Guard (No Git Worktrees)**:
   - Run all sessions on the shared `/workspace` protected by a per-canonical-`safePath` async write mutex (`withWriteLock`) and lexicographically ordered multi-file undo locking.
   - Track touched/edited files across live and unread sessions, emit real-time `⚠ Overlap` conflict markers on affected files/sessions, and fail-closed escalate `permissionMode === 'auto'` writes targeting files claimed by another `running` / `awaiting_approval` session (`overlapping_session_edit`) to manual approval.
3. **Agent-First Right Sidebar UX (`kucode.acpChatView`)**:
   - **Live Session Strip** (`#sessionStrip`): Compact pill switcher showing live/unread sessions when 2+ sessions are active or unread, with 0ms warm focus switching (`focusSession`) and per-session preserved drafts, queues, permissions, and snapshots.
   - **Cross-Session Approval Triage Bar** (`#triageBar`): Surfaces background `awaiting_approval` requests from non-focused sessions at the top of the panel with one-click `Jump`, `Allow Once`, and `Reject`, plus global shortcut `Alt+J` (`kucode.jumpToWaitingAcpSession`).
   - **Filterable & Searchable Sessions Hub** (`#historyPanel`): Replaces passive history with live+persisted filtering (`All` / `Active` / `Waiting` / `Unread` / `History`), agent filter, keyword search, 1-line live activity preview, `⚠ Overlap` indicator, `Stop` / `Close`, `Fork` (`forkSession`), and `↗ Handoff` (`handoffSession`) to transfer redacted context into a target agent's composer draft for human review before sending.
4. **Wide Editor Mission Control (`AcpMissionControlPanel`) & Live StatusBar Telemetry**:
   - Editor-area `WebviewPanel` (`kucode.openAgentMissionControl`, `Ctrl+Shift+A`, `editor/title` action) featuring a left **Fleet Inbox** (grouped by Needs Approval / Running / Completed Unread / Idle & Saved), **Parallel Task Launcher**, **Cross-Session Triage Bar**, and **Single / 2-Pane Parallel Split View** to observe and steer two live sessions side by side.
   - Dedicated VS Code `StatusBarItem` (`Alignment.Left, 99`) summarizing live fleet telemetry (`running` / `waiting` / `done` counts) that jumps directly to the next `awaiting_approval` session when approvals are pending, or opens Mission Control otherwise.
5. **Release Metadata & Asset Constraints (`v0.11.0`, `versionCode = 18`)**:
   - Bump version consistently across `android/app/build.gradle.kts`, `PosixRuntimeConfig.kt`, `kucode-tools/package.json`, `extension.js`, `acp-webview.js`, and `acp-client.js`.
   - Keep `VsCodeExtensionAsset.ASSET_FILES` fixed at the existing 5 files (`icon.svg`, `package.json`, `extension.js`, `acp-client.js`, `acp-webview.js`) by sharing pure-DOM UI helpers inside `acp-webview.js`.

---

## 2. Non-Goals

- Do **NOT** create or manage Git worktrees; all concurrent sessions operate in the workspace root protected by the path mutex and overlap conflict guard.
- Do **NOT** integrate external `agy remote-control` daemon/cloud relay wrappers; all orchestration stays strictly local inside `kucode-tools`.
- Do **NOT** add a 6th file under `android/app/src/main/assets/kucode-tools/` or modify `VsCodeExtensionAsset.ASSET_FILES`.
- Do **NOT** add external npm dependencies or touch `.github/workflows/**`, `scripts/guards/**`, `.agents/**`, `runtime-assets.lock.json`, `proguard-rules.pro`, or `network_security_config.xml`.
- Do **NOT** weaken Workspace Trust, `scope: "application"` / `restricted: true` enforcement, `resolveSafeWorkspacePath`, `LogRedactor`/`redactSensitiveText`, or `kucode-tools` <-> `kucode-android` isolation.

---

## 3. Public Contracts & Interfaces

### 3.1 Extension Manifest (`android/app/src/main/assets/kucode-tools/package.json`)
- `"version": "0.11.0"`
- Preserve `"capabilities.untrustedWorkspaces.supported": "limited"`, `contributes.viewsContainers.activitybar` (`kucode`), `contributes.views.kucode` (`kucode.acpChatView`, `kucode.menuView`), and existing commands/keybindings/menus.
- **New `contributes.commands`**:
  - `{ "command": "kucode.openAgentMissionControl", "title": "KuCode: AI エージェント Mission Control を開く", "icon": "$(layout)" }`
  - `{ "command": "kucode.jumpToWaitingAcpSession", "title": "KuCode: 承認待ち ACP セッションへ移動" }`
  - `{ "command": "kucode.prevAcpSession", "title": "KuCode: 前の ACP セッションへ切替" }`
  - `{ "command": "kucode.nextAcpSession", "title": "KuCode: 次の ACP セッションへ切替" }`
- **New `contributes.keybindings`** (preserving `ctrl+c` unbound in `terminalFocus`):
  - `{ "command": "kucode.jumpToWaitingAcpSession", "key": "alt+j" }`
  - `{ "command": "kucode.openAgentMissionControl", "key": "ctrl+shift+a" }`
  - `{ "command": "kucode.prevAcpSession", "key": "ctrl+alt+[" }`
  - `{ "command": "kucode.nextAcpSession", "key": "ctrl+alt+]" }`
- **`contributes.menus["editor/title"]`**:
  - Add `{ "command": "kucode.openAgentMissionControl", "group": "navigation@997" }` alongside `kucode.toggleAcpChat` (`navigation@998`) and `kucode.openMenu` (`navigation@999`).
- **New `contributes.configuration.properties["kucode.acp.maxConcurrentSessions"]`**:
  ```json
  {
    "type": "integer",
    "scope": "application",
    "restricted": true,
    "default": 4,
    "minimum": 1,
    "maximum": 8,
    "description": "同時に接続維持する ACP エージェントセッション数の上限 (1〜8、超過時は待機中の古いセッションを自動ハイバネート)"
  }
  ```
- Existing `kucode.acp.{defaultAgent,permissionMode,agents}` MUST remain `"scope": "application"`, `"restricted": true`.

### 3.2 Android Runtime & Settings (`build.gradle.kts`, `PosixRuntimeConfig.kt`, `RuntimeInstaller.kt`)
- `android/app/build.gradle.kts`: `versionCode = 18`, `versionName = "0.11.0"`.
- `PosixRuntimeConfig.kt`:
  - `const val RUNTIME_VERSION = "0.11.0-debian12-openvscode-1.109.5"`.
  - `buildMinimalVsCodeSettingsObject()` appends `"kucode.jumpToWaitingAcpSession"`, `"kucode.openAgentMissionControl"`, `"kucode.prevAcpSession"`, `"kucode.nextAcpSession"` **after** `"kucode.toggleAcpChat"` inside `"terminal.integrated.commandsToSkipShell"` (preserving order `kucode.terminalCopy`, `kucode.terminalPaste`, `kucode.toggleAcpChat`, ...).
- `RuntimeInstaller.kt`:
  - `ensureMachineVsCodeSettings` performs a one-time idempotent additive migration gated by `<vscodeDataDir>/.migrated-acp-hub-commands-v0110`: if marker is absent and `user/Machine/settings.json` is valid strict JSON with an array `"terminal.integrated.commandsToSkipShell"`, appends any missing commands among `["kucode.toggleAcpChat", "kucode.jumpToWaitingAcpSession", "kucode.openAgentMissionControl", "kucode.prevAcpSession", "kucode.nextAcpSession"]` without overwriting user-added entries, never mutates JSONC or `user/User/settings.json`, and writes the marker.

### 3.3 `acp-client.js` Public Exports & Protocol Contract
Preserves all existing exports and adds:
- `extractToolCandidatePaths(params, workspaceRoot)` -> `{ rawPaths: string[], safePaths: string[], hasPathError: boolean }`:
  - Extracts normalized candidate paths from `params.toolCall.locations` and `params.toolCall.rawInput` (`PATH_INPUT_KEYS`, supporting `file://` local URI decoding and rejecting non-local schemes), resolving valid paths via `resolveSafeWorkspacePath(workspaceRoot, raw)` into canonical `safePaths` and setting `hasPathError = true` if any path escapes workspace or uses a symlink escape. Reused by `classifyAutoApprove` and `AcpSessionManager`.
- `AcpSessionClient`:
  - Default `clientVersion`: `'0.11.0'`.
  - Constructor accepts optional `withWriteLock`: `async (safePath, fn) => await fn()`.
  - `_handleWriteTextFile(params)` resolves `safePath = resolveSafeWorkspacePath(this.workspaceRoot, params.path)`, checks byte limit, and executes the snapshot + write inside `await this.withWriteLock(safePath, async () => { const lockedPath = resolveSafeWorkspacePath(this.workspaceRoot, params.path); ... })`.
  - `supportsResumeSession()`: returns `Boolean(this.agentCapabilities && (this.agentCapabilities.resumeSession === true || (this.agentCapabilities.sessionCapabilities && this.agentCapabilities.sessionCapabilities.resume)))`.
  - `supportsCloseSession()`: returns `Boolean(this.agentCapabilities && (this.agentCapabilities.closeSession === true || (this.agentCapabilities.sessionCapabilities && this.agentCapabilities.sessionCapabilities.close)))`.
  - `resumeSession(sessionId)`: sends `'session/resume'` `{ sessionId: String(sessionId), cwd: this.workspaceRoot, mcpServers: [] }`; throws Error with `err.code = 'UNSUPPORTED_CAPABILITY'` if `!supportsResumeSession()`.
  - `closeSession(sessionId)`: sends `'session/close'` `{ sessionId: String(sessionId) }`; throws Error with `err.code = 'UNSUPPORTED_CAPABILITY'` if `!supportsCloseSession()`.
  - `connect(options = {})`: accepts `{ resumeSessionId?, fallbackToNew? }`.
    - When `resumeSessionId` is truthy:
      1. If `supportsResumeSession()`, try `session/resume` -> returns `{ ..., loadedSession: true, resumedMethod: 'resume' }`.
      2. Else (or if `session/resume` fails with a non-auth error) if `supportsLoadSession()`, try `session/load` -> returns `{ ..., loadedSession: true, resumedMethod: 'load' }`.
      3. Else (or if both fail with non-auth errors and `fallbackToNew === true`), fall back to `session/new` -> returns `{ ..., loadedSession: false, resumedMethod: null }`.
    - Never swallows `-32000` / `isAuthRequiredError(err)` errors.

### 3.4 `acp-webview.js` Public Exports & Contracts
Exports: `{ AcpChatViewProvider, AcpSessionStore, AcpSessionManager, AcpMissionControlPanel, getConfiguredAgents, normalizePermissionOptionKind, selectAllowOptionForMode, formatAutoFallbackReason, redactSensitiveText, redactErrorMessage }`.

#### 3.4.1 `AcpSessionStore`
- Default `maxSessions` **MUST remain `30`** (`maxTurnsPerSession = 40`).
- Preserves atomic `.tmp.<pid>.<seq>` writes, crash recovery (`streaming` -> `interrupted`), `redactSensitiveText` on all persisted text fields, `listSessions`, `getSession`, `getLastActiveSession`, `upsertSession`, `deleteSession`, `buildHandoffContext`, and `flush()`.
- Preserves optional redacted relationship metadata on session records: `forkedFromLocalId?: string`, `handoffFromLocalId?: string`, `handoffFromAgentId?: string`.

#### 3.4.2 `formatAutoFallbackReason(reasonCode)`
- Adds `case 'overlapping_session_edit':` returning a localized message containing `(overlapping_session_edit)` (e.g., `'別セッションが編集中のファイルのため手動承認が必要です (overlapping_session_edit)'`).

#### 3.4.3 `AcpSessionManager` (`EventEmitter`)
- Constructor: `new AcpSessionManager({ reportHostEvent, reportHostSpan, writeHostClipboard, extensionVersion = '0.11.0', extensionContext?, snapshotProvider?, storageFilePath?, sessionStore? })`.
- **Unified 7-State Machine**: `'disconnected' | 'connecting' | 'idle' | 'running' | 'awaiting_approval' | 'completed_unread' | 'error'`.
  - Completing a turn (`turnEnd`) transitions to `'idle'` if the session is currently focused in the Sidebar or visible in an open Mission Control pane, or `'completed_unread'` if running strictly in the background; viewing/focusing a `'completed_unread'` session clears unread back to `'idle'`.
- **Bounded Pool & Admission/Eviction Rules**:
  - `getMaxConcurrentSessions()` reads `kucode.acp.maxConcurrentSessions` via `getApplicationSetting(cfg, 'acp.maxConcurrentSessions', 4)`, clamped integer `[1, 8]` (never overridden by workspace settings).
  - Active slot count counts all sessions with `slotReserved === true || client !== null`.
  - Synchronous slot reservation (`slotReserved = true`) occurs BEFORE `await client.connect(...)`.
  - When `activeSlots >= maxConcurrentSessions`, evict the oldest (lowest `lastInteractionAt`) evictable session (`client !== null`, `state` in `['idle', 'completed_unread']` (or `error` only if no `idle`/`completed_unread` exists), `promptQueue.length === 0`, NOT `running`, NOT `awaiting_approval`, NOT `connecting`, NOT focused in Sidebar or visible in Mission Control split panes). Before disconnecting, flush session state to `AcpSessionStore` and send `session/close` if `supportsCloseSession()` is true; preserve `completed_unread` badge across hibernation.
  - If no evictable session exists (`freeSlots + evictableCandidates.length < requiredSlots`), throw an Error with `err.code = 'POOL_CAPACITY_EXCEEDED'` without killing any running, awaiting-approval, queued, or visible session.
- **Acyclic Lock / Async Serialization DAG**:
  1. Level 1: Synchronous Pool Admission / Slot Reservation.
  2. Level 2: Per-session monotonic `sessionGen` and `turnGen` guards.
  3. Level 3: Per-canonical-`safePath` FIFO async write mutex (`withPathWriteLock(safePath, fn)`). `undoTurnChanges` acquires locks for all changed files in **lexicographically sorted `safePath` order** before verifying `afterContent` and restoring/unlinking atomically.
  4. Level 4: `AcpSessionStore._writeChain` disk serialization (never acquires Levels 1–3).
- **Overlap Conflict Guard (Shared Workspace)**:
  - Each session tracks `writtenPaths` (canonical `safePath`s modified via `fs/write_text_file` in active/unread turns, cleared on full turn Undo, Keep, `newSession`, `disconnectSession`, or `deleteSession`) and `activeMutatingPaths` (during in-flight `edit`/`move` permission or `tool_call`).
  - `_handlePermissionFromAgent`: checks `vscode.workspace.isTrusted !== false` per request; when `permissionMode === 'auto'` and `classifyAutoApprove` allows `edit` or `move`, extracts `safePaths` via `extractToolCandidatePaths`. If any `safePath` appears in another session's `writtenPaths` or `activeMutatingPaths` (where the other session is `'running'`, `'awaiting_approval'`, or `'completed_unread'`), overrides `autoCheck = { allowed: false, reason: 'overlapping_session_edit' }`, marks overlap on both sessions, emits `fleetChanged`, and emits a manual `permissionRequest`.
  - `_handleWriteTextFile`: inside `withPathWriteLock`, records `safePath` in `session.writtenPaths`, detects overlap with any other session's `writtenPaths` / `activeMutatingPaths`, updates `overlapFiles` (`relPath`s) on affected sessions, and emits `fleetChanged`.
  - `undoTurnChanges`: if another session edited the file after the turn finished (`currentContent !== entry.afterContent`), rejects Undo atomically with an error message without clobbering the later edit.
- **Cross-Agent Fork & Handoff**:
  - `forkSession(sourceLocalId, { targetAgentId?, connectNow? })`: clones redacted turns and metadata into a new session (`forkedFromLocalId = sourceLocalId`), optionally targeting a different agent, keeping the source session untouched.
  - `handoffSession(sourceLocalId, targetAgentId)`: creates a new session for `targetAgentId` (`handoffFromLocalId = sourceLocalId`, `handoffFromAgentId = source.agentId`), constructs redacted `buildHandoffContext(source)` as a pending attachment / `pendingHandoffContext` and prepares a prefill review prompt (`prefillPrompt`) so the user can inspect/edit before sending (does **NOT** auto-send).
- **Parallel Batch Launch**:
  - `launchParallelTasks(tasks)`: `tasks` is array of `{ agentId, prompt, permissionMode? }`. Rechecks Workspace Trust; validates atomically `freeSlots + evictable.length >= tasks.length` (throws `POOL_CAPACITY_EXCEEDED` on shortage without spawning partial sessions), then creates, connects, and dispatches prompts concurrently across sessions.
- **Core Public Methods** (all state-mutating / process-spawning methods recheck `vscode.workspace.isTrusted !== false`):
  - `createSession({ agentId?, permissionMode?, title?, focus? })`
  - `connectSession(localId, { forceReconnect?, resumeSessionId?, fallbackToNew? })`
  - `disconnectSession(localId)`
  - `deleteSession(localId)`
  - `sendPrompt(localId, rawText, explicitAttachmentsOverride?)`
  - `cancelSession(localId)`
  - `resolvePermission(permId, optionId)` (resolves pending permission across **any** session for triage)
  - `switchPermissionMode(localId, mode, { persist? })`
  - `setAgentForSwitch(currentLocalId, nextAgentId)` (if current session is `running`, `awaiting_approval`, or has `promptQueue.length > 0`, leaves it alive in the background pool and creates/focuses a new session for `nextAgentId`; if current session is `idle` / `disconnected` / `error` with empty queue, disconnects/hibernates it and connects `nextAgentId` preserving `[AC-5]` compatibility)
  - `reopenSession(localId, options?)` (if already live with `client !== null`, focuses in-place without respawning; otherwise attempts `session/resume` -> `session/load` -> `local_handoff`)
  - `openTurnDiff(localId, turnId, requestedPath)`, `undoTurnChanges(localId, turnId)`, `keepTurnChanges(localId, turnId)`
  - `setDraftText(localId, text)`, `setSidebarFocus(localId, visible)`, `setMissionControlVisibility(visible, paneSessionIds)`
  - `getWaitingSessions()`, `getNextWaitingSession(afterLocalId?)`, `listFleetSummaries()`, `getSessionSnapshot(localId)`, `getFleetStatusSummary()` -> `{ totalCount, liveCount, runningCount, waitingCount, unreadCount, overlapCount, maxConcurrentSessions, waitingSessions }`, `dispose()`.

#### 3.4.4 `AcpChatViewProvider` (Right Sidebar)
- Constructor: `new AcpChatViewProvider(options)` — if `options.sessionManager` is passed, uses it (`ownsSessionManager = false`); otherwise constructs internal `AcpSessionManager(options)` (`ownsSessionManager = true`).
- Preserves **all** legacy property proxies (`sessionStore`, `activeAgentId`, `permissionMode`, `isPrompting`, `promptQueue`, `_turnCancelled`, `activeTurnId`, `activeTurnRecord`, `turnSnapshots`, `toolCallMetadataCache`, `evictedUnsafeToolCallIds`, `evictedUnsafeOverflow`, `modes`, `configOptions`, `availableCommands`, `sessionTitle`, `pendingAttachments`, `currentLocalSessionId`, `currentSessionTurns`, `client`, `pendingPermissions`) and internal method proxies (`_handlePermissionFromAgent`, `_recordPreTurnSnapshot`, `_undoTurnChanges`, `_setCachedToolCallMeta`, `_getCachedToolCallMeta`, `_disconnectClient`, `_sendPrompt`, `_ensureConnected`, `_reopenSession`, `_openTurnDiff`) delegating to `this.sessionManager` + `focusedSessionId` so all existing unit and oracle tests remain 100% compatible.
- `webviewView.onDidDispose`: detaches UI (`setSidebarFocus(focusedSessionId, false)`); disposes `sessionManager` ONLY when `ownsSessionManager === true`.
- **New/Updated Webview Messages**:
  - Webview -> Extension: `focusSession` (`{ localId }`), `newParallelSession` (`{ agentId?, permissionMode? }`), `stopSession` (`{ localId }`), `closeSession` (`{ localId }`), `forkSession` (`{ localId, targetAgentId? }`), `handoffSession` (`{ localId, targetAgentId }`), `triagePermission` (`{ permId, optionId, jump? }`), `updateDraft` (`{ text }`), `keepTurnChanges` (`{ turnId }`), `openMissionControl` (`{ mode?, focusSessionId? }`), `jumpToWaiting`.
  - Extension -> Webview: `bootstrap` (adds `focusedSessionId`, `fleet`, `draftText`, `overlapFiles`), `fleetUpdate` (`{ sessions, waitingCount, runningCount, unreadCount, overlapCount, maxConcurrentSessions, focusedSessionId, waitingItems }`), `sessionFocused` (`{ session, draftText, overlapFiles, queue, attachments, modes, configOptions, permissionMode, connected, agentId, sessionTitle }`), `triageUpdate` (`{ items }`), `overlapWarning` (`{ localId, files }`).
  - Existing streaming messages (`turnStart`, `sessionUpdate`, `turnEnd`, `turnError`, `turnChanges`, `permissionRequest`, `status`, `modes`, `configOptions`, `queue`, `attachments`) are posted ONLY when `event.localId === this.focusedSessionId`.
- **Sidebar HTML/CSP/DOM Contract (`buildWebviewHtml(webview)`)**:
  - Strict nonce CSP `default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';` with **exact single `<script nonce="${nonce}">`**, zero HTML `style="..."` attributes, zero `.innerHTML`/`.outerHTML`/`insertAdjacentHTML`/`document.write`, zero `.style.*` / `setAttribute('style',...)`, zero `.childElementCount`, zero unguarded `createElementNS`.
  - Preserves `--bg: var(--vscode-sideBar-background, #000000)` and ALL required IDs/labels (`statusDot`, `statusText`, `newBtn`, `historyBtn`, `connectBtn`, `settingsBtn`, `configBar`, `historyPanel`, `setupBanner`, `setupTitle`, `setupDesc`, `installBtn`, `loginBtn`, `recheckBtn`, `emptyState`, `messages`, `jumpLatestBtn`, `permBar`, `permHeader`, `permTitle`, `permKind`, `permReason`, `permInput`, `permActions`, `changesBar`, `queueBar`, `slashHints`, `implicitChip`, `chips`, `promptInput`, `attachBtn`, `sendBtn`, `stopBtn`, `permSelect`, `agentSelect`, `modeSelect`, `modelSelect`), plus literal `stopBtn.classList.toggle('visible', Boolean(active))` in `<script>`.
  - Adds: `#missionBtn`, `#sessionStrip`, `#triageBar`, `#historySearchInput`, `#historyFilterTabs`, `#overviewDrawer`, `#overlapBanner`, and Handoff/Fork controls inside Sessions Hub / Overview.

#### 3.4.5 `AcpMissionControlPanel`
- Constructor: `new AcpMissionControlPanel({ sessionManager, extensionContext?, extensionVersion = '0.11.0', onFocusSidebarSession? })`.
- `openOrReveal({ mode = 'single' | 'split', focusSessionId? } = {})`: opens or reveals a singleton `vscode.WebviewPanel` (`'kucode.agentMissionControl'`, `'KuCode: Agent Mission Control'`, `vscode.ViewColumn.One` fallback `1`, `{ enableScripts: true, retainContextWhenHidden: true }`). Gracefully no-ops / posts error if `vscode.window.createWebviewPanel` is unavailable.
- `buildMissionControlHtml(webview)`: strict nonce CSP (`default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';`), OST `#000000`, single `<script nonce="${nonce}">`, zero inline `style="..."`, zero `.innerHTML`, zero `.style.*`, zero `.childElementCount` (shares `SHARED_WEBVIEW_CSS` and pure-DOM helpers with `AcpChatViewProvider`).
- UI & Messaging Contracts:
  - Left **Fleet Inbox** (`#mcFleetList`, filter tabs `All` / `Waiting` / `Running` / `Unread` / `History`, `#mcSearchInput`), **Triage Bar** (`#mcTriageBar`), **Parallel Task Launcher** (`#mcLauncherForm`, calling `launchParallelTasks`), and **Single / 2-Pane Split View** (`#mcPanes`, `paneCount: 1 | 2`, `paneSessionIds: [idA, idB]`) where each pane independently displays messages, tools, `Diff`/`Undo`, `permBar`, `overlapFiles`, `handoff`, and prompt composer (`sendPromptToPane` / `setPaneSession` / `setSplitMode`).
  - `panel.onDidDispose` sets `setMissionControlVisibility(false, [])` without disposing `sessionManager` or killing running sessions.

### 3.5 `extension.js` Public Contracts
- `EXTENSION_VERSION = '0.11.0'`.
- Preserves all existing exports plus `AcpSessionManager`, `AcpMissionControlPanel`, `openAgentMissionControlCommand`, `jumpToWaitingAcpSessionCommand`, `prevAcpSessionCommand`, `nextAcpSessionCommand`.
- `activate(context)`:
  - Creates one shared `sessionManager = new AcpSessionManager(...)`, wires `AcpChatViewProvider({ ..., sessionManager })` and `AcpMissionControlPanel({ ..., sessionManager })`.
  - Registers commands `kucode.openAgentMissionControl`, `kucode.jumpToWaitingAcpSession`, `kucode.prevAcpSession`, `kucode.nextAcpSession` alongside all 21 existing commands.
  - Creates `statusItem` (existing index `0`: `'$(pulse) KuCode'`, `'kucode.openMenu'`) AND `acpStatusItem` (index `1`: `StatusBarAlignment.Left, 99`, live fleet status text/tooltip/command/background). All calls to `acpStatusItem.show()`, `acpStatusItem.hide()`, `acpStatusItem.dispose()`, and `new vscode.ThemeColor(...)` MUST be `typeof === 'function'` guarded for minimal oracle mocks.
  - Subscribes to `sessionManager.on('fleetChanged', ...)`:
    - When `waitingCount > 0`: displays `$(warning) ACP: ${waitingCount} approval` (+ running count if >0), warning background color when `ThemeColor` exists, and sets `command = 'kucode.jumpToWaitingAcpSession'`.
    - When `waitingCount === 0 && runningCount > 0`: displays `$(hubot) ACP: ${runningCount} running`, clears warning background, and sets `command = 'kucode.openAgentMissionControl'`.
    - When `waitingCount === 0 && runningCount === 0 && unreadCount > 0`: displays `$(check) ACP: ${unreadCount} done`, sets `command = 'kucode.openAgentMissionControl'`.
    - Otherwise shows idle `$(hubot) ACP` (or hides cleanly when guarded and 0 live sessions).
  - `cleanupExtensionState()` disposes `missionControlPanel`, `acpProviderInstance`, `sessionManager`, and status items safely.

---

## 4. Layer / Ownership Plan (`S3b`, All-in-One Single PR `<= 3,000` Production Lines)

- **Wave 1 (Parallel, strictly disjoint files)**:
  - **Worker 1A (`standard` / `flash`)**:
    - `android/app/build.gradle.kts`
    - `android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt`
    - `android/app/src/main/java/dev/koduki/kucode/RuntimeInstaller.kt`
    - `android/app/src/test/java/dev/koduki/kucode/PosixRuntimeConfigTest.kt`
    - `android/app/src/test/java/dev/koduki/kucode/RuntimeInstallerTest.kt`
    - `android/app/src/test/java/dev/koduki/kucode/VsCodeExtensionAssetTest.kt`
    - `android/app/src/main/assets/kucode-tools/package.json`
  - **Worker 1B (`complex` / `inherit`)**:
    - `android/app/src/main/assets/kucode-tools/acp-client.js`
- **Wave 2 (Parallel after Wave 1, strictly disjoint files)**:
  - **Worker 2A (`complex` / `inherit`)**:
    - `android/app/src/main/assets/kucode-tools/acp-webview.js`
    - `tests/kucode-acp.test.cjs`
  - **Worker 2B (`complex` / `inherit`)**:
    - `android/app/src/main/assets/kucode-tools/extension.js`
    - `tests/kucode-extension.test.cjs`

---

## 5. Rollback Plan

- All changes are isolated on `feat/acp-multi-agent-hub`. Reverting the squash commit on `main` restores `v0.10.6` cleanly without touching persistent `/workspace`, `/root`, or `user/User/settings.json`.
- `AcpSessionStore` remains backward-compatible with `kucode.acp.sessions.v1` and `acp-sessions-<hash>.json`, ignoring additive fields (`forkedFromLocalId`, `handoffFromLocalId`, `handoffFromAgentId`) if downgraded.
- `.migrated-acp-hub-commands-v0110` additive command skip-shell migration leaves existing user commands and JSONC files untouched.
