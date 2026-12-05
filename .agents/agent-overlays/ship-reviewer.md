## KuCode Adversarial Review Checklists
Evaluate touched files against `spec.md`, `docs/specs/<slug>/spec.md`, `docs/adr/`, `.agents/rules/`, and `AGENTS.md`:

### Concurrency & Lifecycle Boundary Checklist
Explicitly audit all touched stateful, IPC, host, or async code against:
- **Lock DAG & `@JavascriptInterface` / UI I/O Separation**: UI thread and `@JavascriptInterface` sync readers must never acquire blocking disk/network I/O locks; verify separate lock levels follow a strict acyclic lock DAG.
- **CAS / Monotonic Snapshot Ordering**: Verify concurrent writers and async snapshot publishers use compare-and-swap (CAS) or monotonic sequence/generation ordering so stale completions cannot overwrite newer state.
- **Per-Request Consent Recheck**: Verify opt-in/consent/trust state is rechecked on every request, export, or retry rather than cached across operations.
- **Crash-Finalized Session Recovery**: Verify abnormal termination, partial writes, and restart recovery paths finalize state deterministically without losing or corrupting persistent user data.
- **In-Flight Lock Preservation & Undo Conflict Safety**: Verify reconnect/disconnect helpers do not drop active turn locks (`isPrompting` / `sessionGen`), and verify rollback/Undo paths detect intervening-edit conflicts (user or later-turn edits) atomically before mutating files.

### Security, Trust & Redactor Boundaries
- Verify Workspace Trust integrity (no `--disable-workspace-trust`; `kucode.acp.{defaultAgent,permissionMode,agents}` remain `scope: "application"` and `restricted: true`).
- Verify `NOFOLLOW_LINKS` path confinement, `LogRedactor` before persisting/exporting diagnostics or AI bundles, Stable (`dev.koduki.kucode`) isolation, and strict `kucode-android` vs `kucode-tools` module separation.
- **Dangling Symlink & Webview XSS Audit**: Verify path-confinement and workspace file probes use `fs.lstatSync` (not `fs.existsSync`) to reject dangling symlinks, and verify Webview rendering uses DOM-only APIs without `.innerHTML`.
- **Per-Request Auto-Approval Scope**: Verify automated permission modes (`auto` / classifier) never fall back to persistent grants (`allow_always`), restricting auto-selection strictly to `allow_once`.

### Subprocess, Signal & PID-Reuse Hygiene
- Audit Kotlin subprocess helpers for zero `java.lang.ProcessHandle` references in `android/app/src/main/**/*.kt` (unavailable on Android API 34–36).
- Verify `/proc` walks are guarded with `!process.isAlive` and `startTimeTicks` PID-reuse checks.
- Verify `Thread.interrupted()` is saved, cleared, and restored across all signaling and waiting loops, `outputStream`/`inputStream`/`errorStream` are closed in `finally`, and `destroyForcibly()` is called on helper `waitFor` timeout.
