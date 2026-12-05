# Feature Contract: KuCode Harness Overlay Guards, Agent Overlays, Rules & ACP Test Polling Hardening

- **Slug**: `harness-guards-and-overlays-hardening`
- **Delivery Target**: `merge-only` (harness, overlay guards, rules, and tests only; zero production APK/Kotlin/JS changes, no new release tag)
- **Status**: `S2_CONTRACT_LOCK` (awaiting human approval — requires explicit `allowedProtectedPaths` unlock for 10 repository-local overlay/guard/lock files)

---

## 1. Overview & Goals

Address four concrete KuCode harness reliability and correctness gaps surfaced during the `v0.10.4` and `v0.10.5` `/ship` release cycles — strictly within KuCode's downstream **Overlay** layer (`scripts/guards/repo-guards.mjs`, `.agents/rules/`, `.agents/agent-overlays/`, recomposed `.agents/agents/` + `.agents/karakuri.lock.json`, and `tests/`):

1. **New KuCode Overlay Deterministic Guards (`scripts/guards/repo-guards.mjs`)**:
   - Catch `java.lang.ProcessHandle` references in `android/app/src/main/**/*.kt` (unavailable on Android API 34–36).
   - Catch hardcoded exact release version/versionCode assertions in `tests/oracle/*.oracle.test.cjs` that break subsequent releases.
2. **KuCode Domain Rules (`.agents/rules/`)**:
   - Document `kucode sdk doctor` cross-architecture exit-code semantics (`process.arch === 'arm64'` vs `x64`).
   - Document Android/JVM subprocess process-tree, `!process.isAlive` PID-reuse TOCTOU, thread-interrupt preservation, and `Process` pipe FD hygiene.
3. **KuCode Agent Overlays & Exact `karakuri-harness@v0.2.1` Recomposition**:
   - Update `.agents/agent-overlays/{oracle-test-author,ship-verifier,ship-implementer,ship-reviewer}.md`, recompose the corresponding `.agents/agents/*.md` files using the exact `@v0.2.1` Core + overlay delimiter format, and sync ONLY those 4 SHA-256 pairs (`sha256` + `overlaySha256`) in `.agents/karakuri.lock.json`.
4. **Deterministic Polling in `tests/kucode-acp.test.cjs` & Guard Unit Tests (`tests/agentic-harness.test.cjs`)**:
   - Eliminate CPU-contention timeout flakes in `tests/kucode-acp.test.cjs` (`~580–611`) caused by fixed `setTimeout(r, 250)` waits, replacing them with deterministic `waitFor(...)` message polling.
   - Add unit tests in `tests/agentic-harness.test.cjs` for both new `repo-guards.mjs` rules while keeping `karakuri.lock.json` integrity tests green.

---

## 2. Non-Goals & Hard Boundaries

- **Upstream `koduki/karakuri-harness@v0.2.1` Core Untouched Locally**:
  - Do **NOT** modify `.agents/skills/ship/**`, `scripts/guards/{core-guards,run-all-guards,run-oracle-tests,ci-log-compressor}.mjs`, `.githooks/pre-commit`, `.agents/hooks.json`, `scripts/install-git-hooks.sh`, or `.github/workflows/**`.
  - Universal Karakuri Core enhancements (`check-staged-boundaries.mjs` Rule 4 `allowedProtectedPaths` parity, `state.mjs` protected-path auto-relock, upstream `ship-verifier` Core serial prompt) belong in upstream `koduki/karakuri-harness` and are **out of scope** for this PR.
- **No Production App Changes**: Zero modifications to `android/app/src/main/**` or release versions (`v0.10.5` / `versionCode = 16` stays intact).
- **Never-Unlockable Secrets**: Zero changes to `.env*`, `*.keystore`, `*.jks`, `*.p12`.

---

## 3. Explicit Protected Boundary Paths Requested (`allowedProtectedPaths`)

This task modifies **10 protected Overlay/Lock paths** matching `boundaries.protectedPatterns` in `.agents/ship.config.json` (zero Karakuri Core scripts, hooks, workflows, or secret files):

1. `scripts/guards/repo-guards.mjs`
2. `.agents/agent-overlays/oracle-test-author.md`
3. `.agents/agent-overlays/ship-implementer.md`
4. `.agents/agent-overlays/ship-reviewer.md`
5. `.agents/agent-overlays/ship-verifier.md`
6. `.agents/agents/oracle-test-author.md`
7. `.agents/agents/ship-implementer.md`
8. `.agents/agents/ship-reviewer.md`
9. `.agents/agents/ship-verifier.md`
10. `.agents/karakuri.lock.json`

*(Human approval in `S2_CONTRACT_LOCK` authorizes passing these exact 10 paths via `approve-contract --allow-protected ...` and committing them cleanly with `SHIP_ALLOW_BOUNDARY_EDIT=1` once `check-staged-boundaries.mjs` runs on commit — note `check-staged-boundaries.mjs` already permits `protectedPatterns` in `state.allowedProtectedPaths` automatically without needing `SHIP_ALLOW_BOUNDARY_EDIT=1`, while locked oracle files commit in `S3a` prior to `lock-oracle`.)*

---

## 4. Normative Contracts (`AC-1`..`AC-5`)

### `AC-1` — Two New Deterministic KuCode Overlay Guards (`scripts/guards/repo-guards.mjs`)

1. **`no-android-unsupported-process-handle`**:
   - Target scope: Kotlin production files matching `^android/app/src/main/.+\.kt$` (when `!skipSelf`).
   - Comment stripping: strip Kotlin `//...` line comments and `/*...*/` block comments (maintaining multiline `inBlockComment` state and respecting string literals `"..."`) before checking lines for `/\bProcessHandle\b/`.
   - When triggered: call `addViolation("no-android-unsupported-process-handle", rel, lineNo, detail, remediation)` with a clear actionable `remediation` explaining that Android API 34–36 lacks `java.lang.ProcessHandle` and to use pure-JVM `/proc/<pid>/stat` + `Process` reflection/helpers instead.
   - Must **NOT** trigger on comments mentioning `ProcessHandle` or valid Android Kotlin files without `ProcessHandle`.

2. **`no-hardcoded-exact-oracle-version`**:
   - Target scope: Node clean-room oracle files matching `/(^|\/)tests\/oracle\/.+\.oracle\.test\.cjs$/` (when `!skipSelf`).
   - Comment stripping: reuse `createJsCommentStripState()` + `stripJsCommentsForLine(lineText, state)` so JS line/block comments and template-literal comment lines are ignored cleanly.
   - Forbidden exact-release assertions in stripped code lines (any of):
     - `/versionCode\\s\*=\\s\*\d+/` *(e.g. `assert.match(buildGradle, /\bversionCode\s*=\s*15\b/)`)*
     - `/versionName\\s\*=\\s\*["']\d+\.\d+\.\d+["']/` *(e.g. `assert.match(buildGradle, /\bversionName\s*=\s*"0\.10\.4"/)`)*
     - `/RUNTIME_VERSION\\s\*=\\s\*["']\d+\.\d+\.\d+-debian12-openvscode-/`
     - `/\bassert\.(?:strictEqual|equal)\s*\([^,\n]*\b(?:toolsPkg|pkg|manifest)\.version\b[^,\n]*,\s*["']\d+\.\d+\.\d+["']/`
   - When triggered: call `addViolation("no-hardcoded-exact-oracle-version", rel, lineNo, detail, remediation)` with a clear actionable `remediation` instructing `versionCode >= N`, semver `versionName >= X.Y.Z`, and dynamic cross-file parity (`toolsPkg.version === versionName`).
   - Must **NOT** trigger on dynamic capture-group patterns (`/\bversionCode\s*=\s*(\d+)\b/`, `/\bversionName\s*=\s*"(\d+)\.(\d+)\.(\d+)"/`, `new RegExp(...)`, `assert.equal(toolsPkg.version, versionName)`), comments, or any existing live oracle file under `tests/oracle/`.
   - **Clean-Room Test Construction Note**: When authoring negative fixture strings inside `tests/oracle/*.oracle.test.cjs` to exercise `no-hardcoded-exact-oracle-version`, construct those fixture regex/code strings via runtime concatenation (e.g., `'versionCode' + '\\s*=\\s*' + '15'`) so the oracle test file itself does not contain literal banned substrings.

---

### `AC-2` — KuCode Domain Rules (`.agents/rules/`)

1. **`.agents/rules/vscode-extensions-and-cli.md`**:
   - Explicitly documents `kucode sdk doctor` cross-architecture exit-code semantics: exit code `0` ONLY when `process.arch === 'arm64'` and all discovered tools/build-tools are `aarch64`/scripts, and exit code `1` on non-`arm64` (`x64`) CI/devbox hosts (and advises tests checking `javaHome` / fields across hosts to account for `process.arch === 'arm64' ? 0 : 1` and clear `ANDROID_HOME` when isolating fake SDKs).
2. **`.agents/rules/kotlin-android-host.md`**:
   - Explicitly documents **Subprocess, Process-Tree & Thread-Interrupt Hygiene**:
     - Do not reference `java.lang.ProcessHandle` in production Android Kotlin (API 34–36).
     - Check `if (!process.isAlive) return` before inspecting `pid` or walking `/proc/<pid>/stat` to eliminate PID-reuse TOCTOU races on already-reaped child processes.
     - Preserve and restore `Thread.interrupted()` around ALL signaling and waiting phases, close all three `Process` streams (`outputStream`, `inputStream`, `errorStream`) in `finally`, and call `destroyForcibly()` on helper `waitFor` timeout.

---

### `AC-3` — KuCode Agent Overlays, Exact `v0.2.1` Recomposition & Lock Sync

1. **Overlay Additions**:
   - `.agents/agent-overlays/oracle-test-author.md`: add mandatory KuCode oracle pitfalls:
     - **Cross-Arch `kucode sdk doctor` Exit Codes**: `kucode sdk doctor` intentionally returns exit `1` on non-`arm64` (`x64`) CI/devbox hosts; assert `process.arch === 'arm64' ? 0 : 1` (and unset `ANDROID_HOME` when isolating temporary toolchains).
     - **Forward-Compatible Version Parity**: assert minimum bounds (`versionCode >= N`, semver `versionName >= X.Y.Z`) and dynamic 6-file cross-parity rather than hardcoding exact release version numbers in `tests/oracle/*.oracle.test.cjs`.
     - **Pure-JVM Kotlin Oracle Compatibility**: avoid `java.lang.ProcessHandle` and zero new `@Suppress`/`@SuppressLint` annotations.
   - `.agents/agent-overlays/ship-verifier.md`:
     - **Strictly Serial Execution**: execute verification suites strictly sequentially (never run `node --test` concurrently with Gradle/oracle/Python suites) so CPU contention does not introduce timing flakes.
   - `.agents/agent-overlays/ship-implementer.md` & `.agents/agent-overlays/ship-reviewer.md`:
     - **Subprocess, Signal & PID-Reuse Hygiene**: verify `!process.isAlive` guards before `/proc` walks, `startTimeTicks` PID-reuse checks, full-phase `Thread.interrupted()` save/restore across signal/wait loops, closing all 3 `Process` streams + `destroyForcibly()` on `waitFor` timeout, and zero `java.lang.ProcessHandle`.
2. **Exact Recomposed Agents & `.agents/karakuri.lock.json` Sync**:
   - Recompose `.agents/agents/oracle-test-author.md`, `.agents/agents/ship-implementer.md`, `.agents/agents/ship-reviewer.md`, and `.agents/agents/ship-verifier.md` using the exact Karakuri format:
     - `${coreBody}\n\n<!-- karakuri-agent-overlay: ${overlayRel} -->\n\n${overlayBody}\n`
     - Everything strictly above `<!-- karakuri-agent-overlay: ... -->` MUST remain byte-for-byte identical to `koduki/karakuri-harness@v0.2.1`.
   - Update ONLY `sha256` and `overlaySha256` for those 4 agent entries in `.agents/karakuri.lock.json` (`version` remains `"0.2.1"`, `sourceRef` remains `"v0.2.1"`, and all Core file hashes remain unchanged).
   - Both `custom-subagent-frontmatter` (Guard 2) and `karakuri-core-integrity` (Guard 7) in `core-guards.mjs` MUST pass on the live repository with 0 violations.

---

### `AC-4` — Deterministic Polling in `tests/kucode-acp.test.cjs` & Guard Unit Tests (`tests/agentic-harness.test.cjs`)

1. **`tests/kucode-acp.test.cjs`**:
   - Define a reusable async helper `waitFor(predicate, { timeoutMs = 3000, intervalMs = 10, label = 'condition' } = {})` inside `tests/kucode-acp.test.cjs` (using `setTimeout` strictly for short poll ticks until `predicate()` returns a truthy value, throwing `new Error(\`Timed out waiting for ${label} after ${timeoutMs}ms\`)` on timeout).
   - Replace the fragile fixed `setTimeout` sleeps in the `AcpChatViewProvider defaults to antigravity, renders strict CSP OST webview, switches configOptions, and handles -32000 auth errors` test (`~580–611`) with deterministic `waitFor(...)` waits on `postedMessages` (`configOptions`, updated `thought_level === 'Max'`, `turnEnd`, `needsLogin`).
   - All tests in `tests/kucode-acp.test.cjs` pass reliably without fixed sleep races.
2. **`tests/agentic-harness.test.cjs`**:
   - Add unit tests verifying both new `repo-guards.mjs` rules (`no-android-unsupported-process-handle` and `no-hardcoded-exact-oracle-version`) catch violations accurately and allow valid Kotlin comments, valid Kotlin classes, and dynamic-parity Node oracle assertions.
   - Keep existing `karakuri.lock.json` integrity test passing (`lockData.version === '0.2.1'`, `sourceRef === 'v0.2.1'`, all 6 agent & overlay hashes verified).

---

### `AC-5` — Clean-Room Oracle & Full Suite Verification

- `tests/oracle/harness-guards-and-overlays-hardening.oracle.test.cjs` verifies `AC-1`..`AC-4` behaviorally end-to-end.
- Full verification suite (`run-all-guards.mjs`, `run-oracle-tests.mjs --require-non-empty`, syntax checks, `test_runtime_assets.py`, `node --test tests/*.test.cjs`) passes cleanly in serial execution.

---

## 5. Layer / Wave Ownership Plan (`S3b_IMPL_WORKFLOW`)

Single parallel wave (2 disjoint `standard` tier `flash` workers):

| Worker | Tier (`Model`) | Owned Files | Scope |
| --- | --- | --- | --- |
| **Worker 1** | `standard` (`flash`) | `scripts/guards/repo-guards.mjs`, `tests/agentic-harness.test.cjs`, `tests/kucode-acp.test.cjs` | `AC-1` (2 new overlay guards) & `AC-4` (guard unit tests + deterministic `waitFor` polling in `kucode-acp.test.cjs`) |
| **Worker 2** | `standard` (`flash`) | `.agents/rules/vscode-extensions-and-cli.md`, `.agents/rules/kotlin-android-host.md`, `.agents/agent-overlays/{oracle-test-author,ship-implementer,ship-reviewer,ship-verifier}.md`, `.agents/agents/{oracle-test-author,ship-implementer,ship-reviewer,ship-verifier}.md`, `.agents/karakuri.lock.json` | `AC-2` (domain rules) & `AC-3` (4 overlays + exact `v0.2.1` recomposition + SHA-256 lock sync) |

*(Estimated diff ~200–300 lines << `scopeLimits.recommendedMaxProductionLines = 3000`; single PR, `merge-only`.)*

---

## 6. Rollback Plan

- Pure harness/rules/guard/test changes with zero shipping APK impact; rollback is a single `git revert` of the squash commit.
