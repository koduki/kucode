'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function importRepoEsm(relPath) {
  return import(pathToFileURL(path.join(REPO_ROOT, relPath)).href);
}

function parseFrontmatterBlock(markdown) {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!match) return null;
  return match[1];
}

function extractWorkflowStepBlock(ymlText, stepName) {
  const lines = ymlText.replace(/\r\n/g, '\n').split('\n');
  const escaped = stepName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const startRe = new RegExp(`^(\\s*)-\\s+name:\\s*['"]?${escaped}['"]?\\s*$`);
  const startIdx = lines.findIndex((line) => startRe.test(line));
  assert.notEqual(startIdx, -1, `Could not find workflow step "${stepName}" in .github/workflows/ci.yml`);

  const stepIndent = lines[startIdx].match(/^(\s*)/)[1].length;
  const collected = [lines[startIdx]];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '' || line.trim().startsWith('#')) {
      collected.push(line);
      continue;
    }
    const lineIndent = line.match(/^(\s*)/)[1].length;
    if (lineIndent <= stepIndent) break;
    collected.push(line);
  }
  return collected.join('\n');
}

// ---------------------------------------------------------------------------
// AC-1: Guard 12 (no-exists-sync-symlink-bypass & no-webview-innerhtml)
// ---------------------------------------------------------------------------
test('[AC-1] Guard 12 (no-exists-sync-symlink-bypass & no-webview-innerhtml) enforces symlink-safe probing and DOM-only rendering', async () => {
  const { runGuards } = await importRepoEsm('scripts/guards/run-all-guards.mjs');

  const withFixtureRepo = (files, fn) => {
    const tmp = makeTempDir('kucode-hhv2-ac1-');
    try {
      const write = (rel, content) => {
        const full = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      };
      write('LICENSE', 'MIT\n');
      write('THIRD_PARTY_NOTICES.md', 'notices\n');
      write('LICENSES/MIT-OpenVSCode.txt', 'MIT\n');
      for (const [rel, content] of Object.entries(files)) {
        write(rel, content);
      }
      return fn(runGuards(tmp, { changedOnly: false }));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  // 1) acp-client.js calling fs.existsSync(probe) or any fs.existsSync(...) -> fails Guard 12a
  for (const snippet of [
    'function check(probe) { return fs.existsSync(probe); }\n',
    'function checkAny(customPath) { return fs.existsSync(customPath); }\n',
  ]) {
    withFixtureRepo(
      {
        'android/app/src/main/assets/kucode-tools/acp-client.js': `const fs = require("fs");\n${snippet}`,
      },
      (report) => {
        assert.equal(report.passed, false);
        const hits = report.violations.filter(
          (v) => v.ruleId === 'no-exists-sync-symlink-bypass' && v.file.endsWith('acp-client.js'),
        );
        assert.ok(
          hits.length >= 1,
          `Expected no-exists-sync-symlink-bypass for acp-client.js, got: ${JSON.stringify(report.violations)}`,
        );
      },
    );
  }

  // 2) acp-webview.js calling fs.existsSync(safePath) -> fails Guard 12a
  withFixtureRepo(
    {
      'android/app/src/main/assets/kucode-tools/acp-webview.js': [
        'const fs = require("fs");',
        'function attachDiagnosticsPrompt(safePath) {',
        '  if (!fs.existsSync(safePath)) return null;',
        '  return safePath;',
        '}',
      ].join('\n'),
    },
    (report) => {
      assert.equal(report.passed, false);
      const hits = report.violations.filter(
        (v) => v.ruleId === 'no-exists-sync-symlink-bypass' && v.file.endsWith('acp-webview.js'),
      );
      assert.ok(
        hits.length >= 1,
        `Expected no-exists-sync-symlink-bypass for fs.existsSync(safePath), got: ${JSON.stringify(report.violations)}`,
      );
    },
  );

  // 3) acp-webview.js calling fs.existsSync(this.storageFilePath) -> does NOT trip Guard 12a
  withFixtureRepo(
    {
      'android/app/src/main/assets/kucode-tools/acp-webview.js': [
        'const fs = require("fs");',
        'class Store {',
        '  load() { return fs.existsSync(this.storageFilePath); }',
        '}',
      ].join('\n'),
    },
    (report) => {
      const g12a = report.violations.filter((v) => v.ruleId === 'no-exists-sync-symlink-bypass');
      assert.deepEqual(
        g12a,
        [],
        `fs.existsSync(this.storageFilePath) must NOT trip Guard 12a: ${JSON.stringify(g12a)}`,
      );
    },
  );

  // 4) acp-webview.js using innerHTML / outerHTML / insertAdjacentHTML / document.write -> fails Guard 12b
  for (const xssLine of [
    'el.innerHTML = x;',
    'el.outerHTML = x;',
    "el.insertAdjacentHTML('beforeend', x);",
    'document.write(x);',
  ]) {
    withFixtureRepo(
      {
        'android/app/src/main/assets/kucode-tools/acp-webview.js': `function render(el, x) {\n  ${xssLine}\n}\n`,
      },
      (report) => {
        assert.equal(report.passed, false);
        const hits = report.violations.filter(
          (v) => v.ruleId === 'no-webview-innerhtml' && v.file.endsWith('acp-webview.js'),
        );
        assert.ok(
          hits.length >= 1,
          `Expected no-webview-innerhtml for "${xssLine}", got: ${JSON.stringify(report.violations)}`,
        );
      },
    );
  }

  // 5) Comment-only lines mentioning fs.existsSync or innerHTML do NOT false-positive
  withFixtureRepo(
    {
      'android/app/src/main/assets/kucode-tools/acp-client.js': [
        '// Never call fs.existsSync(probe) here; use fs.lstatSync(probe) instead.',
        '/* Avoid fs.existsSync(safePath) and document.write(x) */',
        'const fs = require("fs");',
        'function probeSafe(probe) { return fs.lstatSync(probe); }',
      ].join('\n'),
      'android/app/src/main/assets/kucode-tools/acp-webview.js': [
        '// Never use fs.existsSync(safePath) or el.innerHTML = x or el.insertAdjacentHTML("beforeend", x)',
        '/* Also avoid el.outerHTML = x and document.write(x) */',
        'const fs = require("fs");',
        'function probeStore(store) { return fs.existsSync(store.storageFilePath); }',
      ].join('\n'),
    },
    (report) => {
      const g12 = report.violations.filter(
        (v) => v.ruleId === 'no-exists-sync-symlink-bypass' || v.ruleId === 'no-webview-innerhtml',
      );
      assert.deepEqual(g12, [], `Comment-only lines must not trigger Guard 12: ${JSON.stringify(g12)}`);
    },
  );

  // 6) Live repository verification: acp-webview.js uses lstatSync directly and runGuards passes
  const liveWebview = fs.readFileSync(
    path.join(REPO_ROOT, 'android', 'app', 'src', 'main', 'assets', 'kucode-tools', 'acp-webview.js'),
    'utf8',
  );
  assert.equal(
    /\bfs\.existsSync\s*\(\s*safePath\b/.test(liveWebview),
    false,
    'acp-webview.js must no longer call fs.existsSync(safePath)',
  );
  assert.match(liveWebview, /\bfs\.lstatSync\s*\(\s*safePath\s*\)/);

  const liveReport = runGuards(REPO_ROOT, { changedOnly: false });
  assert.equal(
    liveReport.passed,
    true,
    `runGuards(REPO_ROOT) failed: ${JSON.stringify(liveReport.violations, null, 2)}`,
  );
});

// ---------------------------------------------------------------------------
// AC-2: state.mjs --branch <name> & KUCODE_SHIP_BRANCH support
// ---------------------------------------------------------------------------
test('[AC-2] state.mjs exports normalizeBranchSlug and resolves state paths via --branch and KUCODE_SHIP_BRANCH while keeping KUCODE_SHIP_STATE_FILE top precedence', async () => {
  const stateMod = await importRepoEsm('.agents/skills/ship/scripts/state.mjs');
  assert.equal(typeof stateMod.normalizeBranchSlug, 'function', 'normalizeBranchSlug must be exported');
  assert.equal(typeof stateMod.resolveStatePath, 'function', 'resolveStatePath must be exported');
  assert.equal(typeof stateMod.initRun, 'function', 'initRun must be exported');
  assert.equal(typeof stateMod.transitionState, 'function', 'transitionState must be exported');

  assert.equal(stateMod.normalizeBranchSlug('feat/acp-copilot-ux'), 'feat_acp-copilot-ux');
  assert.equal(stateMod.normalizeBranchSlug('  feat/a b:c  '), 'feat_a_b_c');
  assert.equal(stateMod.normalizeBranchSlug('   '), '');

  const tmpDir = makeTempDir('kucode-hhv2-ac2-api-');
  const tmpRepo = makeTempDir('kucode-hhv2-ac2-cli-');
  const origStateFile = process.env.KUCODE_SHIP_STATE_FILE;
  const origShipBranch = process.env.KUCODE_SHIP_BRANCH;

  try {
    // 1) Programmatic resolveStatePath & env var precedence
    delete process.env.KUCODE_SHIP_STATE_FILE;
    delete process.env.KUCODE_SHIP_BRANCH;

    assert.equal(
      stateMod.resolveStatePath(tmpDir, 'feat/acp-copilot-ux'),
      path.join(tmpDir, '.ship', 'runs', 'feat_acp-copilot-ux.json'),
    );

    process.env.KUCODE_SHIP_BRANCH = 'feat/from-env';
    assert.equal(
      stateMod.resolveStatePath(tmpDir),
      path.join(tmpDir, '.ship', 'runs', 'feat_from-env.json'),
    );
    assert.equal(
      stateMod.resolveStatePath(tmpDir, 'feat/explicit-arg'),
      path.join(tmpDir, '.ship', 'runs', 'feat_explicit-arg.json'),
    );

    const explicitFile = path.join(tmpDir, 'custom-override.json');
    process.env.KUCODE_SHIP_STATE_FILE = explicitFile;
    assert.equal(
      stateMod.resolveStatePath(tmpDir, 'feat/explicit-arg'),
      path.resolve(explicitFile),
    );

    // Programmatic initRun / transitionState against resolved branch state path
    delete process.env.KUCODE_SHIP_STATE_FILE;
    delete process.env.KUCODE_SHIP_BRANCH;
    const apiStatePath = stateMod.resolveStatePath(tmpDir, 'feat/api-branch');
    const apiInit = stateMod.initRun(apiStatePath, 'API branch check', { cwd: tmpDir });
    assert.equal(apiInit.currentState, 'S0_RECON');
    const apiS2 = stateMod.transitionState(apiStatePath, 'S2_CONTRACT_LOCK');
    assert.equal(apiS2.currentState, 'S2_CONTRACT_LOCK');

    // 2) CLI --branch & KUCODE_SHIP_BRANCH in a real temp git repo sitting on `main`
    await execFileAsync('git', ['init'], { cwd: tmpRepo });
    await execFileAsync('git', ['checkout', '-B', 'main'], { cwd: tmpRepo });
    await execFileAsync('git', ['config', 'user.name', 'Oracle Test'], { cwd: tmpRepo });
    await execFileAsync('git', ['config', 'user.email', 'oracle@example.com'], { cwd: tmpRepo });
    await execFileAsync('git', ['commit', '--allow-empty', '-m', 'init main'], { cwd: tmpRepo });

    const { stdout: headBranch } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: tmpRepo });
    assert.equal(headBranch.trim(), 'main');

    const stateCli = path.join(REPO_ROOT, '.agents', 'skills', 'ship', 'scripts', 'state.mjs');
    const cleanEnv = { ...process.env };
    delete cleanEnv.KUCODE_SHIP_STATE_FILE;
    delete cleanEnv.KUCODE_SHIP_BRANCH;

    const runCli = async (args, extraEnv = {}) => {
      const { stdout } = await execFileAsync(process.execPath, [stateCli, ...args], {
        cwd: tmpRepo,
        env: { ...cleanEnv, ...extraEnv },
      });
      return JSON.parse(stdout);
    };

    const branchArg = ['--branch', 'feat/test-post-merge'];
    const expectedBranchPath = path.join(tmpRepo, '.ship', 'runs', 'feat_test-post-merge.json');
    const mainStatePath = path.join(tmpRepo, '.ship', 'runs', 'main.json');

    const initOut = await runCli(['init', 'Post-merge test', ...branchArg]);
    assert.equal(initOut.goal, 'Post-merge test');
    assert.equal(initOut.currentState, 'S0_RECON');
    assert.equal(fs.existsSync(expectedBranchPath), true, '.ship/runs/feat_test-post-merge.json must be created');

    const statusOut = await runCli(['status', ...branchArg]);
    assert.equal(statusOut.active, true);
    assert.equal(path.resolve(statusOut.statePath), path.resolve(expectedBranchPath));
    assert.equal(statusOut.state.currentState, 'S0_RECON');

    const waitGateOut = await runCli(['set-gate', 'WAITING_HUMAN', ...branchArg]);
    assert.equal(waitGateOut.gate, 'WAITING_HUMAN');
    const autoGateOut = await runCli(['set-gate', 'AUTO_PROCEED', ...branchArg]);
    assert.equal(autoGateOut.gate, 'AUTO_PROCEED');

    const grillOut = await runCli(['record-grill', '--rounds', '1', '--questions', '2', ...branchArg]);
    assert.equal(grillOut.grillSummary.rounds, 1);
    assert.equal(grillOut.grillSummary.questionsAsked, 2);

    const s2Out = await runCli(['transition', 'S2_CONTRACT_LOCK', ...branchArg]);
    assert.equal(s2Out.currentState, 'S2_CONTRACT_LOCK');

    const approveOut = await runCli([
      'approve-contract',
      '--spec',
      'docs/specs/harness-hardening-v2/spec.md',
      '--acceptance',
      'docs/specs/harness-hardening-v2/acceptance.json',
      ...branchArg,
    ]);
    assert.equal(approveOut.contractLocked, true);
    assert.equal(approveOut.currentState, 'S3a_ORACLE_TEST_GEN');

    const lockOut = await runCli([
      'lock-oracle',
      '--files',
      'tests/oracle/harness-hardening-v2.oracle.test.cjs',
      '--red-verified',
      ...branchArg,
    ]);
    assert.equal(lockOut.oracleLocked, true);
    assert.equal(lockOut.currentState, 'S3b_IMPL_WORKFLOW');

    const retryOut = await runCli(['record-retry', 'impl', ...branchArg]);
    assert.equal(retryOut.count, 1);

    const escalateOut = await runCli(['escalate', 'Transient stall', ...branchArg]);
    assert.equal(escalateOut.currentState, 'ESCALATED');

    const resumeOut = await runCli(['resume', 'S3b_IMPL_WORKFLOW', '--reset-retries', 'impl', ...branchArg]);
    assert.equal(resumeOut.currentState, 'S3b_IMPL_WORKFLOW');
    assert.equal(resumeOut.retries.impl, 0);

    const s5Out = await runCli(['transition', 'S5_PR_CI_HEAL_LOOP', '--pr', '123', '--oracle-passed', ...branchArg]);
    assert.equal(s5Out.currentState, 'S5_PR_CI_HEAL_LOOP');

    const s6Out = await runCli(['transition', 'S6_AUTO_MERGE_AND_DEPLOY', '--ci-passed', '--codex-passed', ...branchArg]);
    assert.equal(s6Out.currentState, 'S6_AUTO_MERGE_AND_DEPLOY');

    const s7Out = await runCli(['transition', 'S7_POST_DEPLOY_VERIFY', ...branchArg]);
    assert.equal(s7Out.currentState, 'S7_POST_DEPLOY_VERIFY');

    const s8Out = await runCli(['transition', 'S8_HARNESS_LEARN', ...branchArg]);
    assert.equal(s8Out.currentState, 'S8_HARNESS_LEARN');

    const doneOut = await runCli(['transition', 'DONE', ...branchArg]);
    assert.equal(doneOut.currentState, 'DONE');
    assert.equal(doneOut.gate, 'DONE');

    const persisted = JSON.parse(fs.readFileSync(expectedBranchPath, 'utf8'));
    assert.equal(persisted.currentState, 'DONE');
    assert.equal(fs.existsSync(mainStatePath), false, 'HEAD branch main.json must not be touched when --branch is passed');

    // Also verify KUCODE_SHIP_BRANCH via CLI while repo HEAD remains on main
    const envBranchPath = path.join(tmpRepo, '.ship', 'runs', 'feat_env-post-merge.json');
    const envInit = await runCli(['init', 'Env branch check'], { KUCODE_SHIP_BRANCH: 'feat/env-post-merge' });
    assert.equal(envInit.currentState, 'S0_RECON');
    const envStatus = await runCli(['status'], { KUCODE_SHIP_BRANCH: 'feat/env-post-merge' });
    assert.equal(envStatus.active, true);
    assert.equal(path.resolve(envStatus.statePath), path.resolve(envBranchPath));
    assert.equal(fs.existsSync(mainStatePath), false, 'HEAD branch main.json must not be touched when KUCODE_SHIP_BRANCH is set');
  } finally {
    if (origStateFile === undefined) delete process.env.KUCODE_SHIP_STATE_FILE;
    else process.env.KUCODE_SHIP_STATE_FILE = origStateFile;

    if (origShipBranch === undefined) delete process.env.KUCODE_SHIP_BRANCH;
    else process.env.KUCODE_SHIP_BRANCH = origShipBranch;

    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AC-3: .github/workflows/ci.yml tag-release rerun resilience
// ---------------------------------------------------------------------------
test('[AC-3] .github/workflows/ci.yml uses --clobber only for *.apk/*.aab in Publish GitHub Release on v* tag and keeps strict cmp elsewhere', () => {
  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  const publishReleaseStep = extractWorkflowStepBlock(ciYml, 'Publish GitHub Release on v* tag');
  assert.match(publishReleaseStep, /\*\.apk/);
  assert.match(publishReleaseStep, /\*\.aab/);

  const uploadLines = publishReleaseStep
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^gh\s+release\s+upload\b/.test(l));
  assert.ok(
    uploadLines.some((l) => /--clobber\b/.test(l)),
    'Publish GitHub Release on v* tag must use gh release upload --clobber for *.apk/*.aab build artifacts',
  );
  assert.ok(
    uploadLines.some((l) => !/--clobber\b/.test(l)),
    'Publish GitHub Release on v* tag must preserve non-clobber gh release upload for notices/fresh uploads',
  );
  assert.match(
    publishReleaseStep,
    /(?:\*\.apk[\s\S]{0,250}\*\.aab|\*\.aab[\s\S]{0,250}\*\.apk)[\s\S]{0,250}--clobber/,
    '--clobber must be gated specifically on *.apk and *.aab build artifacts',
  );
  assert.match(publishReleaseStep, /debian-manifest\.txt/);
  assert.match(publishReleaseStep, /THIRD_PARTY_NOTICES\.md/);
  assert.match(publishReleaseStep, /\bcmp\s+(?:-s\s+)?"?\$f"?\s+"?\$tmp\/\$name"?/);

  const pinnedRuntimeStep = extractWorkflowStepBlock(ciYml, 'Publish pinned runtime assets (never clobber)');
  assert.equal(
    /--clobber\b/.test(pinnedRuntimeStep),
    false,
    'Publish pinned runtime assets (never clobber) must NEVER use --clobber',
  );
  assert.match(pinnedRuntimeStep, /\bcmp\s+(?:-s\s+)?"?\$f"?\s+"?\$tmp\/\$name"?/);
});

// ---------------------------------------------------------------------------
// AC-4: ship-implementer.md & ship-reviewer.md checklists + Guard 11 compliance
// ---------------------------------------------------------------------------
test('[AC-4] ship-implementer.md and ship-reviewer.md remain Guard-11 compliant and codify all v0.10.2 2-strikes checklists', async () => {
  const { runGuards } = await importRepoEsm('scripts/guards/run-all-guards.mjs');

  const implementerPath = path.join(REPO_ROOT, '.agents', 'agents', 'ship-implementer.md');
  const reviewerPath = path.join(REPO_ROOT, '.agents', 'agents', 'ship-reviewer.md');
  const implementerMd = fs.readFileSync(implementerPath, 'utf8');
  const reviewerMd = fs.readFileSync(reviewerPath, 'utf8');

  // Guard 11 frontmatter checks
  const reviewerFm = parseFrontmatterBlock(reviewerMd);
  assert.ok(reviewerFm, 'ship-reviewer.md must have YAML frontmatter');
  const reviewerFmLines = reviewerFm.split('\n');
  assert.ok(reviewerFmLines.some((l) => /^name:\s*ship-reviewer\s*$/.test(l)));
  assert.ok(reviewerFmLines.some((l) => /^subagent:\s*true\s*$/.test(l)));
  assert.ok(reviewerFmLines.some((l) => /^model:\s*pro\s*$/.test(l)));
  assert.ok(reviewerFmLines.some((l) => /^commandExecutionPolicy:\s*sandbox\s*$/.test(l)));
  assert.equal(
    /\b(?:write_to_file|replace_file_content|multi_replace_file_content)\b/.test(reviewerFm),
    false,
    'ship-reviewer.md must remain read-only',
  );

  const implementerFm = parseFrontmatterBlock(implementerMd);
  assert.ok(implementerFm, 'ship-implementer.md must have YAML frontmatter');
  const implementerFmLines = implementerFm.split('\n');
  assert.ok(implementerFmLines.some((l) => /^name:\s*ship-implementer\s*$/.test(l)));
  assert.ok(implementerFmLines.some((l) => /^subagent:\s*true\s*$/.test(l)));
  assert.ok(implementerFmLines.some((l) => /^model:\s*inherit\s*$/.test(l)));

  const liveReport = runGuards(REPO_ROOT, { changedOnly: false });
  const guard11Failures = liveReport.violations.filter(
    (v) =>
      v.ruleId === 'custom-subagent-frontmatter' &&
      (v.file.endsWith('ship-implementer.md') || v.file.endsWith('ship-reviewer.md')),
  );
  assert.deepEqual(
    guard11Failures,
    [],
    `Guard 11 failed for subagent prompts: ${JSON.stringify(guard11Failures)}`,
  );

  // ship-implementer.md v0.10.2 checklist contracts
  assert.match(implementerMd, /\blstatSync\b/);
  assert.match(implementerMd, /\bexistsSync\b/);
  assert.match(implementerMd, /symlink|path\s+confinement|confined/i);
  assert.match(
    implementerMd,
    /dynamic[\s\S]{0,60}(?:dummy|synthetic|test)?[\s\S]{0,40}(?:token|secret|fixture)|(?:dummy|synthetic)[\s\S]{0,40}(?:token|secret)[\s\S]{0,60}(?:dynamic|concat)/i,
  );
  assert.match(implementerMd, /in-?flight[\s\S]{0,60}lock/i);
  assert.match(implementerMd, /\bisPrompting\b/);
  assert.match(implementerMd, /\bsessionGen\b/);
  assert.match(implementerMd, /intervening[- ]edit/i);
  assert.match(implementerMd, /\b(?:undo|rollback)\b/i);

  // ship-reviewer.md v0.10.2 checklist contracts
  assert.match(reviewerMd, /\blstatSync\b/);
  assert.match(reviewerMd, /\bexistsSync\b/);
  assert.match(reviewerMd, /dangling[\s\S]{0,20}symlink|symlink/i);
  assert.match(reviewerMd, /in-?flight[\s\S]{0,60}lock/i);
  assert.match(reviewerMd, /reconnect|disconnect/i);
  assert.match(reviewerMd, /intervening[- ]edit/i);
  assert.match(reviewerMd, /\b(?:undo|rollback)\b/i);
  assert.match(reviewerMd, /\ballow_once\b/);
  assert.match(reviewerMd, /permission|classifier|automated/i);
});

// ---------------------------------------------------------------------------
// AC-5: docs/specs/acp-copilot-ux/acceptance.json records AC-8 as passed
// ---------------------------------------------------------------------------
test('[AC-5] docs/specs/acp-copilot-ux/acceptance.json records AC-8 as passed: true (status: "PASSED")', () => {
  const acceptancePath = path.join(REPO_ROOT, 'docs', 'specs', 'acp-copilot-ux', 'acceptance.json');
  assert.equal(fs.existsSync(acceptancePath), true, 'docs/specs/acp-copilot-ux/acceptance.json must exist');

  const acceptance = JSON.parse(fs.readFileSync(acceptancePath, 'utf8'));
  assert.ok(Array.isArray(acceptance.criteria), 'acceptance.criteria must be an array');
  assert.ok(acceptance.criteria.length >= 8, 'Expected existing criteria in acceptance.json to remain intact');

  const ac8 = acceptance.criteria.find((c) => c.id === 'AC-8');
  assert.ok(ac8, 'AC-8 entry must exist in docs/specs/acp-copilot-ux/acceptance.json');
  assert.equal(ac8.passed, true, 'AC-8 must record passed: true');
  assert.equal(ac8.status, 'PASSED', 'AC-8 must record status: "PASSED"');
});
