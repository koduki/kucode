# Feature Spec: Harness Hardening — Strict-CSP Inline Style Guard, Conflict Fail-Fast & Post-Merge State Lookup

- **Slug**: `harness-csp-guard-and-gate-fixes`
- **Branch**: `chore/harness-csp-guard-and-gate-fixes`
- **Delivery Target**: `merge-only` (squash merge to `main`, delete branch, no release tag)
- **Allowed Protected Paths**: `["scripts/guards/run-all-guards.mjs"]` *(explicit S2 human unlock requested)*

---

## 1. Problem Statement & Real-Run Evidence ("2 Strikes -> Guard")

During the real-device diagnostic fix run (PR #43) and parallel PR #42 merge, three concrete harness defects surfaced:
1. **Strict-CSP WebView Inline `style=` Regression (2 Strikes)**:
   `android/app/src/main/assets/kucode-tools/acp-webview.js` declares a strict nonce-based CSP (`style-src ${cspSource} 'nonce-${nonce}';` without `'unsafe-inline'`), yet inline HTML `style="..."` attributes slipped in both prior to `0.10.1` (`#setupDesc`, `#permTitle`, `#stopBtn`) and again in PR #42 (`#implicitChip`, `#modelSelect`). No static guard caught this at pre-commit or CI time.
2. **10-Minute Polling Stall on Conflicting PRs in `wait-pr-gates.mjs`**:
   When `main` moved ahead while PR #43 was open, PR #43 entered `mergeable: "CONFLICTING"` / `mergeStateStatus: "DIRTY"`. GitHub Actions skips `pull_request` workflows for conflicting PRs (`statusCheckRollup` remains empty), causing `wait-pr-gates.mjs` to loop on `ci=none` until timeout even after Codex finished cleanly.
3. **Post-Merge State Resolution Failure After `gh pr merge --delete-branch`**:
   In `S6_AUTO_MERGE_AND_DEPLOY`, `gh pr merge <pr> --squash --delete-branch` deletes the feature branch and switches local `HEAD` back to `main`. Subsequent `state.mjs transition S7_POST_DEPLOY_VERIFY` / `S8_HARNESS_LEARN` / `DONE` calls then looked up `.ship/runs/main.json` instead of the active feature run checkpoint, failing with `No active /ship state found`.

---

## 2. Goals & Non-Goals

### Goals
1. Add **Guard 12 (`webview-csp-no-inline-style`)** to `scripts/guards/run-all-guards.mjs` to deterministically block inline HTML `style="..."`/`style='...'` attributes in strict nonce-CSP WebView assets under `android/app/src/main/assets/`.
2. Add fail-fast merge conflict detection (`mergeable === "CONFLICTING"` or `mergeStateStatus === "DIRTY"`) to `.agents/skills/ship/scripts/wait-pr-gates.mjs`, returning `nextAction: "resolve_conflicts"` (`exitCode: 2`, `mergeConflict: true`) immediately without wasting timeout budget or posting `@codex review` on a dirty PR.
3. Add global `--state <path>` / `--branch <name>` flags and safe post-merge `defaultBranch` active-run fallback (`S6`/`S7`/`S8`) to `.agents/skills/ship/scripts/state.mjs`.
4. Document `resolve_conflicts` handling and `--state`/`--branch` usage in `.agents/skills/ship/SKILL.md`.

### Non-Goals
- Modifying Android Kotlin/Java production code, WebView runtime behavior, or `runtime-assets.lock.json`.
- Unlocking any protected path other than `scripts/guards/run-all-guards.mjs`.
- Weakening or altering any existing Guards 1–11 or existing `wait-pr-gates.mjs` / `state.mjs` contracts.
- Publishing a release tag (`deployTarget: "merge-only"`).

---

## 3. Public Contracts & Behavioral Requirements

### 3.1 Guard 12: `webview-csp-no-inline-style` (`scripts/guards/run-all-guards.mjs`)
- **Rule ID**: `"webview-csp-no-inline-style"`
- **Target Files**: Any text code file under `android/app/src/main/assets/` with extension `.html`, `.js`, `.cjs`, `.mjs`, `.ts`, or `.tsx`.
- **Strict-CSP Trigger**: Applies ONLY when the file contains a `Content-Security-Policy` string whose `style-src` directive includes `'nonce-` (case-insensitive) and does **NOT** include `'unsafe-inline'` or `'unsafe-hashes'` (within that `style-src` directive before the terminating `;`, `"`, `'`, or `>`).
- **Detection Rules**:
  - Strips `<script ...>...</script>` tag bodies while preserving line counts (so JS CSSOM assignments like `el.style.display = 'none'` inside `<script>` are ignored, and reported line numbers remain exact 1-based source line numbers).
  - Outside `<script>` blocks, scans HTML opening tags (`<tagName ...>`) — including multi-line opening tags — for any inline `style` attribute preceded by whitespace (`\sstyle\s*=\s*["']`, case-insensitive).
  - MUST NOT flag:
    - `<style nonce="...">` elements (tag name `style`, not attribute `style=`).
    - Non-`style` attributes ending in `style` (e.g., `data-style="x"`, `aria-style="x"`).
    - JS CSSOM writes inside `<script>...</script>` (e.g., `stopBtn.style.display = 'none'`).
    - Files without a strict nonce `style-src` CSP (e.g., `android/app/src/main/assets/boot.html`, or files explicitly containing `style-src 'unsafe-inline'`).
  - For each detected inline `style=` attribute, records a violation `{ ruleId: "webview-csp-no-inline-style", file, line, detail, remediation }` with exact 1-based line number and actionable remediation advising CSS rules in `<style nonce="...">` + class toggling.
- **Live Repository Invariant**: `runGuards(REPO_ROOT, { changedOnly: false })` MUST pass with 0 violations on the repository.

### 3.2 Fail-Fast Merge Conflict Detection (`.agents/skills/ship/scripts/wait-pr-gates.mjs`)
- **`evaluateGateVerdict({ ciPassed, codex, timedOut, mergeConflict = false })`**:
  - When `mergeConflict === true`, returns immediately (taking precedence over `!ciPassed` and Codex status):
    ```json
    {
      "readyToAutoMerge": false,
      "exitCode": 2,
      "nextAction": "resolve_conflicts",
      "escalateReason": null
    }
    ```
  - When `mergeConflict` is omitted or `false`, preserves all existing verdict behavior identically.
- **`pollPr(prNumber, options)`**:
  - Requests `statusCheckRollup,reviews,comments,headRefOid,url,mergeable,mergeStateStatus` in `gh pr view`.
  - Considers a merge conflict confirmed when `String(pr.mergeable || "").toUpperCase() === "CONFLICTING"` OR `String(pr.mergeStateStatus || "").toUpperCase() === "DIRTY"`.
  - MUST NOT treat transient `mergeable === "UNKNOWN"`, `mergeStateStatus === "UNKNOWN"`, or omitted fields as a conflict.
  - When a merge conflict is confirmed:
    - Exits the polling loop immediately on that poll iteration without sleeping or waiting for CI/Codex timeouts.
    - Does NOT post `@codex review` auto-mention comments while conflicted.
    - Returns a report containing `mergeConflict: true`, `mergeable` (normalized string or `null`), `mergeStateStatus` (normalized string or `null`), `readyToAutoMerge: false`, `exitCode: 2`, `nextAction: "resolve_conflicts"`, `escalateReason: null`.
  - When no merge conflict occurs, includes `mergeConflict: false` in the returned report and preserves all existing return fields and exit codes.

### 3.3 Post-Merge & Explicit State Lookup (`.agents/skills/ship/scripts/state.mjs`)
- **`resolveStatePath(cwd = process.cwd(), options = {})`**:
  - Precedence order:
    1. `options.statePath`: returns `path.resolve(cwd, options.statePath)`.
    2. `options.branch`: returns `path.join(cwd, ".ship", "runs", `${sanitizeBranchSlug(options.branch)}.json`)` (using the same sanitization `replace(/[^a-zA-Z0-9._-]/g, "_")`).
    3. `process.env.KUCODE_SHIP_STATE_FILE`: returns `path.resolve(process.env.KUCODE_SHIP_STATE_FILE)`.
    4. Current branch path `<cwd>/.ship/runs/<getBranchSlug(cwd)>.json`.
    5. **Post-merge `defaultBranch` fallback**: Triggered ONLY when `options.allowPostMergeFallback === true`, none of (1)–(3) are set, the current branch slug equals `cfg.project.defaultBranch || "main"`, AND the default branch state file either does not exist or has `currentState === "DONE"`:
       - Reads `<cwd>/.ship/runs/*.json` and collects all valid run files whose `currentState` is one of `S6_AUTO_MERGE_AND_DEPLOY`, `S7_POST_DEPLOY_VERIFY`, or `S8_HARNESS_LEARN`.
       - If **exactly 1** candidate exists: returns that candidate's absolute file path.
       - If **more than 1** candidate exists: throws an `Error` mentioning ambiguity and advising `--state <path>` or `--branch <name>` (MUST NOT silently pick one).
       - If **0** candidates exist: returns the default `<cwd>/.ship/runs/<defaultBranch>.json`.
- **CLI Global Flags**:
  - Every `state.mjs` CLI subcommand accepts optional `--state <path>` / `--state=<path>` and `--branch <name>` / `--branch=<name>` flags anywhere in `argv` and strips them before command-specific argument parsing (so `resume`, `escalate`, `transition`, `status`, `record-finding`, `reset` all work cleanly with `--state`/`--branch`).
  - Passing `--state` or `--branch` without a value MUST fail with a clear non-zero JSON error.
  - CLI commands `status`, `transition`, `record-finding`, `escalate`, and `resume` invoke `resolveStatePath(cwd, { statePath, branch, allowPostMergeFallback: true })`.
  - CLI command `init` MUST NOT use post-merge fallback (`allowPostMergeFallback: false`).

### 3.4 Documentation Update (`.agents/skills/ship/SKILL.md`)
- Update `S5_PR_CI_HEAL_LOOP` in `.agents/skills/ship/SKILL.md` to document handling `nextAction === "resolve_conflicts"`.
- Update `S6`/`S7`/`S8` notes to mention automatic post-merge state resolution on `main` (and `--state` / `--branch` disambiguation if multiple runs exist).

---

## 4. Clean-Room Oracle Test Plan (`S3a`)

- **Node Oracle**: `tests/oracle/harness-csp-guard-and-gate-fixes.oracle.test.cjs`
  - Covers `AC-1` (Guard 12 violation detection on inline `style=` in strict nonce-CSP WebView assets, multi-line tags, exact line numbers, and zero false positives on `<script>` CSSOM, `<style nonce>`, `data-style`, non-CSP `boot.html`, `'unsafe-inline'`, and live repo).
  - Covers `AC-2` (`wait-pr-gates.mjs` `evaluateGateVerdict` and `pollPr` fail-fast `resolve_conflicts` on `CONFLICTING`/`DIRTY`, ignoring transient `UNKNOWN`, suppressing `@codex review` on dirty PRs, and preserving non-conflict flows).
  - Covers `AC-3` (`state.mjs` `resolveStatePath` and CLI `--state`/`--branch` global flags + post-merge `main` fallback for unique `S6`/`S7`/`S8` run + ambiguity error on multiple post-merge runs + no fallback on `init`).
  - Covers `AC-4` (`.agents/skills/ship/SKILL.md` documents `resolve_conflicts` and post-merge `--state`/`--branch` state lookup).

---

## 5. Layer & File Ownership Plan (`S3b`)

- **Wave 1 (Parallel, 2 `standard` / `flash` workers with strictly disjoint file ownership)**:
  - **Worker A (Guard 12)**:
    - `scripts/guards/run-all-guards.mjs` *(protected path — unlocked via S2 `allowedProtectedPaths`)*
  - **Worker B (`/ship` Gate & State Scripts + Docs + Harness Unit Tests)**:
    - `.agents/skills/ship/scripts/wait-pr-gates.mjs`
    - `.agents/skills/ship/scripts/state.mjs`
    - `.agents/skills/ship/SKILL.md`
    - `tests/agentic-harness.test.cjs` (optional unit test additions)

---

## 6. Rollback Plan

- `git revert <merge-commit>` cleanly removes Guard 12 and restores prior `wait-pr-gates.mjs`, `state.mjs`, and `SKILL.md` with zero impact on application code, runtime assets, or persisted user data.
