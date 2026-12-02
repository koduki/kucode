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
const STATE_CLI = path.join(REPO_ROOT, '.agents', 'skills', 'ship', 'scripts', 'state.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function importRepoEsm(relPath) {
  return import(pathToFileURL(path.join(REPO_ROOT, relPath)).href);
}

function writeFileRel(baseDir, relPath, content) {
  const full = path.join(baseDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function writeMinimalLicenseFiles(baseDir) {
  writeFileRel(baseDir, 'LICENSE', 'MIT\n');
  writeFileRel(baseDir, 'THIRD_PARTY_NOTICES.md', 'notices\n');
  writeFileRel(baseDir, 'LICENSES/MIT-OpenVSCode.txt', 'MIT\n');
}

function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.KUCODE_SHIP_STATE_FILE;
  return { ...env, ...overrides };
}

async function runStateCli(args, { cwd, env } = {}) {
  try {
    const res = await execFileAsync(process.execPath, [STATE_CLI, ...args], {
      cwd,
      env: cleanEnv(env),
    });
    return { ok: true, code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    return {
      ok: false,
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || '',
    };
  }
}

async function setupTempShipRepo(prefix, defaultBranch = 'main') {
  const tmpRepo = makeTempDir(prefix);
  const cfgPath = path.join(REPO_ROOT, '.agents', 'ship.config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.project = { ...(cfg.project || {}), defaultBranch };
  writeFileRel(tmpRepo, '.agents/ship.config.json', JSON.stringify(cfg, null, 2));
  writeFileRel(tmpRepo, 'README.md', '# temp ship repo\n');

  await execFileAsync('git', ['init'], { cwd: tmpRepo });
  await execFileAsync('git', ['checkout', '-B', defaultBranch], { cwd: tmpRepo });
  await execFileAsync('git', ['config', 'user.name', 'Oracle Test'], { cwd: tmpRepo });
  await execFileAsync('git', ['config', 'user.email', 'oracle@example.com'], { cwd: tmpRepo });
  await execFileAsync('git', ['add', '.'], { cwd: tmpRepo });
  await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: tmpRepo });
  return tmpRepo;
}

function seedRun(stateMod, filePath, cwd, goal, targetState) {
  stateMod.initRun(filePath, goal, { cwd });
  if (targetState === 'S1_RECON') return;
  stateMod.transitionState(filePath, 'S2_CONTRACT_LOCK');
  if (targetState === 'S2_CONTRACT_LOCK') return;
  stateMod.approveContract(filePath, {
    specPath: 'docs/specs/test/spec.md',
    acceptancePath: 'docs/specs/test/acceptance.json',
    deployTarget: 'merge-only',
  });
  if (targetState === 'S3a_ORACLE_TEST_GEN') return;
  stateMod.lockOracle(filePath, {
    files: ['tests/oracle/test.oracle.test.cjs'],
    preImplRedVerified: true,
  });
  const current = JSON.parse(fs.readFileSync(filePath, 'utf8')).currentState;
  if (targetState === 'S3b_IMPL_WORKFLOW') {
    if (current !== 'S3b_IMPL_WORKFLOW') {
      stateMod.transitionState(filePath, 'S3b_IMPL_WORKFLOW');
    }
    return;
  }
  stateMod.transitionState(filePath, 'S5_PR_CI_HEAL_LOOP', { prNumber: 43, oraclePassed: true });
  if (targetState === 'S5_PR_CI_HEAL_LOOP') return;
  stateMod.transitionState(filePath, 'S6_AUTO_MERGE_AND_DEPLOY', { ciPassed: true, codexPassed: true });
  if (targetState === 'S6_AUTO_MERGE_AND_DEPLOY') return;
  stateMod.transitionState(filePath, 'S7_POST_DEPLOY_VERIFY');
  if (targetState === 'S7_POST_DEPLOY_VERIFY') return;
  stateMod.transitionState(filePath, 'S8_HARNESS_LEARN');
  if (targetState === 'S8_HARNESS_LEARN') return;
  stateMod.transitionState(filePath, 'DONE');
}

// ---------------------------------------------------------------------------
// AC-1: Guard 12 (webview-csp-no-inline-style)
// ---------------------------------------------------------------------------
test('[AC-1] Guard 12 (webview-csp-no-inline-style) passes on the live repository with 0 violations', async () => {
  const { runGuards } = await importRepoEsm('scripts/guards/run-all-guards.mjs');
  const liveReport = runGuards(REPO_ROOT, { changedOnly: false });
  assert.equal(
    liveReport.passed,
    true,
    `runGuards(REPO_ROOT) failed: ${JSON.stringify(liveReport.violations, null, 2)}`,
  );
  const guard12Violations = liveReport.violations.filter(
    (v) => v.ruleId === 'webview-csp-no-inline-style',
  );
  assert.equal(guard12Violations.length, 0);
});

test('[AC-1] Guard 12 flags inline HTML style attributes (including single-quoted, multi-line tags, and .html assets) with exact 1-based line numbers and remediation', async () => {
  const { runGuards } = await importRepoEsm('scripts/guards/run-all-guards.mjs');
  const tmp = makeTempDir('kucode-ac1-pos-');

  try {
    writeMinimalLicenseFiles(tmp);

    const jsRel = 'android/app/src/main/assets/kucode-tools/mock-webview.js';
    const jsContent = [
      'function renderWebview(cspSource, nonce) {',                                                             // 1
      '  return `<!DOCTYPE html><html><head>',                                                                  // 2
      '    <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src ${cspSource} \'nonce-${nonce}\'; script-src \'nonce-${nonce}\';">', // 3
      '    <style nonce="${nonce}">.hidden { display: none; }</style>',                                        // 4
      '  </head><body>',                                                                                         // 5
      '    <div id="banner" style="display:none;">Hidden</div>',                                                 // 6
      "    <span id=\"badge\" class=\"chip\" style='color:red;'>Badge</span>",                                   // 7
      '    <script nonce="${nonce}">',                                                                           // 8
      "      const btn = document.getElementById('stop');",                                                      // 9
      "      btn.style.display = 'none';",                                                                       // 10
      '    </script>',                                                                                           // 11
      '    <button',                                                                                             // 12
      '      id="stop"',                                                                                         // 13
      '      style="display:none;"',                                                                             // 14
      '    >Stop</button>',                                                                                      // 15
      '  </body></html>`;',                                                                                      // 16
      '}',                                                                                                       // 17
    ].join('\n');
    writeFileRel(tmp, jsRel, jsContent);

    const htmlRel = 'android/app/src/main/assets/kucode-tools/panel.html';
    const htmlContent = [
      '<!DOCTYPE html>',                                                                                         // 1
      '<html>',                                                                                                  // 2
      '<head>',                                                                                                  // 3
      '  <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'nonce-abc123\'; script-src \'nonce-abc123\';">', // 4
      '</head>',                                                                                                 // 5
      '<body>',                                                                                                  // 6
      '  <p style="margin-top: 8px;">Panel notice</p>',                                                          // 7
      '</body>',                                                                                                 // 8
      '</html>',                                                                                                 // 9
    ].join('\n');
    writeFileRel(tmp, htmlRel, htmlContent);

    const report = runGuards(tmp, { changedOnly: false });
    assert.equal(report.passed, false, 'Expected runGuards to fail on strict-CSP inline style attributes');

    const jsViolations = report.violations
      .filter((v) => v.ruleId === 'webview-csp-no-inline-style' && v.file.endsWith('mock-webview.js'))
      .sort((a, b) => a.line - b.line);
    assert.equal(
      jsViolations.length,
      3,
      `Expected 3 violations in mock-webview.js, got: ${JSON.stringify(report.violations, null, 2)}`,
    );
    assert.deepEqual(
      jsViolations.map((v) => v.line),
      [6, 7, 14],
      'Expected exact 1-based line numbers (6, 7, and 14 after multi-line <script>)',
    );
    for (const v of jsViolations) {
      assert.match(v.remediation || '', /<style/i);
      assert.match(v.remediation || '', /nonce/i);
      assert.match(v.remediation || '', /class/i);
    }

    const htmlViolations = report.violations.filter(
      (v) => v.ruleId === 'webview-csp-no-inline-style' && v.file.endsWith('panel.html'),
    );
    assert.equal(
      htmlViolations.length,
      1,
      `Expected 1 violation in panel.html, got: ${JSON.stringify(report.violations, null, 2)}`,
    );
    assert.equal(htmlViolations[0].line, 7);
    assert.match(htmlViolations[0].remediation || '', /<style/i);
    assert.match(htmlViolations[0].remediation || '', /nonce/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('[AC-1] Guard 12 produces zero violations on <style nonce>, <script> CSSOM writes, data-style/aria-style, non-CSP files, and unsafe-inline/unsafe-hashes CSP', async () => {
  const { runGuards } = await importRepoEsm('scripts/guards/run-all-guards.mjs');
  const tmp = makeTempDir('kucode-ac1-neg-');

  try {
    writeMinimalLicenseFiles(tmp);

    // 1) Strict nonce CSP with <style nonce>, <script> CSSOM, and data-style / aria-style
    writeFileRel(
      tmp,
      'android/app/src/main/assets/kucode-tools/clean-strict.js',
      [
        'function renderClean(cspSource, nonce) {',
        '  return `<!DOCTYPE html><html><head>',
        '    <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src ${cspSource} \'nonce-${nonce}\'; script-src \'nonce-${nonce}\';">',
        '    <style nonce="${nonce}">.is-hidden { display: none; }</style>',
        '  </head><body>',
        '    <button id="stopBtn" data-style="compact" aria-style="muted" custom-style=\'plain\'>Stop</button>',
        '    <script nonce="${nonce}">',
        "      const stopBtn = document.getElementById('stopBtn');",
        "      stopBtn.style.display = 'none';",
        "      stopBtn.setAttribute('data-style', 'x');",
        '    </script>',
        '  </body></html>`;',
        '}',
      ].join('\n'),
    );

    // 2) Non-CSP HTML file (boot.html pattern)
    writeFileRel(
      tmp,
      'android/app/src/main/assets/boot.html',
      '<!DOCTYPE html><html><body><div style="display:none;">Booting...</div></body></html>\n',
    );

    // 3) File whose style-src explicitly allows 'unsafe-inline'
    writeFileRel(
      tmp,
      'android/app/src/main/assets/kucode-tools/unsafe-inline.html',
      [
        '<!DOCTYPE html><html><head>',
        '  <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'self\' \'unsafe-inline\' \'nonce-123\';">',
        '</head><body><div style="display:none;">Allowed</div></body></html>',
      ].join('\n'),
    );

    // 4) File whose style-src explicitly allows 'unsafe-hashes'
    writeFileRel(
      tmp,
      'android/app/src/main/assets/kucode-tools/unsafe-hashes.html',
      [
        '<!DOCTYPE html><html><head>',
        '  <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'nonce-123\' \'unsafe-hashes\';">',
        '</head><body><div style="display:none;">Allowed hashes</div></body></html>',
      ].join('\n'),
    );

    // 5) File outside android/app/src/main/assets/ must not be flagged
    writeFileRel(
      tmp,
      'docs/example-outside-assets.html',
      [
        '<!DOCTYPE html><html><head>',
        '  <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'nonce-123\';">',
        '</head><body><div style="color:red;">Doc example</div></body></html>',
      ].join('\n'),
    );

    const report = runGuards(tmp, { changedOnly: false });
    const guard12Violations = report.violations.filter(
      (v) => v.ruleId === 'webview-csp-no-inline-style',
    );
    assert.equal(
      guard12Violations.length,
      0,
      `Expected 0 Guard 12 violations, got: ${JSON.stringify(guard12Violations, null, 2)}`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AC-2: wait-pr-gates.mjs fail-fast merge conflict detection
// ---------------------------------------------------------------------------
test('[AC-2] evaluateGateVerdict prioritizes mergeConflict over CI/Codex and preserves non-conflict verdicts', async () => {
  const { evaluateGateVerdict } = await importRepoEsm('.agents/skills/ship/scripts/wait-pr-gates.mjs');

  const pendingConflict = evaluateGateVerdict({
    ciPassed: false,
    codex: { status: 'pending' },
    timedOut: false,
    mergeConflict: true,
  });
  assert.equal(pendingConflict.readyToAutoMerge, false);
  assert.equal(pendingConflict.exitCode, 2);
  assert.equal(pendingConflict.nextAction, 'resolve_conflicts');
  assert.equal(pendingConflict.escalateReason, null);

  // mergeConflict takes precedence even when CI passed and Codex is clean
  const greenConflict = evaluateGateVerdict({
    ciPassed: true,
    codex: { status: 'clean', reviewPosted: true, blockingCount: 0 },
    timedOut: false,
    mergeConflict: true,
  });
  assert.equal(greenConflict.readyToAutoMerge, false);
  assert.equal(greenConflict.exitCode, 2);
  assert.equal(greenConflict.nextAction, 'resolve_conflicts');
  assert.equal(greenConflict.escalateReason, null);

  // Backward compatibility when mergeConflict is omitted
  const cleanDefault = evaluateGateVerdict({
    ciPassed: true,
    codex: { status: 'clean', reviewPosted: true, blockingCount: 0 },
    timedOut: false,
  });
  assert.equal(cleanDefault.readyToAutoMerge, true);
  assert.equal(cleanDefault.exitCode, 0);
  assert.equal(cleanDefault.nextAction, 'auto_merge');
  assert.equal(cleanDefault.escalateReason, null);
});

test('[AC-2] pollPr requests mergeable,mergeStateStatus and fails fast on CONFLICTING or DIRTY without sleeping or posting @codex review', async () => {
  const { pollPr } = await importRepoEsm('.agents/skills/ship/scripts/wait-pr-gates.mjs');

  const headSha = 'abcdef0123456789abcdef0123456789abcdef01';

  // Case 1: mergeable === 'CONFLICTING' with empty statusCheckRollup
  {
    const t0 = Date.parse('2026-12-01T10:00:00.000Z');
    let nowCalls = 0;
    let nowMs = t0 + 120_000;
    let sleepCount = 0;
    const prCommentCalls = [];
    const requestedJsonFields = [];

    const ghRunner = (args) => {
      if (args[0] === 'pr' && args[1] === 'comment') {
        prCommentCalls.push(args);
        return '';
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        const jsonIdx = args.indexOf('--json');
        if (jsonIdx !== -1 && args[jsonIdx + 1]) {
          requestedJsonFields.push(...String(args[jsonIdx + 1]).split(','));
        }
        return JSON.stringify({
          url: 'https://github.com/koduki/kucode/pull/43',
          headRefOid: headSha,
          mergeable: 'CONFLICTING',
          mergeStateStatus: 'DIRTY',
          commits: [{ oid: headSha, committedDate: new Date(t0 - 120_000).toISOString() }],
          statusCheckRollup: [],
          reviews: [],
          comments: [],
        });
      }
      if (args[0] === 'api' && String(args[1]).includes('/comments')) return '[]';
      if (args[0] === 'api' && String(args[1]).includes('/reactions')) return '[]';
      throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
    };

    const report = await pollPr(43, {
      repo: 'koduki/kucode',
      pollSeconds: 30,
      heartbeatSeconds: 30,
      autoMentionAfterSec: 60,
      codexTimeoutSeconds: 600,
      ciTimeoutSeconds: 1800,
      sinceIso: new Date(t0 - 120_000).toISOString(),
      ghRunner,
      nowFn: () => {
        nowCalls += 1;
        // First call establishes startMs=t0; subsequent calls read mutable nowMs (>= autoMentionAfterSec)
        return nowCalls === 1 ? t0 : nowMs;
      },
      sleepFn: async (ms) => {
        sleepCount += 1;
        nowMs += ms;
      },
      logFn: () => {},
    });

    assert.ok(requestedJsonFields.includes('mergeable'), `gh pr view --json must request mergeable: ${requestedJsonFields}`);
    assert.ok(requestedJsonFields.includes('mergeStateStatus'), `gh pr view --json must request mergeStateStatus: ${requestedJsonFields}`);
    assert.equal(sleepCount, 0, 'pollPr must fail fast on CONFLICTING without sleeping');
    assert.equal(prCommentCalls.length, 0, 'pollPr must NOT post @codex review on conflicting PR');
    assert.equal(report.mergeConflict, true);
    assert.equal(report.mergeable, 'CONFLICTING');
    assert.equal(report.mergeStateStatus, 'DIRTY');
    assert.equal(report.readyToAutoMerge, false);
    assert.equal(report.exitCode, 2);
    assert.equal(report.nextAction, 'resolve_conflicts');
    assert.equal(report.escalateReason, null);
  }

  // Case 2: mergeStateStatus === 'DIRTY' with mergeable === 'UNKNOWN' (and with mergeable absent)
  for (const mergeableVal of ['UNKNOWN', undefined]) {
    const t0 = Date.parse('2026-12-01T11:00:00.000Z');
    let nowCalls = 0;
    let nowMs = t0 + 120_000;
    let sleepCount = 0;
    const prCommentCalls = [];

    const ghRunner = (args) => {
      if (args[0] === 'pr' && args[1] === 'comment') {
        prCommentCalls.push(args);
        return '';
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        const payload = {
          url: 'https://github.com/koduki/kucode/pull/43',
          headRefOid: headSha,
          mergeStateStatus: 'DIRTY',
          commits: [{ oid: headSha, committedDate: new Date(t0 - 120_000).toISOString() }],
          statusCheckRollup: [],
          reviews: [],
          comments: [],
        };
        if (mergeableVal !== undefined) payload.mergeable = mergeableVal;
        return JSON.stringify(payload);
      }
      if (args[0] === 'api') return '[]';
      throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
    };

    const report = await pollPr(43, {
      repo: 'koduki/kucode',
      pollSeconds: 30,
      heartbeatSeconds: 30,
      autoMentionAfterSec: 60,
      codexTimeoutSeconds: 600,
      ciTimeoutSeconds: 1800,
      sinceIso: new Date(t0 - 120_000).toISOString(),
      ghRunner,
      nowFn: () => {
        nowCalls += 1;
        return nowCalls === 1 ? t0 : nowMs;
      },
      sleepFn: async (ms) => {
        sleepCount += 1;
        nowMs += ms;
      },
      logFn: () => {},
    });

    assert.equal(sleepCount, 0);
    assert.equal(prCommentCalls.length, 0);
    assert.equal(report.mergeConflict, true);
    assert.equal(report.mergeStateStatus, 'DIRTY');
    assert.equal(report.mergeable, mergeableVal ?? null);
    assert.equal(report.readyToAutoMerge, false);
    assert.equal(report.exitCode, 2);
    assert.equal(report.nextAction, 'resolve_conflicts');
    assert.equal(report.escalateReason, null);
  }
});

test('[AC-2] pollPr does not fail fast on transient UNKNOWN mergeability and succeeds with auto_merge once MERGEABLE/CLEAN', async () => {
  const { pollPr } = await importRepoEsm('.agents/skills/ship/scripts/wait-pr-gates.mjs');

  const t0 = Date.parse('2026-12-01T12:00:00.000Z');
  let nowMs = t0;
  let pollCount = 0;
  let sleepCount = 0;
  const headSha = '11223344556677889900aabbccddeeff11223344';

  const ghRunner = (args) => {
    if (args[0] === 'pr' && args[1] === 'comment') {
      return '';
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      pollCount += 1;
      const elapsedSec = (nowMs - t0) / 1000;
      if (elapsedSec < 20) {
        return JSON.stringify({
          url: 'https://github.com/koduki/kucode/pull/43',
          headRefOid: headSha,
          mergeable: 'UNKNOWN',
          mergeStateStatus: 'UNKNOWN',
          commits: [{ oid: headSha, committedDate: new Date(t0 - 5000).toISOString() }],
          statusCheckRollup: [],
          reviews: [],
          comments: [],
        });
      }
      return JSON.stringify({
        url: 'https://github.com/koduki/kucode/pull/43',
        headRefOid: headSha,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        commits: [{ oid: headSha, committedDate: new Date(t0 - 5000).toISOString() }],
        statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
        reviews: [],
        comments: [
          {
            author: { login: 'chatgpt-codex-connector[bot]' },
            createdAt: new Date(nowMs).toISOString(),
            updatedAt: new Date(nowMs).toISOString(),
            body: `No major issues found.\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${headSha}","has_any_findings":false,"has_unresolved_findings":false,"status":"completed"}} -->`,
          },
        ],
      });
    }
    if (args[0] === 'api') return '[]';
    throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
  };

  const report = await pollPr(43, {
    repo: 'koduki/kucode',
    pollSeconds: 20,
    heartbeatSeconds: 60,
    autoMentionAfterSec: 120,
    codexTimeoutSeconds: 600,
    ciTimeoutSeconds: 1800,
    sinceIso: new Date(t0 - 5000).toISOString(),
    ghRunner,
    nowFn: () => nowMs,
    sleepFn: async (ms) => {
      sleepCount += 1;
      nowMs += ms;
    },
    logFn: () => {},
  });

  assert.ok(
    sleepCount >= 1,
    `Expected pollPr to wait past transient UNKNOWN mergeability (pollCount=${pollCount}, sleepCount=${sleepCount}, report=${JSON.stringify(report)})`,
  );
  assert.ok(pollCount >= 2);
  assert.equal(report.mergeConflict, false);
  assert.equal(report.mergeable, 'MERGEABLE');
  assert.equal(report.mergeStateStatus, 'CLEAN');
  assert.equal(report.readyToAutoMerge, true);
  assert.equal(report.exitCode, 0);
  assert.equal(report.nextAction, 'auto_merge');
});

// ---------------------------------------------------------------------------
// AC-3: state.mjs --state/--branch global flags & post-merge defaultBranch fallback
// ---------------------------------------------------------------------------
test('[AC-3] resolveStatePath enforces precedence statePath > branch > KUCODE_SHIP_STATE_FILE > current branch > post-merge fallback', async () => {
  const stateMod = await importRepoEsm('.agents/skills/ship/scripts/state.mjs');
  assert.equal(typeof stateMod.resolveStatePath, 'function', 'resolveStatePath must be exported');

  const tmpRepo = await setupTempShipRepo('kucode-ac3-resolve-', 'main');
  const prevEnv = process.env.KUCODE_SHIP_STATE_FILE;

  try {
    const envStateFile = path.join(tmpRepo, '.ship', 'runs', 'from_env.json');
    process.env.KUCODE_SHIP_STATE_FILE = envStateFile;

    // 1) statePath wins over branch, env, and current branch
    assert.equal(
      stateMod.resolveStatePath(tmpRepo, { statePath: 'custom/explicit.json', branch: 'feat/ignored' }),
      path.resolve(tmpRepo, 'custom/explicit.json'),
    );

    // 2) branch wins over env and current branch, with slug sanitization
    assert.equal(
      stateMod.resolveStatePath(tmpRepo, { branch: 'feat/foo+bar' }),
      path.join(tmpRepo, '.ship', 'runs', 'feat_foo_bar.json'),
    );

    // 3) KUCODE_SHIP_STATE_FILE wins over current branch
    assert.equal(
      stateMod.resolveStatePath(tmpRepo, {}),
      path.resolve(envStateFile),
    );

    // 4) Current branch fallback when env/options unset
    delete process.env.KUCODE_SHIP_STATE_FILE;
    assert.equal(
      stateMod.resolveStatePath(tmpRepo, {}),
      path.join(tmpRepo, '.ship', 'runs', 'main.json'),
    );

    // 5) Unique active S6 run triggers fallback ONLY when allowPostMergeFallback === true
    const fooPath = path.join(tmpRepo, '.ship', 'runs', 'feat_foo.json');
    seedRun(stateMod, fooPath, tmpRepo, 'Feature foo', 'S6_AUTO_MERGE_AND_DEPLOY');

    assert.equal(
      stateMod.resolveStatePath(tmpRepo, { allowPostMergeFallback: false }),
      path.join(tmpRepo, '.ship', 'runs', 'main.json'),
    );
    assert.equal(
      stateMod.resolveStatePath(tmpRepo, { allowPostMergeFallback: true }),
      fooPath,
    );
  } finally {
    if (prevEnv === undefined) {
      delete process.env.KUCODE_SHIP_STATE_FILE;
    } else {
      process.env.KUCODE_SHIP_STATE_FILE = prevEnv;
    }
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('[AC-3] state.mjs auto-resolves unique active post-merge S6/S7/S8 run on defaultBranch across status and transitions', async () => {
  const stateMod = await importRepoEsm('.agents/skills/ship/scripts/state.mjs');
  const tmpRepo = await setupTempShipRepo('kucode-ac3-unique-', 'main');

  try {
    const fooPath = path.join(tmpRepo, '.ship', 'runs', 'feat_foo.json');
    const oldDonePath = path.join(tmpRepo, '.ship', 'runs', 'old_done.json');
    const otherS3Path = path.join(tmpRepo, '.ship', 'runs', 'other_s3.json');

    seedRun(stateMod, fooPath, tmpRepo, 'Feature foo', 'S6_AUTO_MERGE_AND_DEPLOY');
    seedRun(stateMod, oldDonePath, tmpRepo, 'Old completed feature', 'DONE');
    seedRun(stateMod, otherS3Path, tmpRepo, 'In-progress S3 feature', 'S3b_IMPL_WORKFLOW');

    const statusRes = await runStateCli(['status'], { cwd: tmpRepo });
    assert.equal(statusRes.ok, true, `status failed: ${statusRes.stderr || statusRes.stdout}`);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.active, true);
    assert.equal(statusJson.state?.goal, 'Feature foo');
    assert.equal(statusJson.state?.currentState, 'S6_AUTO_MERGE_AND_DEPLOY');

    const s7Res = await runStateCli(['transition', 'S7_POST_DEPLOY_VERIFY'], { cwd: tmpRepo });
    assert.equal(s7Res.ok, true, `transition S7 failed: ${s7Res.stderr || s7Res.stdout}`);
    assert.equal(JSON.parse(s7Res.stdout).currentState, 'S7_POST_DEPLOY_VERIFY');
    assert.equal(JSON.parse(fs.readFileSync(fooPath, 'utf8')).currentState, 'S7_POST_DEPLOY_VERIFY');

    const s8Res = await runStateCli(['transition', 'S8_HARNESS_LEARN'], { cwd: tmpRepo });
    assert.equal(s8Res.ok, true, `transition S8 failed: ${s8Res.stderr || s8Res.stdout}`);
    assert.equal(JSON.parse(s8Res.stdout).currentState, 'S8_HARNESS_LEARN');
    assert.equal(JSON.parse(fs.readFileSync(fooPath, 'utf8')).currentState, 'S8_HARNESS_LEARN');

    const doneRes = await runStateCli(['transition', 'DONE'], { cwd: tmpRepo });
    assert.equal(doneRes.ok, true, `transition DONE failed: ${doneRes.stderr || doneRes.stdout}`);
    assert.equal(JSON.parse(doneRes.stdout).currentState, 'DONE');
    assert.equal(JSON.parse(fs.readFileSync(fooPath, 'utf8')).currentState, 'DONE');

    // Non-post-merge runs were never touched
    assert.equal(JSON.parse(fs.readFileSync(oldDonePath, 'utf8')).currentState, 'DONE');
    assert.equal(JSON.parse(fs.readFileSync(otherS3Path, 'utf8')).currentState, 'S3b_IMPL_WORKFLOW');

    // If main.json exists with DONE and a new S7 run exists, fallback still resolves the S7 run
    const mainPath = path.join(tmpRepo, '.ship', 'runs', 'main.json');
    const barPath = path.join(tmpRepo, '.ship', 'runs', 'feat_bar.json');
    seedRun(stateMod, mainPath, tmpRepo, 'Old main run', 'DONE');
    seedRun(stateMod, barPath, tmpRepo, 'Feature bar', 'S7_POST_DEPLOY_VERIFY');

    const barStatus = await runStateCli(['status'], { cwd: tmpRepo });
    assert.equal(barStatus.ok, true);
    const barStatusJson = JSON.parse(barStatus.stdout);
    assert.equal(barStatusJson.active, true);
    assert.equal(barStatusJson.state?.goal, 'Feature bar');
    assert.equal(barStatusJson.state?.currentState, 'S7_POST_DEPLOY_VERIFY');

    // If main.json is active (non-DONE), fallback must NOT override main.json
    seedRun(stateMod, mainPath, tmpRepo, 'Active main run', 'S2_CONTRACT_LOCK');
    const mainStatus = await runStateCli(['status'], { cwd: tmpRepo });
    assert.equal(mainStatus.ok, true);
    const mainStatusJson = JSON.parse(mainStatus.stdout);
    assert.equal(mainStatusJson.active, true);
    assert.equal(mainStatusJson.state?.goal, 'Active main run');
    assert.equal(mainStatusJson.state?.currentState, 'S2_CONTRACT_LOCK');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('[AC-3] state.mjs fails with ambiguity error on multiple post-merge runs without mutating files and succeeds with --branch / --state', async () => {
  const stateMod = await importRepoEsm('.agents/skills/ship/scripts/state.mjs');
  const tmpRepo = await setupTempShipRepo('kucode-ac3-ambig-', 'main');

  try {
    const featAPath = path.join(tmpRepo, '.ship', 'runs', 'feat_a.json');
    const featBPath = path.join(tmpRepo, '.ship', 'runs', 'feat_b.json');
    seedRun(stateMod, featAPath, tmpRepo, 'Feature A', 'S6_AUTO_MERGE_AND_DEPLOY');
    seedRun(stateMod, featBPath, tmpRepo, 'Feature B', 'S7_POST_DEPLOY_VERIFY');

    const beforeA = fs.readFileSync(featAPath, 'utf8');
    const beforeB = fs.readFileSync(featBPath, 'utf8');

    const ambigStatus = await runStateCli(['status'], { cwd: tmpRepo });
    assert.equal(ambigStatus.ok, false, 'Expected status to fail when multiple post-merge runs exist');
    assert.notEqual(ambigStatus.code, 0);
    const ambigMsg = `${ambigStatus.stdout}\n${ambigStatus.stderr}`;
    assert.match(ambigMsg, /ambiguous|multiple/i);
    assert.match(ambigMsg, /--state/);
    assert.match(ambigMsg, /--branch/);
    assert.equal(fs.readFileSync(featAPath, 'utf8'), beforeA);
    assert.equal(fs.readFileSync(featBPath, 'utf8'), beforeB);

    const ambigTransition = await runStateCli(['transition', 'S7_POST_DEPLOY_VERIFY'], { cwd: tmpRepo });
    assert.equal(ambigTransition.ok, false);
    assert.notEqual(ambigTransition.code, 0);
    assert.equal(fs.readFileSync(featAPath, 'utf8'), beforeA);
    assert.equal(fs.readFileSync(featBPath, 'utf8'), beforeB);

    // Explicit --branch and --state disambiguation (both space and = forms)
    const byBranch = await runStateCli(['status', '--branch', 'feat/a'], { cwd: tmpRepo });
    assert.equal(byBranch.ok, true, `status --branch failed: ${byBranch.stderr}`);
    const byBranchJson = JSON.parse(byBranch.stdout);
    assert.equal(byBranchJson.active, true);
    assert.equal(byBranchJson.state?.goal, 'Feature A');
    assert.equal(byBranchJson.state?.currentState, 'S6_AUTO_MERGE_AND_DEPLOY');

    const byState = await runStateCli(['status', '--state', '.ship/runs/feat_b.json'], { cwd: tmpRepo });
    assert.equal(byState.ok, true, `status --state failed: ${byState.stderr}`);
    const byStateJson = JSON.parse(byState.stdout);
    assert.equal(byStateJson.active, true);
    assert.equal(byStateJson.state?.goal, 'Feature B');
    assert.equal(byStateJson.state?.currentState, 'S7_POST_DEPLOY_VERIFY');

    const byBranchEq = await runStateCli(['status', '--branch=feat/a'], { cwd: tmpRepo });
    assert.equal(byBranchEq.ok, true);
    const byBranchEqJson = JSON.parse(byBranchEq.stdout);
    assert.equal(byBranchEqJson.active, true);
    assert.equal(byBranchEqJson.state?.goal, 'Feature A');

    const byStateEq = await runStateCli(['status', '--state=.ship/runs/feat_b.json'], { cwd: tmpRepo });
    assert.equal(byStateEq.ok, true);
    const byStateEqJson = JSON.parse(byStateEq.stdout);
    assert.equal(byStateEqJson.active, true);
    assert.equal(byStateEqJson.state?.goal, 'Feature B');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('[AC-3] state.mjs init never falls back to post-merge runs, strips global flags for escalate/resume/transition, and errors on missing flag values', async () => {
  const stateMod = await importRepoEsm('.agents/skills/ship/scripts/state.mjs');
  const tmpRepo = await setupTempShipRepo('kucode-ac3-flags-', 'main');

  try {
    // 1) init must NEVER fall back to an existing S6 run
    const s6Path = path.join(tmpRepo, '.ship', 'runs', 'feat_foo.json');
    seedRun(stateMod, s6Path, tmpRepo, 'Feature foo', 'S6_AUTO_MERGE_AND_DEPLOY');
    const s6Before = fs.readFileSync(s6Path, 'utf8');

    const initRes = await runStateCli(['init', 'new goal'], { cwd: tmpRepo });
    assert.equal(initRes.ok, true, `init failed: ${initRes.stderr || initRes.stdout}`);
    const mainPath = path.join(tmpRepo, '.ship', 'runs', 'main.json');
    assert.equal(fs.existsSync(mainPath), true, 'init on main must write .ship/runs/main.json');
    const mainRun = JSON.parse(fs.readFileSync(mainPath, 'utf8'));
    assert.equal(mainRun.goal, 'new goal');
    assert.equal(mainRun.currentState, 'S0_RECON');
    assert.equal(fs.readFileSync(s6Path, 'utf8'), s6Before, 'init must not overwrite existing S6 run');

    // 2) Global flags stripped cleanly across escalate, resume, and transition (before & after positional args)
    const featXPath = path.join(tmpRepo, '.ship', 'runs', 'feat_x.json');
    seedRun(stateMod, featXPath, tmpRepo, 'Feature X', 'S5_PR_CI_HEAL_LOOP');

    const escRes = await runStateCli(['escalate', '--branch', 'feat/x', 'blocked reason'], { cwd: tmpRepo });
    assert.equal(escRes.ok, true, `escalate --branch failed: ${escRes.stderr || escRes.stdout}`);
    const escOut = JSON.parse(escRes.stdout);
    assert.equal(escOut.escalationReason, 'blocked reason');
    assert.equal(JSON.parse(fs.readFileSync(featXPath, 'utf8')).escalationReason, 'blocked reason');

    const resumeRes = await runStateCli(['resume', '--branch', 'feat/x', 'S5_PR_CI_HEAL_LOOP'], { cwd: tmpRepo });
    assert.equal(resumeRes.ok, true, `resume --branch failed: ${resumeRes.stderr || resumeRes.stdout}`);
    const resumeOut = JSON.parse(resumeRes.stdout);
    assert.equal(resumeOut.currentState, 'S5_PR_CI_HEAL_LOOP');
    assert.equal(resumeOut.escalationReason, null);

    // Flag after positional argument with --state=...
    const escAfter = await runStateCli(['escalate', 'second reason', '--state=.ship/runs/feat_x.json'], { cwd: tmpRepo });
    assert.equal(escAfter.ok, true, `escalate with trailing --state= failed: ${escAfter.stderr || escAfter.stdout}`);
    assert.equal(JSON.parse(escAfter.stdout).escalationReason, 'second reason');

    // transition with trailing --branch
    const featYPath = path.join(tmpRepo, '.ship', 'runs', 'feat_y.json');
    seedRun(stateMod, featYPath, tmpRepo, 'Feature Y', 'S6_AUTO_MERGE_AND_DEPLOY');
    const trRes = await runStateCli(['transition', 'S7_POST_DEPLOY_VERIFY', '--branch', 'feat/y'], { cwd: tmpRepo });
    assert.equal(trRes.ok, true, `transition with trailing --branch failed: ${trRes.stderr || trRes.stdout}`);
    assert.equal(JSON.parse(trRes.stdout).currentState, 'S7_POST_DEPLOY_VERIFY');

    // 3) Missing flag values must fail non-zero
    for (const badArgs of [
      ['status', '--state'],
      ['status', '--branch'],
      ['status', '--state='],
      ['status', '--branch='],
    ]) {
      const badRes = await runStateCli(badArgs, { cwd: tmpRepo });
      assert.equal(badRes.ok, false, `Expected non-zero exit for ${badArgs.join(' ')}`);
      assert.notEqual(badRes.code, 0);
    }
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AC-4: .agents/skills/ship/SKILL.md documentation
// ---------------------------------------------------------------------------
test('[AC-4] .agents/skills/ship/SKILL.md documents resolve_conflicts in S5 and post-merge state lookup (--state/--branch) in S6-S8', () => {
  const skillMd = fs.readFileSync(path.join(REPO_ROOT, '.agents', 'skills', 'ship', 'SKILL.md'), 'utf8');

  assert.match(skillMd, /S5_PR_CI_HEAL_LOOP/);
  assert.match(skillMd, /S5_PR_CI_HEAL_LOOP[\s\S]*resolve_conflicts/);
  assert.match(skillMd, /resolve_conflicts[\s\S]{0,600}(?:conflict|rebase|merge)/i);

  assert.match(skillMd, /S6_AUTO_MERGE_AND_DEPLOY/);
  assert.match(skillMd, /S7_POST_DEPLOY_VERIFY/);
  assert.match(skillMd, /S8_HARNESS_LEARN/);
  assert.match(skillMd, /--state/);
  assert.match(skillMd, /--branch/);
  assert.match(
    skillMd,
    /S6_AUTO_MERGE_AND_DEPLOY[\s\S]*(?:post[- ]merge|defaultBranch|\bmain\b)[\s\S]*(?:--state|--branch)|S6_AUTO_MERGE_AND_DEPLOY[\s\S]*(?:--state|--branch)[\s\S]*(?:post[- ]merge|defaultBranch|\bmain\b)/i,
  );
});
