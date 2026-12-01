# Specification: ACP Chat Copilot-like UX Overhaul (`acp-copilot-ux`)

- **Slug:** `acp-copilot-ux`
- **Target Release:** `v0.10.2` (`versionCode = 13`, `RUNTIME_VERSION = "0.10.2-debian12-openvscode-1.109.5"`)
- **Delivery Target:** `release-tag` (squash merge to `main`, push annotated tag `v0.10.2`, verify GitHub Release APK/AAB artifacts)
- **Baseline:** KuCode `0.10.1` (ADR-0006, ADR-0011, ADR-0013, `spec.md` §1.2 & §5)

---

## 1. Goals

Bring KuCode's built-in ACP v1 AI chat panel (`kucode-tools`) closer to daily GitHub Copilot Chat ergonomics while staying zero-dependency, OST pure-black (`#000000`), and focused on daily coding workflows:

1. **Right Secondary Side Bar Placement (Default Visible)**:
   - Dock `kucode.acpChatView` into the right Secondary Side Bar so users can view Explorer (left), Editor (center), and ACP Chat (right) simultaneously.
   - Default `workbench.secondarySideBar.defaultVisibility` to `"visible"` (including a one-time idempotent migration for existing `user/Machine/settings.json` installs without touching JSONC or `user/User/settings.json`).
   - Provide `kucode.toggleAcpChat` (`Ctrl+Alt+I`, `editor/title` icon, and `terminal.integrated.commandsToSkipShell`) to open/hide the right chat panel cleanly.
2. **3-Tier Permission Mode (`ask` / `auto` / `allowAll`) + Turn-Level Diff & Undo**:
   - Extend `kucode.acp.permissionMode` to `["ask", "auto", "allowAll"]` (default `"ask"`, preserving `scope: "application"` and `restricted: true`).
   - In `auto` mode, fail-closed safe auto-approval allows strictly workspace-confined `read`/`edit`/`search`/`move`/`think` tool requests and always prompts for command/shell/terminal execution, deletions, network/fetch, `.git/hooks` / `.git/config`, path escapes, or unknown kinds.
   - Persist UI permission mode changes globally (`ConfigurationTarget.Global`) and allow one-click "Switch to Auto (session)" directly from the permission bar.
   - Capture pre-turn file snapshots before any ACP file write; display a compact `N files changed` summary bar with native `vscode.diff` preview and one-click turn-level `Undo`.
3. **Minimal Copilot-like 1-Line Header, Composer Bottom Bar & Rich Rendering**:
   - Compress the 3-row header into a single thin header bar (status dot + session title; `+` New, `🕒` History, `↻` Reconnect, `⚙` Setup/Advanced config).
   - Move frequently toggled controls (`Ask`/`Auto`/`All`, Agent selector, primary Model/Config option) into the composer bottom bar alongside Send (`↑`) / Stop (`■`).
   - Add zero-dependency DOM-only Markdown rendering (headings, bold, inline code, bullet lists, fenced code blocks with `Copy` and `Insert at Cursor`), clickable workspace file links (`path:line`), smart auto-scroll with floating `↓ Latest` pill, real-time `Thinking...` / active tool step indicator, auto-collapsing 1-line thought/tool pills, prompt queue while prompting, and `↑` prompt input history.
4. **Implicit Active Editor/Selection Context, `+ Context`, `#` Mentions & `Ctrl+.` Code Actions**:
   - Track active editor and selection changes to display a live implicit context chip (`👁 relPath` or `👁 relPath:L10-L25`) above the composer with a 1-click eye toggle (include/exclude).
   - When enabled, include active editor/selection context plus a lightweight relative path list of open editor tabs (`tabGroups`) in outgoing prompt blocks (without altering `kucode.acp.attachment_count` telemetry semantics).
   - Add `+ Context` QuickPick & `#` mention hints (`#file`, `#selection`, `#problems`, `#tabs`) and `Ctrl+.` QuickFix/Code Actions (`kucode.askAcpFixDiagnostics`).
5. **Session History, Reopen & Auto-Restore (Hybrid ACP `session/load` + Local Persistent Store)**:
   - Implement ACP v1 `session/load` and `session/list` in `acp-client.js` (gated on `agentCapabilities`).
   - Persist local redacted session index + transcripts (up to 30 sessions, atomic writes, crash-finalized recovery) in `AcpSessionStore`.
   - Provide `🕒` History QuickPick/picker to view, reopen (switching agent automatically; native `session/load` first, local transcript + one-shot handoff fallback), delete sessions, and auto-restore the last active session on reload.
6. **Release Metadata Bump (`v0.10.2`, `versionCode = 13`)**:
   - Bump version consistently across `android/app/build.gradle.kts`, `PosixRuntimeConfig.kt`, `kucode-tools/package.json`, `extension.js`, `acp-webview.js`, and `acp-client.js`.

---

## 2. Non-Goals

- Do **not** add a 4th JS asset file under `android/app/src/main/assets/kucode-tools/` (preserve existing `VsCodeExtensionAsset.ASSET_FILES` and CI byte-parity checks).
- Do **not** enable OpenVSCode's built-in Copilot Chat UI (`chat.disableAIFeatures` MUST remain `true`).
- Do **not** weaken workspace trust, `scope: "application"` / `restricted: true` settings, `resolveSafeWorkspacePath` confinement, `LogRedactor`, or `kucode-tools` <-> `kucode-android` isolation.
- Do **not** add external npm dependencies to `kucode-tools`.
- Do **not** modify `.github/workflows/**`, `scripts/guards/**`, `.agents/**`, `runtime-assets.lock.json`, `proguard-rules.pro`, or `network_security_config.xml`.

---

## 3. Public Contracts & Interfaces

### 3.1 Extension Manifest (`android/app/src/main/assets/kucode-tools/package.json`)
- `"version": "0.10.2"`
- `"capabilities.untrustedWorkspaces.supported": "limited"`
- `contributes.viewsContainers.activitybar` keeps `{ "id": "kucode", ... }` and `contributes.views.kucode` keeps `kucode.acpChatView` (`type: "webview"`) and `kucode.menuView`.
- New `contributes.commands`:
  - `kucode.toggleAcpChat` (`icon: "$(comment-discussion)"`)
  - `kucode.askAcpFixDiagnostics`
- New `contributes.keybindings`:
  - `{ "command": "kucode.toggleAcpChat", "key": "ctrl+alt+i" }`
- New `contributes.menus["editor/title"]`:
  - `{ "command": "kucode.toggleAcpChat", "group": "navigation@998" }`
- `contributes.configuration.properties["kucode.acp.permissionMode"]`:
  - `"scope": "application"`, `"restricted": true`, `"default": "ask"`, `"enum": ["ask", "auto", "allowAll"]`.
- `kucode.acp.defaultAgent` and `kucode.acp.agents` remain `"scope": "application"`, `"restricted": true`.

### 3.2 Android Runtime Settings (`PosixRuntimeConfig.kt`, `RuntimeInstaller.kt`, `build.gradle.kts`)
- `android/app/build.gradle.kts`: `versionCode = 13`, `versionName = "0.10.2"`.
- `PosixRuntimeConfig.RUNTIME_VERSION`: `"0.10.2-debian12-openvscode-1.109.5"`.
- `PosixRuntimeConfig.buildMinimalVsCodeSettingsObject()`:
  - `"workbench.secondarySideBar.defaultVisibility": "visible"`
  - `"chat.disableAIFeatures": true`
  - `"terminal.integrated.commandsToSkipShell"` includes `"kucode.terminalCopy"`, `"kucode.terminalPaste"`, `"kucode.toggleAcpChat"`.
- `RuntimeInstaller.ensureMachineVsCodeSettings`:
  - Preserves pure `mergeDefaultVsCodeSettings` semantics (fill missing keys, skip JSONC).
  - Performs a one-time idempotent migration gated by `<vscodeDataDir>/.migrated-secondary-sidebar-v0102`: if marker is absent and `user/Machine/settings.json` is valid strict JSON with `"workbench.secondarySideBar.defaultVisibility": "hidden"`, updates that key to `"visible"` and writes the marker (never modifies JSONC or `user/User/settings.json`, and never overrides subsequent user changes once marker exists).

### 3.3 `acp-client.js` Public Exports & Protocol Contract
Exports (in addition to existing exports):
- `SAFE_AUTO_KINDS`: `['read', 'edit', 'search', 'move', 'think']`
- `FORBIDDEN_AUTO_KINDS`: `['execute', 'terminal', 'shell', 'bash', 'command', 'delete', 'remove', 'fetch', 'network', 'http', 'web', 'other']`
- `redactSensitiveText(raw)`: masks KuCode tokens, PEM keys, URL credentials, query/JSON secrets, Authorization headers, GitHub/API/Google/Slack/AWS/npm/HF/PyPI keys without truncating length.
- `redactErrorMessage(raw)`: returns `redactSensitiveText(raw).slice(0, 512)`.
- `classifyAutoApprove(params, workspaceRoot)` -> `{ allowed: boolean, reason: string }`:
  - Fail-closed: returns `{ allowed: false, reason }` if:
    - `toolCall.kind` (normalized lowercase) is empty, unknown, in `FORBIDDEN_AUTO_KINDS`, or not in `SAFE_AUTO_KINDS`;
    - `toolCall.rawInput` contains shell/network keys (`command`, `cmd`, `script`, `shell`, `url`, `uri`) with non-empty values;
    - any path extracted from `toolCall.locations` or `toolCall.rawInput` (`path`, `filePath`, `file`, `target`, `source`, `dest`, `destination`, `cwd`, `dir`, `directory`, `paths`, `files`) resolves outside `workspaceRoot` via `resolveSafeWorkspacePath`, or targets `.git/hooks` or `.git/config`;
    - for `kind` in `['read', 'edit', 'move']`, zero paths are provided (fail-closed when edit/read target is unspecified).
  - Returns `{ allowed: true, reason: 'safe_workspace_tool' }` otherwise.
- `AcpSessionClient`:
  - Default `clientVersion`: `'0.10.2'`.
  - Constructor option `onBeforeWriteTextFile`: optional `async (absPath, content) => void`, invoked in `_handleWriteTextFile` strictly **before** `writeOpenEditorText` / `fs.writeFileSync` (after `resolveSafeWorkspacePath` and byte limit check).
  - `supportsLoadSession()`: returns `Boolean(this.agentCapabilities && this.agentCapabilities.loadSession === true)`.
  - `supportsListSessions()`: returns `Boolean(this.agentCapabilities && (this.agentCapabilities.listSessions === true || (this.agentCapabilities.sessionCapabilities && this.agentCapabilities.sessionCapabilities.list)))`.
  - `connect(options = {})`: accepts optional `{ resumeSessionId }`. After `initialize`, if `resumeSessionId` is truthy AND `supportsLoadSession()` is true, sends `session/load` `{ sessionId: String(resumeSessionId), cwd: this.workspaceRoot, mcpServers: [] }` and returns `{ ..., sessionId, loadedSession: true }`; otherwise sends `session/new` and returns `{ ..., loadedSession: false }`.
  - `loadSession(sessionId)`: sends `session/load` `{ sessionId: String(sessionId), cwd: this.workspaceRoot, mcpServers: [] }`; throws Error with `err.code = 'UNSUPPORTED_CAPABILITY'` if `!supportsLoadSession()`.
  - `listSessions()`: sends `session/list` `{ cwd: this.workspaceRoot }`; throws Error with `err.code = 'UNSUPPORTED_CAPABILITY'` if `!supportsListSessions()`.

### 3.4 `acp-webview.js` Public Exports & Message Contracts
Exports: `{ AcpChatViewProvider, AcpSessionStore, getConfiguredAgents, redactSensitiveText, redactErrorMessage }`.

- **`AcpSessionStore`**:
  - Constructor: `new AcpSessionStore({ storageFilePath?, workspaceState?, workspaceRoot?, maxSessions = 30, maxTurnsPerSession = 40 })`.
  - Storage priority: explicit `storageFilePath` -> `workspaceState` (`'kucode.acp.sessions.v1'`) -> in-memory map. File backend writes atomically via `<file>.tmp.<pid>.<seq>` + `renameSync` serialized on a single promise chain.
  - Crash recovery on load: any turn with `status === 'streaming'` is finalized to `'interrupted'`; corrupt JSON or orphan `.tmp` files do not throw.
  - Every persisted user prompt, assistant text, thought summary, error, and session title MUST pass through `redactSensitiveText` before storage.
  - Methods: `listSessions({ workspaceRoot? })`, `getSession(localId)`, `getLastActiveSession(workspaceRoot?)`, `upsertSession(sessionRecord)`, `deleteSession(localId)`, `buildHandoffContext(sessionRecord, maxTurns = 6)`, `flush()`.

- **`AcpChatViewProvider`**:
  - Constructor: `new AcpChatViewProvider({ reportHostEvent, reportHostSpan, writeHostClipboard, extensionVersion = '0.10.2', extensionContext?, snapshotProvider?, storageFilePath? })`.
  - `isViewVisible()`: returns `Boolean(this.webviewView && this.webviewView.visible)`.
  - `pushImplicitContext()`: reads `vscode.window.activeTextEditor` (strictly rejecting paths outside `workspaceRoot` via `resolveSafeWorkspacePath`), updates `this.implicitContext`, and posts `{ type: 'implicitContext', enabled: this.implicitContextEnabled, context }`.
  - `attachDiagnosticsPrompt(uri, range, diagnostics)`: builds a concise diagnostic attachment + prefill/send prompt for `kucode.askAcpFixDiagnostics`.
  - **Webview -> Extension messages** (preserving all existing messages):
    - `setPermissionMode`: `{ mode: 'ask'|'auto'|'allowAll', persist?: boolean }` -> updates `this.permissionMode`, persists via `cfg.update('acp.permissionMode', mode, vscode.ConfigurationTarget.Global)` when `persist !== false` and API exists, posts `{ type: 'permissionMode', mode }`.
    - `switchToAutoSession`: `{ permId?, optionId? }` -> sets `this.permissionMode = 'auto'` without mutating global config, posts `{ type: 'permissionMode', mode: 'auto' }`, resolves `permId` with `optionId` if provided.
    - `toggleImplicitContext`: `{ enabled?: boolean }` -> toggles/sets `this.implicitContextEnabled` and posts `{ type: 'implicitContext', enabled, context }`.
    - `pickContext`: `{ kind?: 'file'|'selection'|'problems'|'tabs' }` -> opens guarded VS Code QuickPick (`findFiles`, `tabGroups`, `languages.getDiagnostics`, or active selection) and appends selected items to `pendingAttachments`.
    - `insertCode`: `{ text }` -> inserts `text` at active text editor cursor via `editor.edit(...)`.
    - `openTurnDiff`: `{ turnId, path }` -> validates `resolveSafeWorkspacePath`, populates `snapshotProvider` (if provided) and calls `vscode.diff` (fallback `_openWorkspaceFileLocation`).
    - `undoTurnChanges`: `{ turnId }` -> validates every recorded path via `resolveSafeWorkspacePath` + `lstatSync` symlink rejection; restores pre-turn content (`WorkspaceEdit` + `save()` if open, else `fs.writeFileSync`) for `existed: true`, unlinks for `existed: false`, posts `{ type: 'turnChanges', turnId, files, undone: true }`.
    - `sendPrompt`: `{ text }` -> if `this.isPrompting === true`, enqueues `{ id, text, attachments }` (capped at 20), posts `{ type: 'queue', items }`, and auto-drains on `turnEnd`. When actually executing a prompt:
      - `kucode.acp.attachment_count` in `acp.turn` span MUST equal ONLY explicit `pendingAttachments.length` (never counting implicit editor context or open-tab hints).
      - If `implicitContextEnabled` is true and active editor is inside `workspaceRoot`, attaches structured `<editor_context>` block (relPath, language, cursor/selection lines & text) plus open-tab relative paths (inside `workspaceRoot`).
    - `removeQueuedPrompt`: `{ id }` / `clearQueue` -> removes item(s) and posts `{ type: 'queue', items }`. `cancel` cancels active turn AND clears queue.
    - `openHistory` / `listHistory` -> posts `{ type: 'historyList', items }` (and for `openHistory`, shows VS Code QuickPick when available).
    - `reopenSession`: `{ localId }` -> uses monotonic `sessionGen` guard, switches `activeAgentId` to session's agent, posts `{ type: 'sessionRestored', session, mode: 'native'|'local_handoff' }`, attempts native `session/load` when supported, else loads local transcript and prepares one-shot redacted handoff context for next prompt.
    - `deleteSession`: `{ localId }` -> removes from `AcpSessionStore` and posts updated `historyList`.
  - **Extension -> Webview messages** (preserving all existing messages):
    - `bootstrap`: adds `implicitContext`, `implicitContextEnabled`, `restoredSession`, `historyCount`, `queue`.
    - `implicitContext`, `queue`, `turnChanges`, `historyList`, `sessionRestored`.
    - `permissionRequest`: adds `autoEligible: boolean`.
  - **Permission Handling**:
    - Every `session/request_permission` rechecks `vscode.workspace.isTrusted !== false` (untrusted -> cancelled), then:
      - `allowAll`: auto-selects `allow_once` / `allow_always`.
      - `auto`: calls `classifyAutoApprove(params, workspaceRoot)`; auto-selects `allow_once` ONLY when `allowed === true`; otherwise prompts user with `permissionRequest`.
      - `ask`: always prompts user.
  - **Webview HTML/UI Invariants**:
    - Strict CSP `script-src 'nonce-...'`, `--bg: var(--vscode-sideBar-background, #000000)`, single valid inline `<script nonce="...">` parseable by `new Function(...)`.
    - Preserves `id="agentSelect"`, `id="permSelect"` (with `ask`, `auto`, `allowAll`), `id="configBar"`.
    - Compact 1-line header (`+`, `🕒`, `↻`, `⚙`), composer bottom bar (permission, agent, primary model/config selector, Send/Stop), implicit context eye chip, `+ Context` & `#` mention hints, queue bar, changed-files Diff/Undo bar, DOM-only Markdown rendering (`h1-h3`, `strong`, inline `code`, lists, fenced code with `Copy` + `Insert`), clickable workspace file links, smart auto-scroll + `↓ Latest` pill, `Thinking...` indicator, auto-collapsing tool/thought details, `↑` prompt history.

### 3.5 `extension.js` Public Contracts
- `extensionVersion: '0.10.2'`.
- Registers `kucode.toggleAcpChat` and `kucode.askAcpFixDiagnostics`.
- Registers `TextDocumentContentProvider` for scheme `'kucode-acp-snapshot'` (guarded for mocks).
- Registers `CodeActionProvider` (`registerCodeActionsProvider`, guarded) providing QuickFix for diagnostics (`kucode.askAcpFixDiagnostics`) and selection explain/consult.
- Subscribes to `onDidChangeActiveTextEditor` and `onDidChangeTextEditorSelection` (guarded) to call `acpProviderInstance.pushImplicitContext()`.
- Secondary Side Bar docking: `ensureDockedInSecondarySideBar(context)` runs idempotently once per `globalState` (`kucode.acpChatView.dockedInSecondarySideBar`), ONLY scheduled on startup when `context.globalState` is present (preventing mock test command races; timer cleared in `deactivate()`).

---

## 4. Layer / Ownership Plan (`S3b`)

- **Wave 1 (Parallel, disjoint files)**:
  - **Worker 1A (`standard` / `flash`)**: `android/app/build.gradle.kts`, `PosixRuntimeConfig.kt`, `RuntimeInstaller.kt`, `PosixRuntimeConfigTest.kt`, `VsCodeExtensionAssetTest.kt`, `RuntimeInstallerTest.kt`, `kucode-tools/package.json`
  - **Worker 1B (`complex` / `inherit`)**: `kucode-tools/acp-client.js`
- **Wave 2 (Disjoint files)**:
  - **Worker 2A (`complex` / `inherit`)**: `kucode-tools/acp-webview.js`, `tests/kucode-acp.test.cjs`
  - **Worker 2B (`standard` / `flash`)**: `kucode-tools/extension.js`, `tests/kucode-extension.test.cjs`

---

## 5. Explicit Protected Path Unlocks Requested at S2

- `tests/oracle/agy-installer-fix.oracle.test.cjs`
  - **Justification**: Its `[AC-6]` currently hardcodes `'0.10.1'` and `versionCode = 12`, which blocks bumping to `v0.10.2` (`versionCode = 13`). During `S3a_ORACLE_TEST_GEN` (while `oracleLocked === false`), `oracle-test-author` will update `[AC-6]` to enforce cross-file version parity (`>= 0.10.1` and `versionCode >= 12`), while the new `tests/oracle/acp-copilot-ux.oracle.test.cjs` strictly enforces `0.10.2` and `versionCode = 13`.

---

## 6. Rollback Plan

- All changes are isolated to the `feat/acp-copilot-ux` branch and `v0.10.2` tag.
- Reverting the squash commit on `main` restores `0.10.1` cleanly without touching persistent user data (`/workspace`, `/root`, `user/User/settings.json`).
- `AcpSessionStore` stores local transcripts independently under workspace/global storage; downgrading ignores the new storage key safely.
