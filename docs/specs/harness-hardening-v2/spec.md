# Specification: Harness Hardening v2 (`harness-hardening-v2`)

- **Slug:** `harness-hardening-v2`
- **Delivery Target:** `merge-only` (squash merge to `main`, no APK version bump — `0.10.2` / `versionCode = 13` preserved)
- **Motivation:** Codify recurring defect patterns ("2 Strikes -> Guard") and operational snags observed during the `v0.10.2` (`acp-copilot-ux`) `/ship` run and signed release rerun.

---

## 1. Goals

1. **Deterministic Guard 12 (`acp-path-confinement-and-webview-xss`) in `scripts/guards/run-all-guards.mjs`**:
   - **Rule 12a (`no-exists-sync-symlink-bypass`)**:
     - Forbid `fs.existsSync(` anywhere in `android/app/src/main/assets/kucode-tools/acp-client.js` (path confinement and file probing must use `fs.lstatSync` / `fs.statSync` so dangling symlinks cannot silently bypass `resolveSafeWorkspacePath`).
     - Forbid `fs.existsSync(` on workspace-confined path variables (`safePath`, `probe`, `targetPath`, `validated`) across `android/app/src/main/assets/kucode-tools/*.js`.
     - Clean up the remaining `fs.existsSync(safePath)` check in `android/app/src/main/assets/kucode-tools/acp-webview.js` (`attachDiagnosticsPrompt`) to probe with `fs.lstatSync(safePath)` directly.
   - **Rule 12b (`no-webview-innerhtml`)**:
     - Forbid `.innerHTML`, `.outerHTML`, `.insertAdjacentHTML(`, and `document.write(` across `android/app/src/main/assets/kucode-tools/*.js` to guarantee DOM-only XSS-safe rendering.
2. **Post-Merge Branch-Safe `state.mjs` (`--branch <name>` / `KUCODE_SHIP_BRANCH`)**:
   - In `.agents/skills/ship/scripts/state.mjs`, export `normalizeBranchSlug(branchName)` and extend `resolveStatePath(cwd = process.cwd(), branchOverride = "")` to honor `--branch <name>` CLI flag (for all subcommands: `status`, `init`, `approve-contract`, `lock-oracle`, `transition`, `record-retry`, `record-grill`, `set-gate`, `escalate`, `resume`) and `KUCODE_SHIP_BRANCH` env var (with `KUCODE_SHIP_STATE_FILE` still taking top precedence).
   - Enables `S7_POST_DEPLOY_VERIFY` and `S8_HARNESS_LEARN` -> `DONE` state transitions to succeed cleanly after `gh pr merge --squash --delete-branch` switches local `HEAD` back to `main`.
3. **Tag-Release Rerun Resilience in `.github/workflows/ci.yml`**:
   - In job `publish-release`, step `Publish GitHub Release on v* tag`: when an existing asset on `$TAG` is a build artifact (`*.apk` or `*.aab`), upload with `--clobber` (`gh release upload "$TAG" "$f" --repo "$GH_REPO" --clobber`) so rerunning a release after configuring signing keys seamlessly refreshes `kucode-debug.apk` and attaches `kucode-release.apk` / `kucode-release.aab`.
   - Keep strict byte-identical `cmp` (never-clobber) for `debian-manifest.txt`, `THIRD_PARTY_NOTICES.md`, and the separate `Publish pinned runtime assets (never clobber)` step.
4. **Subagent Checklist Hardening (`.agents/agents/ship-implementer.md`, `.agents/agents/ship-reviewer.md`)**:
   - Preserve all Guard 11 frontmatter invariants (`ship-reviewer` strictly read-only `pro`, `ship-implementer` `inherit`).
   - Add concrete 2-strikes checklists from `v0.10.2`:
     - Dangling symlink confinement (`fs.lstatSync` + `ENOENT`, never `fs.existsSync` on confined paths)
     - Dynamic construction of dummy token fixtures in tests (`'ghp_' + ...`, `'sk-' + 'proj-' + ...`)
     - In-flight lock preservation (`isPrompting` / `sessionGen`) across disconnect/reconnect helpers
     - Intervening-edit conflict detection before rollback/Undo
     - Strict `allow_once`-only enforcement in automated permission classifiers
5. **Record Real-Device Verification for `v0.10.2` (`AC-8`)**:
   - Update `docs/specs/acp-copilot-ux/acceptance.json` `AC-8` to `"passed": true`, `"status": "PASSED"` with user-confirmed real-device operation note.

---

## 2. Non-Goals

- Do **not** bump APK version (`0.10.2` / `versionCode = 13` remains unchanged).
- Do **not** modify `runtime-assets.lock.json`, `proguard-rules.pro`, `network_security_config.xml`, or any existing locked oracle tests.
- Do **not** weaken any existing guard (Guards 1–11) or `Publish pinned runtime assets (never clobber)`.

---

## 3. Public Contracts (For S3a Clean-Room Oracle Author)

### 3.1 `scripts/guards/run-all-guards.mjs` (Guard 12)
- `runGuards(repoRoot, { changedOnly })` emits:
  - `ruleId: "no-exists-sync-symlink-bypass"` when:
    - `android/app/src/main/assets/kucode-tools/acp-client.js` contains `\bfs\.existsSync\s*\(` (outside comments? Even simpler and stricter: any non-comment line matching `\bfs\.existsSync\s*\(` in `acp-client.js`), OR
    - any `android/app/src/main/assets/kucode-tools/*.js` contains `\bfs\.existsSync\s*\(\s*(?:safePath|probe|targetPath|validated)\b`.
  - `ruleId: "no-webview-innerhtml"` when any non-comment line in `android/app/src/main/assets/kucode-tools/*.js` contains `(?:\.innerHTML\b|\.outerHTML\b|\.insertAdjacentHTML\s*\(|\bdocument\.write\s*\()`.
- Running `runGuards(REPO_ROOT, { changedOnly: false })` on the live repository MUST return `passed: true`.

### 3.2 `.agents/skills/ship/scripts/state.mjs` (`--branch` Support)
- Exports `normalizeBranchSlug(branchName)`: trims `branchName` and replaces `/[^a-zA-Z0-9._-]/g` with `'_'` (returning `""` if empty).
- `resolveStatePath(cwd = process.cwd(), branchOverride = "")`:
  1. If `process.env.KUCODE_SHIP_STATE_FILE` is set -> `path.resolve(process.env.KUCODE_SHIP_STATE_FILE)`.
  2. Else if `branchOverride` or `process.env.KUCODE_SHIP_BRANCH` is non-empty -> `path.join(cwd, ".ship", "runs", `${normalizeBranchSlug(branchOverride || process.env.KUCODE_SHIP_BRANCH)}.json`)`.
  3. Else -> `path.join(cwd, ".ship", "runs", `${getBranchSlug(cwd)}.json`)`.
- CLI supports `--branch <name>` on every subcommand (`status`, `init`, `approve-contract`, `lock-oracle`, `transition`, `record-retry`, `record-grill`, `set-gate`, `escalate`, `resume`), even when git `HEAD` is on `main`!

### 3.3 `.github/workflows/ci.yml` (`Publish GitHub Release on v* tag`)
- For `*.apk` and `*.aab` inside `Publish GitHub Release on v* tag`: uses `gh release upload "$TAG" "$f" --repo "$GH_REPO" --clobber` when overwriting or uploading APK/AAB assets on a tag rerun.
- For `debian-manifest.txt` and `THIRD_PARTY_NOTICES.md` inside `Publish GitHub Release on v* tag`, AND for every file inside `Publish pinned runtime assets (never clobber)`: preserves strict `cmp "$f" "$tmp/$name"` (no `--clobber`).

### 3.4 `.agents/agents/ship-implementer.md` & `.agents/agents/ship-reviewer.md`
- Both remain 100% compliant with Guard 11 (`custom-subagent-frontmatter`).
- `ship-implementer.md` explicitly documents: `lstatSync` over `existsSync` for path confinement, dynamic dummy token construction in tests, preserving in-flight locks across reconnect helpers, and intervening-edit detection before Undo/rollback.
- `ship-reviewer.md` explicitly includes audit bullets for: dangling symlink (`lstatSync` vs `existsSync`), in-flight lock preservation across reconnect/disconnect helpers, intervening-edit conflict detection before rollback/Undo, and `allow_once`-only restriction on automated permission modes.

### 3.5 `acp-webview.js` & `docs/specs/acp-copilot-ux/acceptance.json`
- `acp-webview.js` removes `fs.existsSync(safePath)` in `attachDiagnosticsPrompt`, probing with `fs.lstatSync(safePath)` directly (catching `ENOENT`).
- `docs/specs/acp-copilot-ux/acceptance.json` records `AC-8` as `"passed": true`, `"status": "PASSED"`.

---

## 4. Layer / Ownership Plan (`S3b`)

- **Wave 1 (Parallel, 2 workers, disjoint files)**:
  - **Worker 1A (`standard` / `flash`)**: `scripts/guards/run-all-guards.mjs`, `.agents/skills/ship/scripts/state.mjs`, `tests/agentic-harness.test.cjs`
  - **Worker 1B (`standard` / `flash`)**: `.github/workflows/ci.yml`, `.agents/agents/ship-implementer.md`, `.agents/agents/ship-reviewer.md`, `android/app/src/main/assets/kucode-tools/acp-webview.js`, `docs/specs/acp-copilot-ux/acceptance.json`

---

## 5. Explicit Protected Path Unlocks Requested at S2 (`allowedProtectedPaths`)

1. `scripts/guards/run-all-guards.mjs` — Add deterministic Guard 12 (`no-exists-sync-symlink-bypass` & `no-webview-innerhtml`).
2. `.github/workflows/ci.yml` — Allow `--clobber` for `*.apk`/`*.aab` on `v*` tag reruns while preserving strict never-clobber `cmp` on notices and pinned runtime assets.
3. `.agents/agents/ship-implementer.md` — Add 2-strikes implementation checklist items.
4. `.agents/agents/ship-reviewer.md` — Add 2-strikes adversarial audit checklist items.

(Note: `.agents/skills/ship/scripts/state.mjs` is under `.agents/skills/` and is not in `protectedPatterns`, while `.env*` / `*.keystore` remain permanently locked.)

---

## 6. Rollback Plan

- Pure harness/CI/docs/1-line cleanup PR (`merge-only`). Reverting the squash commit on `main` restores prior guard/CI/prompt behavior cleanly with zero impact on released `v0.10.2` artifacts or user data.
