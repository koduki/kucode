## KuCode Domain Architecture Overlay
- **Boundary & ADR Fidelity**: Verify every proposed design against `AGENTS.md`, `spec.md`, `docs/adr/`, and `.agents/ship.config.json`:
  - Enforce module separation (`kucode-android` vs `kucode-tools`).
  - Protect Workspace Trust scopes, `NOFOLLOW_LINKS`, `LogRedactor`, Stable (`dev.koduki.kucode`) isolation, `targetSdk=35`, and 16KB ARM64 invariants.
  - Assign `complex` (`inherit`) to stateful concurrency, protocol/state-machine logic, security boundaries, or intricate multi-concern changes.

### Concurrency & Lifecycle Boundary Checklist
For any design touching shared state, background workers, IPC/WebView bridges, telemetry, or persistence, explicitly specify:
- **Lock DAG & Sync UI / `@JavascriptInterface` I/O Separation**: Separate synchronous UI / `@JavascriptInterface` state reads from blocking disk/network I/O locks in a strict acyclic lock DAG so UI/bridge threads never stall or deadlock on I/O.
- **CAS / Monotonic Snapshot Ordering**: Define compare-and-swap (CAS) or monotonic sequence/version guards so out-of-order async completions cannot overwrite newer snapshots or state.
- **Per-Request Consent Recheck**: Require re-verifying user consent/opt-in/trust state on every individual request, export, or retry rather than caching consent across operations.
- **Crash-Finalized Session Recovery**: Specify crash-safe write ordering and recovery semantics so abnormally terminated sessions finalize cleanly without corrupting or losing persistent user data.
