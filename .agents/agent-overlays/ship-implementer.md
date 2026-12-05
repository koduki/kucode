## KuCode Implementation Boundaries & Checklists
- **Protected Oracle Paths**: Never edit `tests/oracle/**`, `*OracleTest.kt`, or `*_oracle.py` during implementation (`PreToolUse` hook enforces this mechanically). Never add `--disable-workspace-trust` or new `@Suppress`/`@SuppressLint`.

### Concurrency & Lifecycle Boundary Checklist
Before finishing any stateful, concurrent, IPC, or persistence change, verify all 4 boundaries:
- **Lock DAG & Sync UI / `@JavascriptInterface` I/O Separation**: UI thread and `@JavascriptInterface` sync readers must never acquire blocking disk/network I/O locks; keep separate lock levels in a strict acyclic lock DAG.
- **CAS / Monotonic Snapshot Ordering**: Guard shared state updates and async snapshots with CAS or monotonic sequence/generation checks so stale completions cannot overwrite newer state.
- **Per-Request Consent Recheck**: Recheck opt-in/consent/trust state on every request, dispatch, or retry rather than relying on stale cached state.
- **Crash-Finalized Session Recovery**: Ensure crash and interruption paths finalize state deterministically, clean up staging artifacts, and preserve persistent user data on restart.

### Path Confinement, Rollback & Test Fixture Checklist
- **Dangling Symlink Confinement**: In path-confinement and file-probing code, use `fs.lstatSync` (handling `ENOENT`) instead of `fs.existsSync` so dangling symlinks cannot escape workspace confinement; never use `.innerHTML`/`.outerHTML`/`insertAdjacentHTML`/`document.write` in Webview rendering.
- **Test Fixture Secret Hygiene**: Construct dummy secret/token test fixtures dynamically via string concatenation (e.g., `'ghp_' + '...'`, `'sk-' + 'proj-' + '...'`) so `no-secret-or-keystore-commit` never flags test literals.
- **In-Flight Lock Preservation & Rollback Conflict Safety**: Preserve in-flight turn/prompt locks (`isPrompting` / `sessionGen`) across disconnect/reconnect helpers, capture post-edit snapshots to detect intervening edits before Undo/rollback (aborting atomically on conflict), and restrict automated permission modes (`auto`) strictly to `allow_once` (never `allow_always`).

### Subprocess, Signal & PID-Reuse Hygiene
- **No `java.lang.ProcessHandle`**: Never reference `java.lang.ProcessHandle` in Android production Kotlin (API 34–36 lack it); use pure-JVM `/proc/<pid>/stat` parsing + `Process` reflection/signals.
- **PID-Reuse TOCTOU Safety**: Guard `/proc` walks with `if (!process.isAlive) return` and verify `startTimeTicks` to avoid acting on recycled PIDs.
- **Thread-Interrupt & Stream/Timeout Cleanup**: Save/clear/restore `Thread.interrupted()` across all signaling and waiting loops, close `outputStream`, `inputStream`, and `errorStream` in `finally`, and call `destroyForcibly()` on helper `waitFor` timeout.
