'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('ship.config.json defines cloud-first Remote Agents, 1-gate, one-by-one grilling, Clean-Room Oracle, and Codex 10-min policy', async () => {
  const { loadShipConfig } = await import('../.agents/skills/ship/scripts/state.mjs');
  const cfg = loadShipConfig(REPO_ROOT);
  assert.equal(cfg.project.repository, 'koduki/kucode');
  assert.equal(cfg.execution.primaryEnvironment, 'remote-agent');
  assert.equal(cfg.execution.subagentWorkspaceMode, 'inherit');
  assert.deepEqual(cfg.execution.agents, {
    recon: 'ship-recon',
    architect: 'ship-architect',
    oracleAuthor: 'oracle-test-author',
    implementer: 'ship-implementer',
    verifier: 'ship-verifier',
    reviewer: 'ship-reviewer',
  });
  assert.deepEqual(cfg.execution.models, {
    orchestrator: 'inherit',
    recon: 'flash',
    architect: 'pro',
    oracleAuthor: 'pro',
    implementer: 'inherit',
    verifier: 'flash',
    reviewer: 'pro',
  });
  assert.deepEqual(cfg.execution.implementerTiers, {
    standard: 'flash',
    complex: 'inherit',
  });
  assert.ok(cfg.boundaries.protectedPatterns.includes('(^|/)\\.agents/agents/'));
  assert.equal(cfg.grilling.mode, 'one-by-one');
  assert.equal(cfg.grilling.autoSkipWhenClear, true);
  assert.equal(cfg.grilling.maxQuestions, 20);
  assert.deepEqual(cfg.humanGates, ['S2_CONTRACT_LOCK']);
  assert.equal(cfg.oracleTesting.enabled, true);
  assert.equal(cfg.oracleTesting.requireSeparateAgentProcess, true);
  assert.equal(cfg.oracleTesting.authorBeforeImplementation, true);
  assert.equal(cfg.oracleTesting.forbidReadingImplementationDiff, true);
  assert.equal(cfg.oracleTesting.lockOracleDuringImplementation, true);
  assert.equal(cfg.codexReview.primarySurface, 'github-app');
  assert.equal(cfg.codexReview.timeoutSeconds, 600);
  assert.equal(cfg.codexReview.runningGraceSeconds, 300);
  assert.equal(cfg.codexReview.maxTotalTimeoutSeconds, 900);
  assert.equal(cfg.codexReview.onTimeoutOrQuota, 'escalate');
  assert.equal(cfg.ciSelfHeal.track, 'subscription-only');
  assert.equal(cfg.ciSelfHeal.microFixMaxLines, 50);
});

test('run-all-guards passes cleanly on the live KuCode repository', async () => {
  const { runGuards } = await import('../scripts/guards/run-all-guards.mjs');
  const report = runGuards(REPO_ROOT, { changedOnly: false });
  assert.equal(report.passed, true, `Unexpected guard violations: ${JSON.stringify(report.violations, null, 2)}`);
  assert.ok(report.checkedFiles > 20);
});

test('run-all-guards blocks suppressions, skips, trust regressions, module leaks, build drift, secrets, and weak oracle tests', async () => {
  const { runGuards } = await import('../scripts/guards/run-all-guards.mjs');
  const tmp = makeTempDir('kucode-guard-test-');
  try {
    const write = (rel, content) => {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    write('android/app/src/main/assets/kucode-android/extension.js',
      '// eslint-disable-next-line\nconst x = require("../kucode-tools/acp-client.js");\n');
    write('android/app/src/main/assets/kucode-android/package.json',
      JSON.stringify({ capabilities: { untrustedWorkspaces: { supported: true } } }));
    write('android/app/src/main/assets/kucode-tools/package.json',
      JSON.stringify({
        capabilities: { untrustedWorkspaces: { supported: true } },
        contributes: { configuration: { properties: { 'kucode.acp.defaultAgent': { scope: 'window' } } } },
      }));
    write('tests/bad.test.cjs', 'test.skip("weakened", () => {});\n');
    write('tests/oracle/empty.oracle.test.cjs', 'const test = require("node:test"); test("no ac or assert", () => {});\n');
    write('android/app/src/main/java/dev/koduki/kucode/Foo.kt',
      '@Suppress("UNCHECKED_CAST")\nclass Foo { val tok = "ghp_1234567890abcdefghijklmno" }\n');
    write('android/app/build.gradle.kts', 'android { defaultConfig { targetSdk = 34 } }\n');
    write('scripts/bad.sh', 'openvscode-server --disable-workspace-trust\n');
    write('runtime-assets.lock.json', JSON.stringify({ abi: 'x86_64', assets: {} }));
    write('release.keystore', 'dummy');

    const report = runGuards(tmp, { changedOnly: false });
    assert.equal(report.passed, false);
    const ids = new Set(report.violations.map((v) => v.ruleId));

    for (const expected of [
      'no-lint-or-type-bypass',
      'no-test-skip-or-ignore',
      'no-new-kotlin-suppress',
      'no-workspace-trust-disable',
      'workspace-trust-and-acp-scope',
      'extension-module-boundary',
      'android-build-invariants',
      'no-secret-or-keystore-commit',
      'runtime-lock-and-license-presence',
      'oracle-test-integrity',
    ]) {
      assert.ok(ids.has(expected), `Expected violation ${expected}, got: ${Array.from(ids).join(', ')}`);
    }
    assert.ok(report.violations.every((v) => v.remediation && v.remediation.length > 10));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Guard 11 validates .agents/agents/*.md frontmatter, official tool allowlist, model tiers, and read-only enforcement', async () => {
  const { runGuards } = await import('../scripts/guards/run-all-guards.mjs');

  const liveAgentsDir = path.join(REPO_ROOT, '.agents', 'agents');
  const liveAgentFiles = fs.readdirSync(liveAgentsDir).filter((f) => f.endsWith('.md')).sort();
  assert.deepEqual(liveAgentFiles, [
    'oracle-test-author.md',
    'ship-architect.md',
    'ship-implementer.md',
    'ship-recon.md',
    'ship-reviewer.md',
    'ship-verifier.md',
  ]);

  const tmp = makeTempDir('kucode-guard11-test-');
  try {
    const write = (rel, content) => {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    // Required OSS files so only Guard 11 triggers
    write('LICENSE', 'MIT\n');
    write('THIRD_PARTY_NOTICES.md', 'notices\n');
    write('LICENSES/MIT-OpenVSCode.txt', 'MIT\n');

    // (a) Misspelled/unmapped tool name
    write('.agents/agents/bad-tool.md', [
      '---',
      'name: bad-tool',
      'description: Agent with unmapped tool',
      'tools:',
      '  - view_file',
      '  - read_file_typo',
      'subagent: true',
      'model: flash',
      'commandExecutionPolicy: sandbox',
      '---',
      '# Prompt',
    ].join('\n'));

    // (b) Invalid model tier
    write('.agents/agents/bad-model.md', [
      '---',
      'name: bad-model',
      'description: Agent with invalid model tier',
      'tools: [view_file, send_message]',
      'subagent: true',
      'model: gpt-99',
      'commandExecutionPolicy: sandbox',
      '---',
      '# Prompt',
    ].join('\n'));

    // (c) Read-only subagent accidentally granted write tool
    write('.agents/agents/ship-verifier.md', [
      '---',
      'name: ship-verifier',
      'description: Read-only verifier with forbidden write tool',
      'tools:',
      '  - view_file',
      '  - write_to_file',
      '  - run_command',
      'subagent: true',
      'model: flash',
      'commandExecutionPolicy: sandbox',
      '---',
      '# Prompt',
    ].join('\n'));

    // (d) Read-only pre-PR reviewer accidentally granted write tool
    write('.agents/agents/ship-reviewer.md', [
      '---',
      'name: ship-reviewer',
      'description: Read-only reviewer with forbidden write tool',
      'tools:',
      '  - view_file',
      '  - write_to_file',
      '  - run_command',
      'subagent: true',
      'model: pro',
      'commandExecutionPolicy: sandbox',
      '---',
      '# Prompt',
    ].join('\n'));

    const report = runGuards(tmp, { changedOnly: false });
    assert.equal(report.passed, false);
    const guard11 = report.violations.filter((v) => v.ruleId === 'custom-subagent-frontmatter');
    assert.equal(guard11.length, 4, `Expected 4 Guard 11 violations, got: ${JSON.stringify(guard11, null, 2)}`);
    assert.ok(guard11.some((v) => v.file.endsWith('bad-tool.md') && /read_file_typo/.test(v.detail)));
    assert.ok(guard11.some((v) => v.file.endsWith('bad-model.md') && /gpt-99/.test(v.detail)));
    assert.ok(guard11.some((v) => v.file.endsWith('ship-verifier.md') && /write_to_file/.test(v.detail)));
    assert.ok(guard11.some((v) => v.file.endsWith('ship-reviewer.md') && /write_to_file/.test(v.detail)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('guard-boundaries enforces two-way Clean-Room Oracle isolation, S2 allowedProtectedPaths, and never-unlockable secrets', async () => {
  const { evaluateBoundaryWrite } = await import('../.agents/skills/ship/scripts/guard-boundaries.mjs');
  const { loadShipConfig } = await import('../.agents/skills/ship/scripts/state.mjs');
  const config = loadShipConfig(REPO_ROOT);

  assert.equal(evaluateBoundaryWrite('/repo/.github/workflows/ci.yml', { config }).decision, 'deny');
  assert.equal(evaluateBoundaryWrite('/repo/runtime-assets.lock.json', { config }).decision, 'deny');
  assert.equal(evaluateBoundaryWrite('/repo/scripts/guards/run-all-guards.mjs', { config }).decision, 'deny');
  assert.equal(evaluateBoundaryWrite('/repo/.agents/ship.config.json', { config }).decision, 'deny');
  assert.equal(evaluateBoundaryWrite('/repo/.agents/agents/ship-verifier.md', { config }).decision, 'deny');
  assert.equal(
    evaluateBoundaryWrite('/repo/.agents/agents/ship-verifier.md', {
      config,
      allowedProtectedPaths: ['.agents/agents/ship-verifier.md'],
    }).decision,
    'allow',
  );

  // Explicit S2 approval unlocks only the approved protected path
  assert.equal(
    evaluateBoundaryWrite('/repo/runtime-assets.lock.json', {
      config,
      currentState: 'S3b_IMPL_WORKFLOW',
      contractLocked: true,
      oracleLocked: true,
      allowedProtectedPaths: ['runtime-assets.lock.json'],
    }).decision,
    'allow',
  );
  assert.equal(
    evaluateBoundaryWrite('/repo/.github/workflows/ci.yml', {
      config,
      currentState: 'S3b_IMPL_WORKFLOW',
      contractLocked: true,
      oracleLocked: true,
      allowedProtectedPaths: ['runtime-assets.lock.json'],
    }).decision,
    'deny',
  );

  // Secrets & signing files are NEVER unlockable even if listed in allowedProtectedPaths
  assert.equal(
    evaluateBoundaryWrite('/repo/.env.production', {
      config,
      allowedProtectedPaths: ['.env.production'],
    }).decision,
    'deny',
  );
  assert.equal(
    evaluateBoundaryWrite('/repo/release.keystore', {
      config,
      allowedProtectedPaths: ['release.keystore'],
    }).decision,
    'deny',
  );

  // Two-way Clean-Room Oracle Isolation:
  // 1) During S3a_ORACLE_TEST_GEN: ONLY oracle test files may be written; production code is blocked!
  assert.equal(
    evaluateBoundaryWrite('/repo/tests/oracle/xr-focus.oracle.test.cjs', {
      config,
      currentState: 'S3a_ORACLE_TEST_GEN',
      contractLocked: true,
      oracleLocked: false,
    }).decision,
    'allow',
  );
  assert.equal(
    evaluateBoundaryWrite('/repo/android/app/src/main/java/dev/koduki/kucode/MainActivity.kt', {
      config,
      currentState: 'S3a_ORACLE_TEST_GEN',
      contractLocked: true,
      oracleLocked: false,
    }).decision,
    'deny',
  );

  // 2) After lock-oracle (S3b onward): production code is allowed, but ALL oracle tests are hard-locked!
  assert.equal(
    evaluateBoundaryWrite('/repo/tests/oracle/xr-focus.oracle.test.cjs', {
      config,
      currentState: 'S3b_IMPL_WORKFLOW',
      contractLocked: true,
      oracleLocked: true,
      oracleTestFiles: ['tests/oracle/xr-focus.oracle.test.cjs'],
    }).decision,
    'deny',
  );
  assert.equal(
    evaluateBoundaryWrite('/repo/android/app/src/test/java/dev/koduki/kucode/oracle/XrFocusOracleTest.kt', {
      config,
      currentState: 'S3b_IMPL_WORKFLOW',
      contractLocked: true,
      oracleLocked: true,
    }).decision,
    'deny',
  );
  assert.equal(
    evaluateBoundaryWrite('/repo/android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt', {
      config,
      currentState: 'S3b_IMPL_WORKFLOW',
      contractLocked: true,
      oracleLocked: true,
    }).decision,
    'allow',
  );

  // Contracts editable before S2 approval, locked after
  assert.equal(evaluateBoundaryWrite('/repo/docs/specs/new-feat/spec.md', { config, contractLocked: false }).decision, 'allow');
  assert.equal(evaluateBoundaryWrite('/repo/docs/specs/new-feat/spec.md', { config, contractLocked: true }).decision, 'deny');
});

test('guard-commands blocks hook bypass, force push, secret prints, and Stable KuCode tampering', async () => {
  const { evaluateCommand } = await import('../.agents/skills/ship/scripts/guard-commands.mjs');
  const { loadShipConfig } = await import('../.agents/skills/ship/scripts/state.mjs');
  const config = loadShipConfig(REPO_ROOT);

  assert.equal(evaluateCommand('git commit -m "x" --no-verify', { config }).decision, 'deny');
  assert.equal(evaluateCommand('git push --force origin feat/x', { config }).decision, 'deny');
  assert.equal(evaluateCommand('git reset --hard HEAD~1', { config }).decision, 'deny');
  assert.equal(evaluateCommand('adb uninstall dev.koduki.kucode', { config }).decision, 'deny');
  assert.equal(evaluateCommand('kucode android install app.apk dev.koduki.kucode', { config }).decision, 'deny');
  assert.equal(evaluateCommand('gh auth token', { config }).decision, 'deny');

  assert.equal(evaluateCommand('adb install -r app-debug.apk', { config }).decision, 'allow');
  assert.equal(evaluateCommand('kucode android install app-debug.apk dev.koduki.kucode.debug', { config }).decision, 'allow');
  assert.equal(evaluateCommand('node --test tests/agentic-harness.test.cjs', { config }).decision, 'allow');
});

test('/ship state machine enforces S3a oracle-before-impl lock, --oracle-passed, CI+Codex preconditions, retry caps, and Stop hook', async () => {
  const stateMod = await import('../.agents/skills/ship/scripts/state.mjs');
  const stopMod = await import('../.agents/skills/ship/scripts/stop-driver.mjs');
  const sessionInitMod = await import('../.agents/skills/ship/scripts/session-init.mjs');
  const tmp = makeTempDir('kucode-ship-state-');
  const statePath = path.join(tmp, '.ship', 'runs', 'feat_demo.json');

  try {
    stateMod.initRun(statePath, 'Add XR focus indicator', { cwd: REPO_ROOT });
    assert.throws(() => stateMod.transitionState(statePath, 'S3a_ORACLE_TEST_GEN'), /contractLocked=true/);

    stateMod.transitionState(statePath, 'S2_CONTRACT_LOCK');
    assert.equal(stopMod.evaluateStop({ fullyIdle: true }, statePath).decision, 'allow');

    // Approve contract -> enters S3a_ORACLE_TEST_GEN first (NOT S3b)
    const approved = stateMod.approveContract(statePath, {
      specPath: 'docs/specs/demo/spec.md',
      deployTarget: 'merge-only',
      allowedProtectedPaths: ['runtime-assets.lock.json'],
    });
    assert.equal(approved.contractLocked, true);
    assert.equal(approved.oracleLocked, false);
    assert.equal(approved.currentState, 'S3a_ORACLE_TEST_GEN');
    assert.equal(approved.gate, 'AUTO_PROCEED');

    // Cannot skip straight to S3b_IMPL_WORKFLOW before locking independent oracle tests!
    assert.throws(() => stateMod.transitionState(statePath, 'S3b_IMPL_WORKFLOW'), /oracle tests are authored and locked/);

    // lock-oracle rejects empty or unverified-Red oracle tests
    assert.throws(() => stateMod.lockOracle(statePath, { files: [] }), /requires at least one oracle test file/);
    assert.throws(
      () => stateMod.lockOracle(statePath, { files: ['tests/oracle/demo.oracle.test.cjs'], preImplRedVerified: false }),
      /pre-implementation Red failure/,
    );

    // Lock oracle with Red verification -> enters S3b_IMPL_WORKFLOW
    const locked = stateMod.lockOracle(statePath, {
      files: ['tests/oracle/demo.oracle.test.cjs'],
      preImplRedVerified: true,
    });
    assert.equal(locked.oracleLocked, true);
    assert.deepEqual(locked.oracleTestFiles, ['tests/oracle/demo.oracle.test.cjs']);
    assert.equal(locked.currentState, 'S3b_IMPL_WORKFLOW');

    // SessionStart hook surfaces active state
    const prevEnv = process.env.KUCODE_SHIP_STATE_FILE;
    process.env.KUCODE_SHIP_STATE_FILE = statePath;
    try {
      const initOut = sessionInitMod.runSessionInit(tmp);
      assert.equal(initOut.injectSteps.length, 1);
      assert.match(initOut.injectSteps[0].systemMessage.systemMessage, /S3b_IMPL_WORKFLOW/);
    } finally {
      if (prevEnv === undefined) delete process.env.KUCODE_SHIP_STATE_FILE;
      else process.env.KUCODE_SHIP_STATE_FILE = prevEnv;
    }

    // Stop hook auto-continues up to MAX_STALLS_PER_STATE then escalates
    for (let i = 0; i < stopMod.MAX_STALLS_PER_STATE; i++) {
      assert.equal(stopMod.evaluateStop({ fullyIdle: true }, statePath).decision, 'continue');
    }
    assert.equal(stopMod.evaluateStop({ fullyIdle: true }, statePath).decision, 'allow');
    assert.equal(stateMod.loadState(statePath).currentState, 'ESCALATED');

    // Resume after escalation returns to S3b because oracleLocked is already true
    const resumed = stateMod.approveContract(statePath);
    assert.equal(resumed.currentState, 'S3b_IMPL_WORKFLOW');

    // Cannot advance to S5_PR_CI_HEAL_LOOP without --oracle-passed
    assert.throws(() => stateMod.transitionState(statePath, 'S5_PR_CI_HEAL_LOOP', { prNumber: 99 }), /locked oracle tests pass/);

    // Advance with --oracle-passed -> S6 requires BOTH --ci-passed AND --codex-passed
    stateMod.transitionState(statePath, 'S5_PR_CI_HEAL_LOOP', { prNumber: 99, oraclePassed: true });
    assert.throws(() => stateMod.transitionState(statePath, 'S6_AUTO_MERGE_AND_DEPLOY'), /CI status is passed/);
    assert.throws(
      () => stateMod.transitionState(statePath, 'S6_AUTO_MERGE_AND_DEPLOY', { ciPassed: true }),
      /Codex PR review completes cleanly/,
    );

    // Retry cap (max 2) & 2-strikes guard promotion
    assert.equal(stateMod.recordRetry(statePath, 'ci', REPO_ROOT).exceeded, false);
    assert.equal(stateMod.recordRetry(statePath, 'ci', REPO_ROOT).exceeded, false);
    assert.equal(stateMod.recordRetry(statePath, 'ci', REPO_ROOT).exceeded, true);
    assert.equal(stateMod.recordFinding(statePath, 'acp-path-order', 'first hit').promoteToGuard, false);
    assert.equal(stateMod.recordFinding(statePath, 'acp-path-order', 'second hit').promoteToGuard, true);

    // Both gates passed -> S6 -> DONE
    stateMod.transitionState(statePath, 'S6_AUTO_MERGE_AND_DEPLOY', { ciPassed: true, codexPassed: true });
    stateMod.transitionState(statePath, 'DONE');
    assert.equal(stopMod.evaluateStop({ fullyIdle: true }, statePath).decision, 'allow');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('run-oracle-tests discovers and executes Node/Python clean-room oracle suites and supports --require-non-empty', async () => {
  const { runOracleSuites } = await import('../scripts/guards/run-oracle-tests.mjs');
  const tmp = makeTempDir('kucode-oracle-runner-');
  try {
    // Empty repo passes by default, fails with requireNonEmpty
    assert.equal(runOracleSuites(tmp, { requireNonEmpty: false }).passed, true);
    assert.equal(runOracleSuites(tmp, { requireNonEmpty: true }).passed, false);

    // Add a valid Node oracle test referencing AC-1
    const oracleDir = path.join(tmp, 'tests', 'oracle');
    fs.mkdirSync(oracleDir, { recursive: true });
    fs.writeFileSync(
      path.join(oracleDir, 'demo.oracle.test.cjs'),
      "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('[AC-1] contract passes', () => { assert.equal(1 + 1, 2); });\n",
      'utf8',
    );
    const res = runOracleSuites(tmp, { requireNonEmpty: true });
    assert.equal(res.passed, true);
    assert.equal(res.discovered.nodeFiles.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('LogSage CI log compressor filters noise and classifies failures within token budget', async () => {
  const { compressCiLog, formatMarkdown } = await import('../scripts/guards/ci-log-compressor.mjs');
  const rawLog = [
    ...Array.from({ length: 120 }, (_, i) => `2026-11-26T01:00:00.000Z Download https://repo.maven.apache.org/pkg-${i}.jar`),
    '2026-11-26T01:01:00.000Z > Task :app:compileDebugKotlin FAILED',
    '2026-11-26T01:01:00.100Z e: file:///work/android/app/src/main/java/dev/koduki/kucode/AndroidHostBridge.kt:42:13 Unresolved reference: fooBar',
    '2026-11-26T01:01:00.200Z FAILURE: Build failed with an exception.',
  ].join('\n');

  const report = compressCiLog(rawLog);
  assert.equal(report.category, 'gradle_compile');
  assert.ok(report.rawLineCount > 120);
  assert.ok(report.keyErrorLines.length < 15);
  assert.ok(report.suspectedFiles.some((f) => f.includes('AndroidHostBridge.kt:42')));
  const md = formatMarkdown(report);
  assert.ok(md.includes('gradle_compile'));
  assert.ok(md.length < 4000);
});

test('Codex PR gate verdict halts auto-merge on timeout or Plus quota limit and allows auto-merge only when clean', async () => {
  const { parseCodexReviewOutput } = await import('../.agents/skills/ship/scripts/run-codex-review.mjs');
  const { extractCodexFindings, evaluateGateVerdict } = await import('../.agents/skills/ship/scripts/wait-pr-gates.mjs');

  const localParsed = parseCodexReviewOutput('P1: Missing NOFOLLOW_LINKS check in WorkspaceDocumentStore.kt\nVerdict: patch is incorrect');
  assert.equal(localParsed.verdict, 'issues_found');
  assert.equal(localParsed.p1Count, 1);

  const prBlocking = extractCodexFindings(
    [{ author: { login: 'chatgpt-codex-connector[bot]' }, state: 'COMMENTED', body: 'Found 1 P0 security regression' }],
    [{ user: { login: 'chatgpt-codex-connector[bot]' }, path: 'acp-webview.js', line: 88, body: 'P1: workspace override accepted' }],
    [{ author: { login: 'human-reviewer' }, body: 'LGTM' }],
  );
  assert.equal(prBlocking.blockingCount, 2);
  assert.equal(evaluateGateVerdict({ ciPassed: true, codex: prBlocking, timedOut: false }).nextAction, 'fix_codex_findings');

  const prQuota = extractCodexFindings([], [], [
    { author: { login: 'chatgpt-codex-connector[bot]' }, body: 'Codex reached your ChatGPT Plus usage limit for code review.' },
  ]);
  const quotaVerdict = evaluateGateVerdict({ ciPassed: true, codex: prQuota, timedOut: false });
  assert.equal(quotaVerdict.readyToAutoMerge, false);
  assert.equal(quotaVerdict.exitCode, 3);
  assert.equal(quotaVerdict.nextAction, 'escalate_human');

  const prSilent = extractCodexFindings([], [], []);
  const timeoutVerdict = evaluateGateVerdict({ ciPassed: true, codex: prSilent, timedOut: true });
  assert.equal(timeoutVerdict.readyToAutoMerge, false);
  assert.equal(timeoutVerdict.exitCode, 3);
  assert.equal(timeoutVerdict.nextAction, 'escalate_human');

  const prClean = extractCodexFindings(
    [{ author: { login: 'chatgpt-codex-connector[bot]' }, state: 'COMMENTED', body: 'No major issues found.' }],
    [],
    [],
  );
  const cleanVerdict = evaluateGateVerdict({ ciPassed: true, codex: prClean, timedOut: false });
  assert.equal(cleanVerdict.readyToAutoMerge, true);
  assert.equal(cleanVerdict.exitCode, 0);
  assert.equal(cleanVerdict.nextAction, 'auto_merge');
});

test('Flight Recorder analyzer parses both session directories and exported KuCode AI Markdown bundles', async () => {
  const { analyzeSessionDir, parseKuCodeAiMarkdownBundle } = await import('../.agents/skills/ship/scripts/analyze-flight-recorder.mjs');
  const tmp = makeTempDir('kucode-flight-recorder-');
  try {
    fs.writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify({
      sessionId: 'sess-20261126-001',
      status: 'ENDED_ABNORMALLY',
      appVersion: '0.10.0-debug',
      packageName: 'dev.koduki.kucode.debug',
      buildSha: 'dc86353',
    }));
    fs.writeFileSync(path.join(tmp, 'events.alerts.jsonl'), [
      JSON.stringify({ level: 'WARN', source: 'launcher', msg: 'Port 18765 busy, retrying' }),
      JSON.stringify({ level: 'FATAL', source: 'proot', msg: 'SIGSEGV in guest bootstrap' }),
    ].join('\n'));
    fs.writeFileSync(path.join(tmp, 'metrics.jsonl'), [
      JSON.stringify({ pssMb: 320, freeDiskMb: 4096, lowMemory: false, serverAlive: true, thermalStatus: 'LIGHT' }),
      JSON.stringify({ pssMb: 512, freeDiskMb: 2048, lowMemory: true, serverAlive: false, thermalStatus: 'MODERATE' }),
    ].join('\n'));
    fs.writeFileSync(path.join(tmp, 'exit-trace.txt'), 'java.lang.IllegalStateException: PRoot exited 139\n  at OpenVsCodeLauncher.kt:210\n');
    fs.writeFileSync(path.join(tmp, 'vscode-sublogs.txt'), 'info ok\nERROR ptyhost crashed with SIGSEGV\n');

    const dirReport = analyzeSessionDir(tmp);
    assert.equal(dirReport.readOnly, true);
    assert.equal(dirReport.sessionId, 'sess-20261126-001');
    assert.equal(dirReport.abnormal, true);
    assert.equal(dirReport.alertsSummary.byLevel.FATAL, 1);
    assert.equal(dirReport.metricsSummary.maxPssMb, 512);

    const sampleMd = [
      '# KuCode AI セッション診断バンドル (Flight Recorder)',
      '- Schema: `2`',
      '- Session ID: `sess-aura-999`',
      '- Session Status: `ENDED_ABNORMALLY` (`CRASH_JVM`)',
      '- Exit / State Summary: `Uncaught IllegalStateException in RenderWorker`',
      '- Process PID: `4242` | App: `dev.koduki.kucode.debug 0.10.0-debug`',
      '- Device: `XREAL AURA` | Android: `15 (API 35)` | PageSize: `16384`',
      '',
      '## 1. AI トリアージ要約 (Anomaly & Error Digest)',
      '- Counters: `totalEvents=450, errors=2, warnings=3, knownBenignFiltered=12`',
      '- Detected Alerts (Chronological, up to 2):',
      '  - `[+00:12.100] [ERROR] [bridge]` Failed to open installer session',
      '  - `[+00:12.400] [FATAL] [jvm]` Uncaught IllegalStateException',
      '',
      '## 2. リソース & ヘルスメトリクス推移 (Metrics Timeline)',
      '| Offset | Trigger | Avail/Total RAM | PSS | Host CPU ms | JVM Heap | Native | FDs | Thr | DiskFree | Thermal | Bat | Net | State / View / Focus |',
      '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
      '| +00:12.000 | `periodic` | 1200/8192MB! | 510MB | 12000 | 90/256MB | 40MB | 120 | 30 | 2048MB | MODERATE | 80% | wifi | `RUNNING/EDITOR/focus=true/srv=false` |',
      '',
      '## 3. クラッシュ / OS 終了トレース (Crash & ApplicationExitInfo Trace)',
      '```text',
      'java.lang.IllegalStateException: boom',
      '  at dev.koduki.kucode.AndroidHostBridge.kt:188',
      '```',
      '',
      '## 4. 統合イベント・標準出力・WebView・Logcat タイムライン',
      '```text',
      'RAW_TIMELINE_SHOULD_BE_OMITTED_FROM_DIGEST',
      '```',
      '',
      '## 5. OpenVSCode 内部ログ抜粋 (remoteagent / ptyhost / remoteexthost)',
      '```text',
      'INFO startup',
      'ERROR ptyhost exited unexpectedly',
      '```',
    ].join('\n');

    const mdReport = parseKuCodeAiMarkdownBundle(sampleMd, 'kucode-bundle.md');
    assert.equal(mdReport.format, 'kucode-ai-markdown-bundle');
    assert.equal(mdReport.sessionId, 'sess-aura-999');
    assert.equal(mdReport.exitCategory, 'CRASH_JVM');
    assert.equal(mdReport.abnormal, true);
    assert.equal(mdReport.alerts.length, 2);
    assert.equal(mdReport.anomalousMetricRows.length, 1);
    assert.equal(mdReport.exitTraceHead.length, 2);
    assert.equal(mdReport.vscodeSublogErrors.length, 1);
    assert.equal(mdReport.omittedRawTimelineSection4, true);
    assert.equal(JSON.stringify(mdReport).includes('RAW_TIMELINE_SHOULD_BE_OMITTED_FROM_DIGEST'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('wait-pr-gates regression: unresolved state flag, running security_review, and running summary + review comment', async () => {
  const { extractCodexFindings, evaluateGateVerdict } = await import('../.agents/skills/ship/scripts/wait-pr-gates.mjs');
  const sinceIso = '2026-11-26T12:00:00.000Z';
  const headSha = 'abcdef1234567890abcdef1234567890abcdef12';

  // 1) Completed code_review with has_unresolved_findings: true (no fresh inline comment) -> blocking_findings & fix_codex_findings
  const unresolved = extractCodexFindings([], [], [
    {
      author: { login: 'chatgpt-codex-connector[bot]' },
      updatedAt: '2026-11-26T12:02:00.000Z',
      body: `Codex Review summary\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${headSha}","status":"completed","has_any_findings":true,"has_unresolved_findings":true}} -->`,
    },
  ], { sinceIso, headRefOid: headSha });
  assert.ok(unresolved.blockingCount >= 1);
  assert.equal(unresolved.status, 'blocking_findings');
  assert.equal(evaluateGateVerdict({ ciPassed: true, codex: unresolved, timedOut: false }).nextAction, 'fix_codex_findings');

  // 2) code_review completed (no unresolved findings) + security_review running -> running & escalate_human (never auto_merge)
  const secRunning = extractCodexFindings([], [], [
    {
      author: { login: 'chatgpt-codex-connector[bot]' },
      updatedAt: '2026-11-26T12:03:00.000Z',
      body: `Codex Review\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${headSha}","status":"completed","has_any_findings":false,"has_unresolved_findings":false},"security_review":{"commit_sha":"${headSha}","status":"running","has_any_findings":null,"has_unresolved_findings":null}} -->`,
    },
  ], { sinceIso, headRefOid: headSha });
  assert.equal(secRunning.status, 'running');
  assert.equal(secRunning.isRunning, true);
  const secVerdict = evaluateGateVerdict({ ciPassed: true, codex: secRunning, timedOut: false });
  assert.equal(secVerdict.readyToAutoMerge, false);
  assert.equal(secVerdict.nextAction, 'escalate_human');

  // 3) Fresh running summary comment + separate fresh review comment -> running (never clean)
  const mixedRunning = extractCodexFindings(
    [{ author: { login: 'chatgpt-codex-connector[bot]' }, submittedAt: '2026-11-26T12:04:00.000Z', state: 'COMMENTED', body: 'Reviewed partial diff.' }],
    [],
    [
      {
        author: { login: 'chatgpt-codex-connector[bot]' },
        updatedAt: '2026-11-26T12:04:10.000Z',
        body: `Codex is still reviewing...\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${headSha}","status":"running","has_any_findings":null,"has_unresolved_findings":null}} -->`,
      },
    ],
    { sinceIso, headRefOid: headSha },
  );
  assert.equal(mixedRunning.status, 'running');
  assert.notEqual(mixedRunning.status, 'clean');
});

test('check-staged-boundaries regression: C100 NUL copy parsing and R100 rename out of protected/oracle paths', async () => {
  const { parseNameStatusOutput, evaluateStagedEntries } = await import('../.agents/skills/ship/scripts/check-staged-boundaries.mjs');
  const { loadShipConfig } = await import('../.agents/skills/ship/scripts/state.mjs');
  const config = loadShipConfig(REPO_ROOT);

  // 1) C100 copy + M .env in NUL-delimited output parses cleanly without desync and denies .env
  const copied = parseNameStatusOutput('C100\0src.js\0dst.js\0M\0.env\0', true);
  assert.equal(copied.length, 2);
  assert.equal(copied[0].status, 'C100');
  assert.equal(copied[0].oldPath, 'src.js');
  assert.equal(copied[0].path, 'dst.js');
  assert.equal(copied[1].status, 'M');
  assert.equal(copied[1].path, '.env');
  const envResult = evaluateStagedEntries(copied, { hasActiveShipRun: false, config });
  assert.equal(envResult.decision, 'deny');
  assert.ok(envResult.violations.some((v) => v.path === '.env'));

  // 2) R100 rename moving a protected file or locked oracle file out of its guarded path is denied during active /ship run
  const activeLocked = {
    hasActiveShipRun: true,
    currentState: 'S3b_IMPL_WORKFLOW',
    contractLocked: true,
    oracleLocked: true,
    oracleTestFiles: ['tests/oracle/foo.oracle.test.cjs'],
    allowedProtectedPaths: [],
    config,
    overrideEnv: false,
  };
  const protectedRename = parseNameStatusOutput('R100\0scripts/guards/run-all-guards.mjs\0scripts/tmp.mjs\0', true);
  assert.equal(evaluateStagedEntries(protectedRename, activeLocked).decision, 'deny');

  const oracleRename = parseNameStatusOutput('R100\0tests/oracle/foo.oracle.test.cjs\0tests/foo.test.cjs\0', true);
  assert.equal(evaluateStagedEntries(oracleRename, activeLocked).decision, 'deny');
});

test('wait-pr-gates follow-up edge cases: not_configured, review/inline commit_id filtering, error state, headRefOid reset, and 403 rate limit', async () => {
  const { extractCodexFindings, evaluateGateVerdict, runGhWithRetry, pollPr } = await import(
    '../.agents/skills/ship/scripts/wait-pr-gates.mjs'
  );
  const sinceIso = '2026-11-27T00:00:00.000Z';
  const oldSha = '1111111111111111111111111111111111111111';
  const newSha = '2222222222222222222222222222222222222222';

  // 1) Codex not-configured guidance comment must NEVER produce clean / auto_merge
  const notCfg = extractCodexFindings([], [], [
    {
      author: { login: 'chatgpt-codex-connector[bot]' },
      createdAt: '2026-11-27T00:01:00.000Z',
      body: 'To use Codex here, [create an environment for this repo](https://chatgpt.com/codex/cloud/settings/environments).',
    },
  ], { sinceIso, headRefOid: newSha });
  assert.equal(notCfg.notConfigured, true);
  assert.equal(notCfg.reviewPosted, false);
  assert.equal(notCfg.status, 'not_configured');
  const notCfgVerdict = evaluateGateVerdict({ ciPassed: true, codex: notCfg, timedOut: false });
  assert.equal(notCfgVerdict.readyToAutoMerge, false);
  assert.equal(notCfgVerdict.exitCode, 3);
  assert.equal(notCfgVerdict.nextAction, 'escalate_human');

  // 2) Stale reviews/lineComments for oldSha within the 5s window are ignored for newSha
  const staleBySha = extractCodexFindings(
    [{ author: { login: 'chatgpt-codex-connector[bot]' }, submittedAt: '2026-11-27T00:00:02.000Z', commit: { oid: oldSha }, state: 'COMMENTED', body: 'Looks good.' }],
    [{ user: { login: 'chatgpt-codex-connector[bot]' }, updated_at: '2026-11-27T00:00:03.000Z', commit_id: oldSha, path: 'a.js', line: 1, body: 'P1 old bug' }],
    [],
    { sinceIso, headRefOid: newSha },
  );
  assert.equal(staleBySha.reviewPosted, false);
  assert.equal(staleBySha.blockingCount, 0);
  assert.equal(staleBySha.status, 'pending');

  // 3) codexState status=error is NOT promoted to clean by an earlier/same-timestamp non-marker comment
  const errored = extractCodexFindings(
    [{ author: { login: 'chatgpt-codex-connector[bot]' }, submittedAt: '2026-11-27T00:01:00.000Z', state: 'COMMENTED', body: 'Receipt' }],
    [],
    [
      {
        author: { login: 'chatgpt-codex-connector[bot]' },
        updatedAt: '2026-11-27T00:01:05.000Z',
        body: `Codex failed\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${newSha}","status":"error","has_any_findings":null,"has_unresolved_findings":null}} -->`,
      },
    ],
    { sinceIso, headRefOid: newSha },
  );
  assert.equal(errored.reviewPosted, false);
  assert.equal(errored.status, 'pending');
  assert.equal(evaluateGateVerdict({ ciPassed: true, codex: errored, timedOut: false }).nextAction, 'escalate_human');

  // 4) runGhWithRetry retries HTTP 403 API rate limit already exceeded, but fails fast on HTTP 404 referencing PR 502
  let rlAttempts = 0;
  const rlRes = await runGhWithRetry(['pr', 'view', '38'], {
    maxRetries: 3,
    baseDelayMs: 10,
    runner: () => {
      rlAttempts += 1;
      if (rlAttempts < 3) {
        throw new Error('gh: HTTP 403: API rate limit already exceeded');
      }
      return '{"ok":true}';
    },
    sleepFn: async () => {},
  });
  assert.equal(rlRes, '{"ok":true}');
  assert.equal(rlAttempts, 3);

  let notFoundAttempts = 0;
  await assert.rejects(() =>
    runGhWithRetry(['pr', 'view', '502'], {
      maxRetries: 3,
      baseDelayMs: 10,
      runner: () => {
        notFoundAttempts += 1;
        throw new Error('gh: HTTP 404: Could not resolve to a PullRequest with the number of 502');
      },
      sleepFn: async () => {},
    }),
  );
  assert.equal(notFoundAttempts, 1);

  // 5) pollPr refreshes sinceIso when headRefOid changes mid-poll and escalates immediately on not_configured
  let nowMs = Date.parse('2026-11-27T00:10:00.000Z');
  let pollCalls = 0;
  let mentionPosted = false;
  const report = await pollPr(38, {
    repo: 'koduki/kucode',
    pollSeconds: 15,
    codexTimeoutSeconds: 600,
    nowFn: () => nowMs,
    sleepFn: async (ms) => {
      nowMs += ms;
    },
    logFn: () => {},
    ghRunner: (args) => {
      if (args[0] === 'pr' && args[1] === 'comment') {
        mentionPosted = true;
        return '';
      }
      if (args[0] === 'pr' && args[1] === 'view' && args.includes('commits,headRefOid,url')) {
        return JSON.stringify({
          url: 'https://github.com/koduki/kucode/pull/38',
          headRefOid: oldSha,
          commits: [{ oid: oldSha, committedDate: '2026-11-27T00:09:50.000Z' }],
        });
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        pollCalls += 1;
        if (pollCalls === 1) {
          // Old commit has a review comment, CI still running
          return JSON.stringify({
            url: 'https://github.com/koduki/kucode/pull/38',
            headRefOid: oldSha,
            statusCheckRollup: [{ name: 'CI', status: 'IN_PROGRESS', conclusion: '' }],
            reviews: [],
            comments: [
              { author: { login: 'chatgpt-codex-connector[bot]' }, createdAt: '2026-11-27T00:09:55.000Z', body: 'Old clean comment' },
            ],
          });
        }
        // New commit pushed mid-poll: old comment is now stale; only not_configured guidance exists
        return JSON.stringify({
          url: 'https://github.com/koduki/kucode/pull/38',
          headRefOid: newSha,
          statusCheckRollup: [{ name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }],
          reviews: [],
          comments: [
            { author: { login: 'chatgpt-codex-connector[bot]' }, createdAt: '2026-11-27T00:09:55.000Z', body: 'Old clean comment' },
            {
              author: { login: 'chatgpt-codex-connector[bot]' },
              createdAt: new Date(nowMs).toISOString(),
              body: 'To use Codex here, [create an environment for this repo](https://chatgpt.com/codex/cloud/settings/environments).',
            },
          ],
        });
      }
      return '[]';
    },
  });
  assert.equal(mentionPosted, false);
  assert.equal(report.headRefOid, newSha);
  assert.equal(report.codex.status, 'not_configured');
  assert.equal(report.readyToAutoMerge, false);
  assert.equal(report.exitCode, 3);
  assert.equal(report.nextAction, 'escalate_human');
});

test('follow-up edge cases: state.mjs resumeRun oracleStatus gate, check-staged-boundaries draft rename, and ci-log-compressor OK 16KB alignment', async () => {
  const stateMod = await import('../.agents/skills/ship/scripts/state.mjs');
  const { parseNameStatusOutput, evaluateStagedEntries } = await import(
    '../.agents/skills/ship/scripts/check-staged-boundaries.mjs'
  );
  const { compressCiLog } = await import('../scripts/guards/ci-log-compressor.mjs');

  // 1) state.mjs resumeRun enforces oracleStatus passed/exempt before resuming to S4/S5
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-resume-oracle-status-'));
  const statePath = path.join(tmp, 'run.json');
  try {
    stateMod.initRun(statePath, 'Test oracleStatus precondition', { cwd: REPO_ROOT });
    stateMod.transitionState(statePath, 'S2_CONTRACT_LOCK');
    stateMod.approveContract(statePath, { specPath: 'docs/specs/x/spec.md' });
    stateMod.lockOracle(statePath, { files: ['tests/oracle/x.oracle.test.cjs'], preImplRedVerified: true });
    stateMod.escalateRun(statePath, 'Stalled in S3b before oracle passed');

    // Must throw when resuming directly into S5 while oracleStatus is still pending
    assert.throws(() => stateMod.resumeRun(statePath, { targetState: 'S5_PR_CI_HEAL_LOOP' }), /oracleStatus/);
    assert.throws(() => stateMod.resumeRun(statePath, { targetState: 'S4_LOCAL_CODEX_REVIEW' }), /oracleStatus/);

    // Resuming into S3b is still allowed
    const resumedS3b = stateMod.resumeRun(statePath, { targetState: 'S3b_IMPL_WORKFLOW' });
    assert.equal(resumedS3b.currentState, 'S3b_IMPL_WORKFLOW');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 2) check-staged-boundaries allows renaming an unguarded draft into a new spec file, while still denying protected destination
  const config = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.agents/ship.config.json'), 'utf8'));
  const activeLocked = {
    hasActiveShipRun: true,
    currentState: 'S3b_IMPL_WORKFLOW',
    contractLocked: true,
    oracleLocked: true,
    oracleTestFiles: ['tests/oracle/existing.oracle.test.cjs'],
    allowedProtectedPaths: [],
    config,
    overrideEnv: false,
  };
  const draftToSpec = parseNameStatusOutput('R100\0notes/draft.md\0docs/specs/new-feat/spec.md\0', true);
  assert.equal(evaluateStagedEntries(draftToSpec, activeLocked).decision, 'allow');
  const draftToProtected = parseNameStatusOutput('R100\0notes/a.mjs\0scripts/guards/new-guard.mjs\0', true);
  assert.equal(evaluateStagedEntries(draftToProtected, activeLocked).decision, 'deny');

  // 3) ci-log-compressor does not misclassify benign OK 16KB LOAD alignment or sha256 lines as apk_elf_alignment / runtime_asset_lock
  const logWithOkAlignmentAndSha = [
    'OK 16KB LOAD alignment (2 segments): libproot.so',
    'Verified sha256 digest for fixture input',
    '> Task :app:testDebugUnitTest FAILED',
    'OtelFlightRecorderOracleTest > ac1 FAILED',
    '    java.lang.AssertionError: expected:<200> but was:<500>',
  ].join('\n');
  assert.equal(compressCiLog(logWithOkAlignmentAndSha).category, 'gradle_test');
});

test('wait-pr-gates conflict fail-fast and state.mjs post-merge fallback + global --state/--branch CLI flags', async () => {
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const execFileAsync = promisify(execFile);

  const { evaluateGateVerdict, pollPr } = await import('../.agents/skills/ship/scripts/wait-pr-gates.mjs');
  const stateMod = await import('../.agents/skills/ship/scripts/state.mjs');

  // 1) evaluateGateVerdict mergeConflict precedence
  assert.deepEqual(
    evaluateGateVerdict({ ciPassed: false, codex: { blockingCount: 2, quotaLimited: true }, timedOut: true, mergeConflict: true }),
    { readyToAutoMerge: false, exitCode: 2, nextAction: 'resolve_conflicts', escalateReason: null },
  );

  // 2) pollPr fails fast on DIRTY without sleeping or posting @codex review
  let sleepCount = 0;
  let commentCount = 0;
  let requestedJsonFields = '';
  const sha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const dirtyReport = await pollPr(43, {
    repo: 'koduki/kucode',
    autoMentionAfterSec: 0,
    pollSeconds: 15,
    nowFn: () => Date.parse('2026-12-01T00:00:00.000Z'),
    sleepFn: async () => {
      sleepCount += 1;
    },
    logFn: () => {},
    ghRunner: (args) => {
      if (args[0] === 'pr' && args[1] === 'comment') {
        commentCount += 1;
        return '';
      }
      if (args[0] === 'pr' && args[1] === 'view' && args.includes('commits,headRefOid,url')) {
        return JSON.stringify({
          url: 'https://github.com/koduki/kucode/pull/43',
          headRefOid: sha,
          commits: [{ oid: sha, committedDate: '2026-11-30T23:59:00.000Z' }],
        });
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        requestedJsonFields = args[args.indexOf('--json') + 1] || '';
        return JSON.stringify({
          url: 'https://github.com/koduki/kucode/pull/43',
          headRefOid: sha,
          mergeable: 'UNKNOWN',
          mergeStateStatus: 'DIRTY',
          statusCheckRollup: [],
          reviews: [],
          comments: [],
        });
      }
      return '[]';
    },
  });
  assert.match(requestedJsonFields, /\bmergeable\b/);
  assert.match(requestedJsonFields, /\bmergeStateStatus\b/);
  assert.equal(sleepCount, 0);
  assert.equal(commentCount, 0);
  assert.equal(dirtyReport.mergeConflict, true);
  assert.equal(dirtyReport.mergeable, 'UNKNOWN');
  assert.equal(dirtyReport.mergeStateStatus, 'DIRTY');
  assert.equal(dirtyReport.readyToAutoMerge, false);
  assert.equal(dirtyReport.exitCode, 2);
  assert.equal(dirtyReport.nextAction, 'resolve_conflicts');
  assert.equal(dirtyReport.escalateReason, null);

  // 3) state.mjs sanitizeBranchSlug, resolveStatePath, post-merge fallback, and CLI flags
  assert.equal(stateMod.sanitizeBranchSlug('feat/foo-bar'), 'feat_foo-bar');
  assert.equal(stateMod.sanitizeBranchSlug('   '), 'detached');

  const tmpRepo = makeTempDir('kucode-postmerge-state-');
  const stateCli = path.join(REPO_ROOT, '.agents', 'skills', 'ship', 'scripts', 'state.mjs');
  const runCli = async (args) => {
    const env = { ...process.env };
    delete env.KUCODE_SHIP_STATE_FILE;
    delete env.KUCODE_SHIP_BRANCH;
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [stateCli, ...args], { cwd: tmpRepo, env });
      return { ok: true, code: 0, stdout, stderr };
    } catch (err) {
      return { ok: false, code: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
    }
  };

  try {
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: tmpRepo });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo });
    fs.writeFileSync(path.join(tmpRepo, 'README.md'), 'test\n', 'utf8');
    await execFileAsync('git', ['add', 'README.md'], { cwd: tmpRepo });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: tmpRepo });

    const featAPath = path.join(tmpRepo, '.ship', 'runs', 'feat_a.json');
    stateMod.initRun(featAPath, 'Feature A', { cwd: tmpRepo });
    stateMod.transitionState(featAPath, 'S2_CONTRACT_LOCK');
    stateMod.approveContract(featAPath, { specPath: 'docs/specs/a/spec.md' });
    stateMod.lockOracle(featAPath, { files: ['tests/oracle/a.oracle.test.cjs'], preImplRedVerified: true });
    stateMod.transitionState(featAPath, 'S5_PR_CI_HEAL_LOOP', { oraclePassed: true, prNumber: 10 });
    stateMod.transitionState(featAPath, 'S6_AUTO_MERGE_AND_DEPLOY', { ciPassed: true, codexPassed: true });

    // Auto-resolve unique S6 run on main via CLI status and transition through S7 -> S8 -> DONE
    const st = await runCli(['status']);
    assert.equal(st.ok, true, st.stderr);
    const stJson = JSON.parse(st.stdout);
    assert.equal(stJson.active, true);
    assert.equal(stJson.statePath, featAPath);
    assert.equal(stJson.state.goal, 'Feature A');
    assert.equal(stJson.state.currentState, 'S6_AUTO_MERGE_AND_DEPLOY');

    const tr7 = await runCli(['transition', 'S7_POST_DEPLOY_VERIFY']);
    assert.equal(tr7.ok, true, tr7.stderr);
    assert.equal(JSON.parse(tr7.stdout).currentState, 'S7_POST_DEPLOY_VERIFY');

    // Second active post-merge run causes ambiguity error without mutating files
    const featBPath = path.join(tmpRepo, '.ship', 'runs', 'feat_b.json');
    stateMod.initRun(featBPath, 'Feature B', { cwd: tmpRepo });
    stateMod.transitionState(featBPath, 'S2_CONTRACT_LOCK');
    stateMod.approveContract(featBPath, { specPath: 'docs/specs/b/spec.md' });
    stateMod.lockOracle(featBPath, { files: ['tests/oracle/b.oracle.test.cjs'], preImplRedVerified: true });
    stateMod.transitionState(featBPath, 'S5_PR_CI_HEAL_LOOP', { oraclePassed: true, prNumber: 11 });
    stateMod.transitionState(featBPath, 'S6_AUTO_MERGE_AND_DEPLOY', { ciPassed: true, codexPassed: true });

    const ambig = await runCli(['status']);
    assert.equal(ambig.ok, false);
    const ambigErr = JSON.parse(ambig.stderr);
    assert.match(ambigErr.error, /Ambiguous/i);
    assert.match(ambigErr.error, /--state/);
    assert.match(ambigErr.error, /--branch/);

    // Explicit --branch and --state disambiguate cleanly
    const byBranch = await runCli(['status', '--branch', 'feat/b']);
    assert.equal(byBranch.ok, true, byBranch.stderr);
    assert.equal(JSON.parse(byBranch.stdout).state.goal, 'Feature B');

    const byStateEq = await runCli(['transition', 'S8_HARNESS_LEARN', `--state=${featAPath}`]);
    assert.equal(byStateEq.ok, true, byStateEq.stderr);
    assert.equal(JSON.parse(byStateEq.stdout).currentState, 'S8_HARNESS_LEARN');

    // Missing value for --state or --branch returns JSON error
    const missingVal = await runCli(['status', '--branch']);
    assert.equal(missingVal.ok, false);
    assert.match(JSON.parse(missingVal.stderr).error, /Missing value for --branch/);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('Guard 12 catches inline style after an HTML comment containing an unclosed <script> tag', async () => {
  const { runGuards } = await import('../scripts/guards/run-all-guards.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-guard12-comment-'));
  try {
    fs.mkdirSync(path.join(tmp, 'LICENSES'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'LICENSE'), 'MIT\n');
    fs.writeFileSync(path.join(tmp, 'THIRD_PARTY_NOTICES.md'), 'Notices\n');
    fs.writeFileSync(path.join(tmp, 'LICENSES/MIT-OpenVSCode.txt'), 'MIT\n');
    const assetDir = path.join(tmp, 'android/app/src/main/assets/kucode-tools');
    fs.mkdirSync(assetDir, { recursive: true });
    const fixture = [
      '<!DOCTYPE html>',
      '<html><head>',
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src https://example.com \'nonce-abc\'; script-src \'nonce-abc\';">',
      '</head><body>',
      '<!-- <script> disabled -->',
      '<div id="leaked" style="display:none;"></div>',
      '<script nonce="abc">document.getElementById("leaked").style.display = "block";</script>',
      '</body></html>',
    ].join('\n');
    fs.writeFileSync(path.join(assetDir, 'view.html'), fixture);

    const report = runGuards(tmp, { changedOnly: false });
    const hits = report.violations.filter((v) => v.ruleId === 'webview-csp-no-inline-style');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'android/app/src/main/assets/kucode-tools/view.html');
    assert.equal(hits[0].line, 6);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Guard 12 blocks fs.existsSync symlink bypass and WebView HTML sinks while ignoring comments and safe storage paths', async () => {
  const { runGuards } = await import('../scripts/guards/run-all-guards.mjs');
  const tmp = makeTempDir('kucode-guard12-test-');
  try {
    const write = (rel, content) => {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    // Required OSS files so only Guard 12 is evaluated
    write('LICENSE', 'MIT\n');
    write('THIRD_PARTY_NOTICES.md', 'notices\n');
    write('LICENSES/MIT-OpenVSCode.txt', 'MIT\n');

    // acp-client.js: any non-comment fs.existsSync( triggers 12a; comments do not
    write('android/app/src/main/assets/kucode-tools/acp-client.js', [
      '// Do not use fs.existsSync(foo) here',
      '/* block comment fs.existsSync(bar) */',
      '/**',
      ' * multiline fs.existsSync(baz)',
      ' */',
      'const ok = fs.lstatSync(probe); // avoid fs.existsSync(probe)',
      'const bad = fs.existsSync(anyPath);',
    ].join('\n'));

    // acp-webview.js: safe storage paths allowed; confined vars & HTML sinks blocked; URL + trailing comment handled
    write('android/app/src/main/assets/kucode-tools/acp-webview.js', [
      'if (fs.existsSync(this.storageFilePath)) {}',
      'if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);',
      'const docs = "https://example.com"; // never use el.innerHTML or fs.existsSync(safePath)',
      'if (fs.existsSync(safePath)) {}',
      'if (fs.existsSync(probe)) {}',
      'if (fs.existsSync(targetPath)) {}',
      'if (fs.existsSync(validated)) {}',
      'const url = "https://example.com"; el.innerHTML = url;',
      'el.outerHTML = "<span></span>";',
      'el.insertAdjacentHTML("beforeend", text);',
      'document.write("<p>x</p>");',
    ].join('\n'));

    const report = runGuards(tmp, { changedOnly: false });
    assert.equal(report.passed, false);

    const g12a = report.violations.filter((v) => v.ruleId === 'no-exists-sync-symlink-bypass');
    const g12b = report.violations.filter((v) => v.ruleId === 'no-webview-innerhtml');

    assert.equal(g12a.length, 5, `Expected 5 Guard 12a violations, got: ${JSON.stringify(g12a, null, 2)}`);
    assert.deepEqual(
      g12a.map((v) => `${path.basename(v.file)}:${v.line}`),
      [
        'acp-client.js:7',
        'acp-webview.js:4',
        'acp-webview.js:5',
        'acp-webview.js:6',
        'acp-webview.js:7',
      ],
    );

    assert.equal(g12b.length, 4, `Expected 4 Guard 12b violations, got: ${JSON.stringify(g12b, null, 2)}`);
    assert.deepEqual(
      g12b.map((v) => `${path.basename(v.file)}:${v.line}`),
      [
        'acp-webview.js:8',
        'acp-webview.js:9',
        'acp-webview.js:10',
        'acp-webview.js:11',
      ],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Guard 12 lexer preserves detection after /[/*]/, /\'/, regex char classes, and multi-line templates containing /*', async () => {
  const { runGuards } = await import('../scripts/guards/run-all-guards.mjs');
  const tmp = makeTempDir('kucode-guard12-lexer-');
  try {
    const write = (rel, content) => {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    write('LICENSE', 'MIT\n');
    write('THIRD_PARTY_NOTICES.md', 'notices\n');
    write('LICENSES/MIT-OpenVSCode.txt', 'MIT\n');

    write('android/app/src/main/assets/kucode-tools/acp-client.js', [
      "const r1 = /[/*]/;",
      "const r2 = /'/;",
      "const r3 = /\\b(https?):\\/\\/([^:@\\s\"'/`]+)@/gi;",
      "const tpl = `",
      "/workspace/*",
      "`;",
      "const hit1 = fs.existsSync(probe);",
      "const hit2 = fs.existsSync(anyPath);",
    ].join('\n'));

    write('android/app/src/main/assets/kucode-tools/acp-webview.js', [
      "const r1 = /[/*]/;",
      "const r2 = /'/; el.innerHTML = 'same-line-hit';",
      "const html = `<script>",
      "  // safe comment mentioning el.innerHTML",
      "  const glob = '/workspace/*';",
      "  el.innerHTML = 'inline-script-hit';",
      "</script>`;",
      "if (fs.existsSync(probe)) {}",
    ].join('\n'));

    const report = runGuards(tmp, { changedOnly: false });
    assert.equal(report.passed, false);

    const g12a = report.violations.filter((v) => v.ruleId === 'no-exists-sync-symlink-bypass');
    const g12b = report.violations.filter((v) => v.ruleId === 'no-webview-innerhtml');

    assert.deepEqual(
      g12a.map((v) => `${path.basename(v.file)}:${v.line}`),
      [
        'acp-client.js:7',
        'acp-client.js:8',
        'acp-webview.js:8',
      ],
    );
    assert.deepEqual(
      g12b.map((v) => `${path.basename(v.file)}:${v.line}`),
      [
        'acp-webview.js:2',
        'acp-webview.js:6',
      ],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('state.mjs supports normalizeBranchSlug, KUCODE_SHIP_BRANCH, and --branch CLI override across subcommands', async () => {
  const { execFileSync } = require('node:child_process');
  const stateMod = await import('../.agents/skills/ship/scripts/state.mjs');
  const stateScript = path.join(REPO_ROOT, '.agents', 'skills', 'ship', 'scripts', 'state.mjs');
  const tmp = makeTempDir('kucode-ship-branch-');

  const prevStateFile = process.env.KUCODE_SHIP_STATE_FILE;
  const prevBranchEnv = process.env.KUCODE_SHIP_BRANCH;
  delete process.env.KUCODE_SHIP_STATE_FILE;
  delete process.env.KUCODE_SHIP_BRANCH;

  try {
    // 1) normalizeBranchSlug
    assert.equal(stateMod.normalizeBranchSlug('feat/harness-hardening-v2'), 'feat_harness-hardening-v2');
    assert.equal(stateMod.normalizeBranchSlug('  fix/a b@c  '), 'fix_a_b_c');
    assert.equal(stateMod.normalizeBranchSlug('   '), '');
    assert.equal(stateMod.normalizeBranchSlug(''), '');

    // 2) resolveStatePath precedence: KUCODE_SHIP_STATE_FILE > branchOverride > KUCODE_SHIP_BRANCH > git HEAD
    assert.equal(
      stateMod.resolveStatePath(tmp, 'feat/override-1'),
      path.join(tmp, '.ship', 'runs', 'feat_override-1.json'),
    );
    process.env.KUCODE_SHIP_BRANCH = 'feat/env-branch';
    assert.equal(
      stateMod.resolveStatePath(tmp),
      path.join(tmp, '.ship', 'runs', 'feat_env-branch.json'),
    );
    assert.equal(
      stateMod.resolveStatePath(tmp, 'feat/cli-wins'),
      path.join(tmp, '.ship', 'runs', 'feat_cli-wins.json'),
    );
    process.env.KUCODE_SHIP_STATE_FILE = path.join(tmp, 'custom-state.json');
    assert.equal(
      stateMod.resolveStatePath(tmp, 'feat/cli-wins'),
      path.join(tmp, 'custom-state.json'),
    );
    delete process.env.KUCODE_SHIP_STATE_FILE;
    delete process.env.KUCODE_SHIP_BRANCH;

    // 3) CLI subcommands with --branch <val>, --branch=<val>, and KUCODE_SHIP_BRANCH preserve positional args
    const runCli = (args, extraEnv = {}) => {
      const env = { ...process.env, ...extraEnv };
      delete env.KUCODE_SHIP_STATE_FILE;
      if (!('KUCODE_SHIP_BRANCH' in extraEnv)) delete env.KUCODE_SHIP_BRANCH;
      const out = execFileSync(process.execPath, [stateScript, ...args], {
        cwd: tmp,
        env,
        encoding: 'utf8',
      });
      return JSON.parse(out);
    };

    const initOut = runCli(['init', '--branch', 'feat/post-merge', 'Ship hardening v2', '--lane', 'standard']);
    assert.equal(initOut.goal, 'Ship hardening v2');
    assert.equal(initOut.lane, 'standard');

    const statusOut = runCli(['status', '--branch=feat/post-merge']);
    assert.equal(statusOut.active, true);
    assert.equal(statusOut.statePath, path.join(tmp, '.ship', 'runs', 'feat_post-merge.json'));

    const grillOut = runCli(['record-grill', '--rounds', '1', '--questions', '2', '--branch', 'feat/post-merge']);
    assert.equal(grillOut.grillSummary.rounds, 1);
    assert.equal(grillOut.grillSummary.questionsAsked, 2);

    runCli(['set-gate', 'WAITING_HUMAN', '--branch', 'feat/post-merge']);
    runCli(['transition', 'S2_CONTRACT_LOCK', '--branch', 'feat/post-merge']);
    runCli(['approve-contract', '--spec', 'docs/specs/demo/spec.md', '--branch=feat/post-merge']);
    runCli(['lock-oracle', '--files', 'tests/oracle/demo.oracle.test.cjs', '--red-verified', '--branch', 'feat/post-merge']);

    const retryOut = runCli(['record-retry', 'impl', '--branch', 'feat/post-merge']);
    assert.equal(retryOut.bucket, 'impl');
    assert.equal(retryOut.count, 1);

    const escalated = runCli(['--branch', 'feat/post-merge', 'escalate', 'Need human check']);
    assert.equal(escalated.currentState, 'ESCALATED');
    assert.equal(escalated.escalationReason, 'Need human check');

    const resumed = runCli(['resume', 'S3b_IMPL_WORKFLOW', '--reset-retries', 'impl', '--branch', 'feat/post-merge']);
    assert.equal(resumed.currentState, 'S3b_IMPL_WORKFLOW');
    assert.equal(resumed.retries.impl, 0);

    // KUCODE_SHIP_BRANCH env var also works for post-merge transitions
    const s5 = runCli(['transition', 'S5_PR_CI_HEAL_LOOP', '--oracle-passed', '--pr', '42'], {
      KUCODE_SHIP_BRANCH: 'feat/post-merge',
    });
    assert.equal(s5.currentState, 'S5_PR_CI_HEAL_LOOP');
    assert.equal(s5.prNumber, 42);
  } finally {
    if (prevStateFile === undefined) delete process.env.KUCODE_SHIP_STATE_FILE;
    else process.env.KUCODE_SHIP_STATE_FILE = prevStateFile;
    if (prevBranchEnv === undefined) delete process.env.KUCODE_SHIP_BRANCH;
    else process.env.KUCODE_SHIP_BRANCH = prevBranchEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('karakuri.lock.json locks Core and agent-overlays at v0.2.1 and flags tampering via karakuri-core-integrity', async () => {
  const crypto = require('node:crypto');
  const { runGuards } = await import('../scripts/guards/run-all-guards.mjs');

  const lockAbs = path.join(REPO_ROOT, '.agents', 'karakuri.lock.json');
  assert.equal(fs.existsSync(lockAbs), true, '.agents/karakuri.lock.json must exist');
  const lockData = JSON.parse(fs.readFileSync(lockAbs, 'utf8'));
  assert.equal(lockData.harness, 'koduki/karakuri-harness');
  assert.equal(lockData.version, '0.2.1');
  assert.equal(lockData.sourceRef, 'v0.2.1');

  for (const agentFile of [
    '.agents/agents/ship-recon.md',
    '.agents/agents/oracle-test-author.md',
    '.agents/agents/ship-architect.md',
    '.agents/agents/ship-implementer.md',
    '.agents/agents/ship-reviewer.md',
    '.agents/agents/ship-verifier.md',
  ]) {
    const meta = lockData.files[agentFile];
    assert.ok(meta, `Missing ${agentFile} in karakuri.lock.json`);
    assert.ok(meta.overlay && meta.overlaySha256, `${agentFile} must record overlay and overlaySha256`);
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, agentFile))).digest('hex');
    assert.equal(actualSha, meta.sha256);
    const actualOverlaySha = crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.join(REPO_ROOT, meta.overlay)))
      .digest('hex');
    assert.equal(actualOverlaySha, meta.overlaySha256);
  }

  const tmp = makeTempDir('kucode-karakuri-tamper-');
  try {
    const copyFile = (rel) => {
      const src = path.join(REPO_ROOT, rel);
      const dst = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    };

    copyFile('.agents/karakuri.lock.json');
    for (const [rel, meta] of Object.entries(lockData.files)) {
      copyFile(rel);
      if (meta?.overlay) copyFile(meta.overlay);
    }

    const cleanRes = runGuards(tmp, { changedOnly: false, skipRepoGuards: true });
    assert.equal(cleanRes.passed, true, JSON.stringify(cleanRes.violations, null, 2));

    fs.appendFileSync(path.join(tmp, '.agents', 'skills', 'ship', 'scripts', 'state.mjs'), '\n// tampered\n', 'utf8');
    const tamperedRes = runGuards(tmp, { changedOnly: false, skipRepoGuards: true });
    assert.equal(tamperedRes.passed, false);
    assert.ok(
      tamperedRes.violations.some((v) => v.ruleId === 'karakuri-core-integrity' && v.file.endsWith('state.mjs')),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('repo-guards no-android-unsupported-process-handle catches ProcessHandle in Android main Kotlin and allows comments, strings, and test sources', async () => {
  const { runGuards } = await import('../scripts/guards/run-all-guards.mjs');
  const tmp = makeTempDir('kucode-guard-ph-');
  try {
    const write = (rel, content) => {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };
    write('LICENSE', 'MIT\n');
    write('THIRD_PARTY_NOTICES.md', 'notices\n');
    write('LICENSES/MIT-OpenVSCode.txt', 'MIT\n');

    write('android/app/src/main/java/dev/koduki/kucode/BadProcess.kt', [
      'package dev.koduki.kucode',
      'import java.lang.ProcessHandle',
      'class BadProcess {',
      '  val c = \'"\'; fun pid(): Long = ProcessHandle.current().pid()',
      '}',
    ].join('\n'));

    write('android/app/src/main/java/dev/koduki/kucode/SafeProcess.kt', [
      'package dev.koduki.kucode',
      '// ProcessHandle is unavailable on Android API 34-36',
      '/* outer /* inner ProcessHandle */ outer ProcessHandle */',
      'class SafeProcess {',
      '  val str = "ProcessHandle /* nested */" // ProcessHandle',
      '  val raw = """',
      '    multiline ProcessHandle',
      '  """',
      '  val inline = 1 /* ProcessHandle */ + 2',
      '  fun statPath(pid: Long) = "/proc/$pid/stat"',
      '}',
    ].join('\n'));

    write('android/app/src/test/java/dev/koduki/kucode/HostOnlyTest.kt', [
      'package dev.koduki.kucode',
      'class HostOnlyTest { fun pid(): Long = ProcessHandle.current().pid() }',
    ].join('\n'));

    const report = runGuards(tmp, { changedOnly: false });
    assert.equal(report.passed, false);
    const hits = report.violations.filter((v) => v.ruleId === 'no-android-unsupported-process-handle');
    assert.deepEqual(
      hits.map((v) => `${path.basename(v.file)}:${v.line}`),
      ['BadProcess.kt:2', 'BadProcess.kt:4'],
    );
    assert.ok(hits.every((v) => v.remediation && /ProcessHandle|\/proc/i.test(v.remediation)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('repo-guards no-hardcoded-exact-oracle-version catches exact release assertions and allows dynamic parity checks and comments', async () => {
  const { runGuards } = await import('../scripts/guards/run-all-guards.mjs');
  const tmp = makeTempDir('kucode-guard-oracle-ver-');
  try {
    const write = (rel, content) => {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };
    write('LICENSE', 'MIT\n');
    write('THIRD_PARTY_NOTICES.md', 'notices\n');
    write('LICENSES/MIT-OpenVSCode.txt', 'MIT\n');

    const semverPlain = ['0', '10', '4'].join('.');
    const semverEscaped = ['0', '10', '4'].join('\\.');
    const nextSemver = ['0', '10', '5'].join('.');
    const ovscEscaped = ['1', '109', '5'].join('\\.');

    write('tests/oracle/bad-exact.oracle.test.cjs', [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "test('[AC-1] bad exact checks', () => {",
      ['  assert.ok(buildGradle.includes(', "'", 'versionCode', ' = ', '15', "'", '));'].join(''),
      ['  assert.match(buildGradle, /\\b', 'versionCode', '\\s*=\\s*', '15', '\\b/);'].join(''),
      ['  assert.ok(buildGradle.includes(', "'", 'versionName', ' = "', semverPlain, '"', "'", '));'].join(''),
      ['  assert.match(buildGradle, /\\b', 'versionName', '\\s*=\\s*"', semverEscaped, '"\\b/);'].join(''),
      ['  assert.ok(script.includes(', "'", 'RUNTIME_VERSION', ' = "', semverPlain, '-debian12-openvscode-1.0.0"', "'", '));'].join(''),
      ['  assert.match(script, /', 'RUNTIME_VERSION', '\\s*=\\s*"', semverEscaped, '-debian12-openvscode-/);'].join(''),
      ['  assert.equal(', 'toolsPkg', '.version, "', semverPlain, '");'].join(''),
      ['  assert.strictEqual(', 'manifest', '.version, ', "'", semverPlain, "'", ');'].join(''),
      '  assert.match(',
      '    posixKt,',
      ['    /const val ', 'RUNTIME_VERSION', '\\s*=\\s*"', semverEscaped, '-debian12-openvscode-', ovscEscaped, '"/'].join(''),
      '  );',
      ['  const exactRe = /\\b', 'versionCode', '\\s*=\\s*', '15', '\\b/;'].join(''),
      ['  assert.match(posixKt, new RegExp(', "'", 'RUNTIME_VERSION', '\\\\s*=\\\\s*"', semverEscaped.replace(/\\/g, '\\\\'), '-debian12-openvscode-', ovscEscaped.replace(/\\/g, '\\\\'), '"', "'", '));'].join(''),
      ['  const charClassRe = /[/*]', 'versionCode', '\\s*=\\s*', '15', '/;'].join(''),
      '  assert.match(`',
      '    foo',
      ['  `, /', 'versionCode', '\\s*=\\s*', '15', '/);'].join(''),
      '});',
    ].join('\n'));

    write('tests/oracle/good-dynamic.oracle.test.cjs', [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      ['// ', 'versionCode', ' = ', '15', ' in line comment'].join(''),
      '/*',
      [' * ', 'versionName', ' = "', semverPlain, '" in block comment'].join(''),
      ' */',
      "test('[AC-1] dynamic forward-compatible parity', () => {",
      ['  const buildGradle = ', "'", 'versionCode', ' = ', '16', '\\n', 'versionName', ' = "', nextSemver, '"', "'", ';'].join(''),
      '  const multilineFixture = `',
      '    /usr/bin/env',
      ['    /', 'versionCode', ' = ', '16', '/'].join(''),
      ['    ', 'versionName', ' = "', nextSemver, '"'].join(''),
      ['    ', 'RUNTIME_VERSION', ' = "', nextSemver, '-debian12-openvscode-1.109.5"'].join(''),
      '  `;',
      ['  const ratio = 100 / 2; const sample = ', "'/", 'versionCode', ' = ', '16', "/'", ';'].join(''),
      '  const vcMatch = buildGradle.match(/\\bversionCode\\s*=\\s*(\\d+)\\b/);',
      '  const vnMatch = buildGradle.match(/\\bversionName\\s*=\\s*"(\\d+)\\.(\\d+)\\.(\\d+)"/);',
      '  assert.ok(vcMatch && Number(vcMatch[1]) >= 15);',
      '  assert.ok(vnMatch);',
      '  const versionName = `${vnMatch[1]}.${vnMatch[2]}.${vnMatch[3]}`;',
      '  const escapedVersion = versionName.replace(/\\./g, "\\\\.");',
      '  assert.match(rt, new RegExp(`RUNTIME_VERSION\\\\s*=\\\\s*"${escapedVersion}-debian12-openvscode-[^"]+"`));',
      '  assert.equal(toolsPkg.version, versionName);',
      '  assert.ok(multilineFixture.length > 0 && ratio > 0 && sample.length > 0);',
      '});',
    ].join('\n'));

    write('tests/regular-unit.test.cjs', [
      "const assert = require('node:assert/strict');",
      "test('non-oracle ignored', () => {",
      ['  assert.equal(', 'pkg', '.version, "', semverPlain, '");'].join(''),
      '});',
    ].join('\n'));

    const report = runGuards(tmp, { changedOnly: false });
    assert.equal(report.passed, false);
    const hits = report.violations.filter((v) => v.ruleId === 'no-hardcoded-exact-oracle-version');
    assert.deepEqual(
      hits.filter((v) => v.file === 'tests/oracle/good-dynamic.oracle.test.cjs'),
      [],
    );
    assert.deepEqual(
      hits.map((v) => `${path.basename(v.file)}:${v.line}`),
      [
        'bad-exact.oracle.test.cjs:5',
        'bad-exact.oracle.test.cjs:6',
        'bad-exact.oracle.test.cjs:7',
        'bad-exact.oracle.test.cjs:8',
        'bad-exact.oracle.test.cjs:9',
        'bad-exact.oracle.test.cjs:10',
        'bad-exact.oracle.test.cjs:11',
        'bad-exact.oracle.test.cjs:12',
        'bad-exact.oracle.test.cjs:15',
        'bad-exact.oracle.test.cjs:17',
        'bad-exact.oracle.test.cjs:18',
        'bad-exact.oracle.test.cjs:19',
        'bad-exact.oracle.test.cjs:22',
      ],
    );
    assert.ok(hits.every((v) => v.remediation && /versionCode|versionName|>=|parity/i.test(v.remediation)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
