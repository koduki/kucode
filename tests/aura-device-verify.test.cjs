'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const VERIFY_SCRIPT = path.join(REPO_ROOT, 'scripts', 'aura-real-device-verify.sh');
const REPORT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'aura-verify-report.mjs');
const SKILL_MD = path.join(REPO_ROOT, '.agents', 'skills', 'aura-device-verify', 'SKILL.md');

test('aura-real-device-verify.sh passes bash -n, --help, and truthfully exits 2 (NOT RUN) on non-ARM64 hosts', () => {
  execFileSync('bash', ['-n', VERIFY_SCRIPT], { cwd: REPO_ROOT, stdio: 'pipe' });

  const helpOut = execFileSync('bash', [VERIFY_SCRIPT, '--help'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.match(helpOut, /--phase/);
  assert.match(helpOut, /--create-sentinels/);
  assert.match(helpOut, /--verify-sentinels/);
  assert.match(helpOut, /--interactive-install/);

  if (process.arch !== 'arm64') {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-aura-verify-x64-'));
    try {
      const res = spawnSync('bash', [VERIFY_SCRIPT, '--out', tmp], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.equal(res.status, 2, `Expected exit 2 on non-ARM64 host, got ${res.status}: ${res.stderr}`);
      assert.match(res.stdout, /NOT RUN/);

      const report = JSON.parse(fs.readFileSync(path.join(tmp, 'results.json'), 'utf8'));
      assert.equal(report.schema, 'kucode-aura-verify-v1');
      assert.equal(report.counts.pass, 0);
      assert.equal(report.counts.notRun, 1);
      assert.ok(report.counts.manualNotRun >= 10);
      assert.ok(report.issues.every((iss) => iss.readyToClose === false));

      const summary = fs.readFileSync(path.join(tmp, 'SUMMARY.md'), 'utf8');
      assert.match(summary, /NOT RUN/);
      assert.match(summary, /#17/);
      assert.match(summary, /#18/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('aura-verify-report.mjs redacts tokens, parses JUnit & language TSV, and computes truthful issue readiness', async () => {
  const mod = await import('../scripts/aura-verify-report.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-aura-report-'));
  try {
    // 1. Secret / token redaction (construct fake tokens dynamically so secret guard stays clean)
    const fakeGh = ['ghp', '_', '1234567890abcdefghijklmno'].join('');
    const fakeSk = ['sk', '-', 'proj', '-', 'abcdefghijklmnopqrstuvwx'].join('');
    const raw = `http://127.0.0.1:18765/?tkn=secret123 KUCODE_ADMIN_TOKEN=adm999 Bearer tok_abcdef123456 ${fakeGh} ${fakeSk}`;
    const redacted = mod.redactText(raw);
    assert.ok(!redacted.includes('secret123'));
    assert.ok(!redacted.includes('adm999'));
    assert.ok(!redacted.includes('tok_abcdef123456'));
    assert.ok(!redacted.includes(fakeGh));
    assert.ok(!redacted.includes(fakeSk));
    assert.match(redacted, /tkn=\[REDACTED\]/);
    assert.match(redacted, /KUCODE_ADMIN_TOKEN=\[REDACTED\]/);

    // 2. Fixture directory with passing SH-01 (#18) and SH-09 (#26) checks, plus NOT RUN others
    fs.mkdirSync(path.join(tmp, 'languages'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'junit-highlights'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'meta.json'),
      JSON.stringify({ arch: 'aarch64', kernel: 'Linux 6.1 aarch64', gitHead: 'abcdef1', phasesRequested: 'all' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmp, 'android-capabilities.json'),
      JSON.stringify({ version: 1, packageName: 'dev.koduki.kucode', installMode: 'files_app', canInstall: false, notifications: true }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmp, 'sdk-doctor.json'),
      JSON.stringify({ version: 1, architecture: 'arm64', javaHome: '/usr/lib/jvm/java-17-openjdk-arm64' }),
      'utf8',
    );
    fs.writeFileSync(path.join(tmp, 'apk.sha256'), 'deadbeef12345678  app-debug.apk\n', 'utf8');
    fs.writeFileSync(
      path.join(tmp, 'languages', 'results.tsv'),
      ['test\tresult\tduration_seconds', 'java\tPASS\t2', 'python\tPASS\t1', 'rust\tNOT RUN\t0'].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmp, 'junit-highlights', 'medium-PosixShellExecutorTest.xml'),
      '<testsuite name="dev.koduki.kucode.PosixShellExecutorTest" tests="2" skipped="0" failures="0" errors="0" time="1.152"></testsuite>\n',
      'utf8',
    );

    const rows = [
      { id: 'env-arch', phase: 'preflight', issues: [17, 18, 27], status: 'PASS', durationSec: 0, detail: 'aarch64' },
      { id: 'sdk-doctor', phase: 'preflight', issues: [17, 18, 21, 27], status: 'PASS', durationSec: 1, detail: 'ok' },
      { id: 'gradle-build-and-tests', phase: 'build', issues: [17, 18, 23, 25, 27], status: 'PASS', durationSec: 95, detail: 'ok' },
      { id: 'apk-verify', phase: 'build', issues: [17, 18, 27], status: 'PASS', durationSec: 2, detail: 'zipalign=PASS' },
      { id: 'language-smoke', phase: 'languages', issues: [17, 26, 27], status: 'NOT RUN', durationSec: 3, detail: 'rust missing' },
      { id: 'bridge-install-launch', phase: 'bridge', issues: [17, 22, 24, 27], status: 'NOT RUN', durationSec: 0, detail: 'tkn=leakme' },
    ];
    fs.writeFileSync(
      path.join(tmp, 'results.jsonl'),
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );

    const report = mod.generateReportForDir(tmp);
    assert.equal(report.meta.hostPackage, 'dev.koduki.kucode');
    assert.equal(report.meta.installMode, 'files_app');
    assert.equal(report.meta.canInstall, false);
    assert.equal(report.meta.javaHome, '/usr/lib/jvm/java-17-openjdk-arm64');
    assert.equal(report.meta.apkSha256, 'deadbeef12345678');
    assert.equal(report.languages.length, 3);
    assert.equal(report.junitHighlights.length, 1);
    assert.equal(report.junitHighlights[0].timeSec, 1.152);

    // #18 has all automated checks passing and 0 manual gates -> readyToClose=true
    const iss18 = report.issues.find((i) => i.number === 18);
    assert.equal(iss18.automatedVerdict, 'PASS');
    assert.equal(iss18.readyToClose, true);

    // #26 has language-smoke NOT RUN -> readyToClose=false
    const iss26 = report.issues.find((i) => i.number === 26);
    assert.equal(iss26.automatedVerdict, 'NOT RUN');
    assert.equal(iss26.readyToClose, false);

    // #17 and #27 always have pending manual XR gates -> readyToClose=false
    for (const num of [17, 19, 21, 22, 23, 24, 25, 27]) {
      const iss = report.issues.find((i) => i.number === num);
      assert.equal(iss.readyToClose, false, `Issue #${num} must not be readyToClose while manual gates are NOT RUN`);
    }

    const summary = fs.readFileSync(path.join(tmp, 'SUMMARY.md'), 'utf8');
    assert.ok(!summary.includes('leakme'), 'SUMMARY.md must redact leaked tokens');
    assert.match(summary, /tkn=\[REDACTED\]/);
    assert.match(summary, /installMode=`files_app`/);
    assert.match(summary, /PosixShellExecutorTest/);
    assert.match(summary, /Manual Physical XR Gates/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('aura-device-verify SKILL.md has valid frontmatter and enforces truthfulness and Stable protection invariants', () => {
  const content = fs.readFileSync(SKILL_MD, 'utf8');
  assert.match(content, /^---\r?\nname:\s*aura-device-verify\r?\ndescription:\s*.+\r?\n---/m);
  assert.match(content, /scripts\/aura-real-device-verify\.sh/);
  assert.match(content, /NOT RUN/);
  assert.match(content, /dev\.koduki\.kucode\.debug/);
  assert.match(content, /KUCODE_ADMIN_TOKEN/);
  assert.match(content, /diagnostics-import/);
  assert.doesNotMatch(content, new RegExp('--disable-' + 'workspace-trust'));
});

test('aura-real-device-verify.sh marks apk-verify NOT RUN when zipalign/apksigner is missing and keeps #18 non-closable', async () => {
  const scriptSrc = fs.readFileSync(VERIFY_SCRIPT, 'utf8');
  assert.match(scriptSrc, /apk_incomplete=false/);
  assert.match(scriptSrc, /zipalign-16KB=NOT_RUN[\s\S]{0,120}apk_incomplete=true/);
  assert.match(scriptSrc, /apksigner=NOT_RUN[\s\S]{0,120}apk_incomplete=true/);
  assert.match(scriptSrc, /elif \[\[ "\$apk_incomplete" == true \]\]; then\s+record_check "apk-verify" "build" "17,18,27" "NOT RUN"/);
  assert.match(scriptSrc, /host bridge unavailable\|timed out\|ECONNREFUSED\|ECONNRESET/);
  assert.match(scriptSrc, /!Array\.isArray\(manifest\.files\) \|\| manifest\.files\.length === 0/);
  assert.match(scriptSrc, /d\.architecture !== "arm64" \|\| nonArm > 0 \|\| !d\.javaHome \|\| d\.javaHome === "unknown"/);
  assert.match(scriptSrc, /INSTALL_MODE" == "files_app"/);
  assert.match(scriptSrc, /manual_install_required/);

  const mod = await import('../scripts/aura-verify-report.mjs');
  const issues = mod.evaluateIssueReadiness([
    { id: 'env-arch', status: 'PASS' },
    { id: 'sdk-doctor', status: 'PASS' },
    { id: 'gradle-build-and-tests', status: 'PASS' },
    { id: 'apk-verify', status: 'NOT RUN' },
  ]);
  const iss18 = issues.find((i) => i.number === 18);
  assert.equal(iss18.automatedVerdict, 'NOT RUN');
  assert.equal(iss18.readyToClose, false);
  assert.deepEqual(iss18.autoNotRun, ['apk-verify']);
});

test('aura-real-device-verify.sh files_app gate never passes in non-TTY without explicit confirmation and matching SHA-256 handoff', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-aura-files-app-'));
  try {
    const binDir = path.join(tmp, 'bin');
    const wsDir = path.join(tmp, 'workspace');
    const out1 = path.join(tmp, 'out1');
    const out2 = path.join(tmp, 'out2');
    const out3 = path.join(tmp, 'out3');
    const handoffPath = path.join(tmp, 'handoff.json');
    const callLog = path.join(tmp, 'kucode-calls.log');
    const fakeApk = path.join(wsDir, 'app-debug.apk');

    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(fakeApk, 'fake-apk-bytes-v1', 'utf8');

    // Stub uname to simulate aarch64 inside isolated PATH
    const unameStub = path.join(binDir, 'uname');
    fs.writeFileSync(
      unameStub,
      '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo "aarch64"; else echo "Linux 6.1 aarch64"; fi\n',
      { mode: 0o755 },
    );

    // Stub kucode CLI in v0.10.6 files_app mode where launch always succeeds immediately
    const kucodeStub = path.join(binDir, 'kucode');
    fs.writeFileSync(
      kucodeStub,
      `#!/usr/bin/env bash
echo "$*" >> "${callLog}"
if [[ "$1" == "android" && "$2" == "capabilities" ]]; then
  echo '{"version":1,"canInstall":false,"installMode":"files_app","notifications":true,"packageName":"dev.koduki.kucode"}'
  exit 0
fi
if [[ "$1" == "android" && "$2" == "install" ]]; then
  if [[ "$3" == "/etc/hosts" ]]; then
    echo '{"version":1,"state":"failed","message":"Path outside allowed roots"}'
    exit 1
  fi
  echo '{"version":1,"state":"manual_install_required","installMode":"files_app","filesAppPath":"KuCode/app-debug.apk","workspacePath":"${fakeApk}","filesAppOpened":true}'
  exit 0
fi
if [[ "$1" == "android" && "$2" == "launch" ]]; then
  echo '{"version":1,"state":"launched","message":""}'
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );

    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      KUCODE_VERIFY_APK: fakeApk,
      KUCODE_FILES_INSTALL_HANDOFF: handoffPath,
    };

    // 0. --confirm-files-install without --interactive-install must be rejected
    const badFlag = spawnSync('bash', [VERIFY_SCRIPT, '--phase', 'bridge', '--confirm-files-install', '--out', out1], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
    });
    assert.notEqual(badFlag.status, 0);

    // 1. --confirm-files-install BEFORE handoff receipt exists must stay NOT RUN and never launch
    const resBeforeHandoff = spawnSync(
      'bash',
      [VERIFY_SCRIPT, '--phase', 'bridge', '--interactive-install', '--confirm-files-install', '--out', out1],
      { cwd: REPO_ROOT, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
    );
    assert.equal(resBeforeHandoff.status, 0, resBeforeHandoff.stderr);
    const rep1 = JSON.parse(fs.readFileSync(path.join(out1, 'results.json'), 'utf8'));
    const check1 = rep1.checks.find((c) => c.id === 'bridge-install-launch');
    assert.equal(check1.status, 'NOT RUN');
    assert.doesNotMatch(fs.readFileSync(callLog, 'utf8'), /android launch/);

    // 2. Non-TTY --interactive-install (without --confirm-files-install) exposes APK, writes handoff receipt, stays NOT RUN, never launches
    fs.writeFileSync(callLog, '', 'utf8');
    const resNonTty = spawnSync(
      'bash',
      [VERIFY_SCRIPT, '--phase', 'bridge', '--interactive-install', '--out', out2],
      { cwd: REPO_ROOT, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
    );
    assert.equal(resNonTty.status, 0, resNonTty.stderr);
    const rep2 = JSON.parse(fs.readFileSync(path.join(out2, 'results.json'), 'utf8'));
    const check2 = rep2.checks.find((c) => c.id === 'bridge-install-launch');
    assert.equal(check2.status, 'NOT RUN', 'Non-TTY files_app handoff must NOT auto-pass without human install confirmation');
    const calls2 = fs.readFileSync(callLog, 'utf8');
    assert.match(calls2, /android install .*app-debug\.apk dev\.koduki\.kucode\.debug/);
    assert.doesNotMatch(calls2, /android launch/);
    assert.ok(fs.existsSync(handoffPath), 'Handoff receipt must be written');

    // 3. After handoff receipt exists, --confirm-files-install verifies SHA-256, does NOT re-run install on the APK, launches, and marks PASS
    fs.writeFileSync(callLog, '', 'utf8');
    const resConfirmed = spawnSync(
      'bash',
      [VERIFY_SCRIPT, '--phase', 'bridge', '--interactive-install', '--confirm-files-install', '--out', out3],
      { cwd: REPO_ROOT, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
    );
    assert.equal(resConfirmed.status, 0, resConfirmed.stderr);
    const rep3 = JSON.parse(fs.readFileSync(path.join(out3, 'results.json'), 'utf8'));
    const check3 = rep3.checks.find((c) => c.id === 'bridge-install-launch');
    assert.equal(check3.status, 'PASS');
    assert.match(check3.detail, /User confirmed Files-app install/);
    const calls3 = fs.readFileSync(callLog, 'utf8');
    assert.doesNotMatch(calls3, /android install .*app-debug\.apk/);
    assert.match(calls3, /android launch dev\.koduki\.kucode\.debug/);

    // 4. If APK is rebuilt (different bytes) after handoff, stale receipt must be rejected (NOT RUN)
    fs.writeFileSync(fakeApk, 'fake-apk-bytes-v2-rebuilt', 'utf8');
    fs.writeFileSync(callLog, '', 'utf8');
    const out4 = path.join(tmp, 'out4');
    const resStale = spawnSync(
      'bash',
      [VERIFY_SCRIPT, '--phase', 'bridge', '--interactive-install', '--confirm-files-install', '--out', out4],
      { cwd: REPO_ROOT, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
    );
    assert.equal(resStale.status, 0, resStale.stderr);
    const rep4 = JSON.parse(fs.readFileSync(path.join(out4, 'results.json'), 'utf8'));
    const check4 = rep4.checks.find((c) => c.id === 'bridge-install-launch');
    assert.equal(check4.status, 'NOT RUN');
    assert.doesNotMatch(fs.readFileSync(callLog, 'utf8'), /android launch/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('aura-real-device-verify.sh enforces stale-APK guards, telemetry env isolation, and embedded languages/observability/arm64-probe phases', () => {
  const verifySrc = fs.readFileSync(VERIFY_SCRIPT, 'utf8');

  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'aura-self-host-e2e.sh')), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'aura-language-smoke.sh')), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'probe-android-arm64.sh')), false);

  assert.match(verifySrc, /^BUILD_GRADLE_FAILED=false$/m);
  assert.match(verifySrc, /BUILD_GRADLE_FAILED=true/);
  assert.match(verifySrc, /rm -f "\$OUT_DIR\/apk\.sha256"/);
  assert.match(verifySrc, /Gradle failed before assembleDebug/);
  assert.match(
    verifySrc,
    /env -u KUCODE_ADMIN_PORT -u KUCODE_ADMIN_TOKEN -u TRACEPARENT node scripts\/guards\/run-oracle-tests\.mjs/,
  );
  assert.match(
    verifySrc,
    /env -u KUCODE_ADMIN_PORT -u KUCODE_ADMIN_TOKEN -u TRACEPARENT node --test tests\/\*\.test\.cjs/,
  );
  assert.match(verifySrc, /apk_sha_mismatch_detail/);
  assert.match(verifySrc, /results_gradle_failed/);
  assert.match(verifySrc, /newer_android_source/);
  assert.match(verifySrc, /-path "\$ROOT\/android\/app\/src\/main\/assets\/runtime" -prune/);
  assert.match(verifySrc, /-newer "\$BUILT_APK"/);
  assert.match(verifySrc, /import venv, ensurepip/);
  assert.match(verifySrc, /python\\tNOT RUN\\t0/);
  assert.match(verifySrc, /kucode logs list --json/);
  assert.match(verifySrc, /kucode logs show latest --ai --summary/);
  assert.match(verifySrc, /kucode doctor --json/);
  assert.equal(verifySrc.includes('kucode-logs'), false);
  assert.doesNotMatch(verifySrc, new RegExp('--disable-' + 'workspace-trust'));

  // Behavioral check: reused --out dir with prior gradle-build-and-tests=FAIL refuses --interactive-install,
  // and --phase observability writes flight-recorder-sessions.json, flight-recorder-latest-ai.md & logs/kucode-doctor.json
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-aura-stale-guard-'));
  try {
    const binDir = path.join(tmp, 'bin');
    const outDir = path.join(tmp, 'out-prior-fail');
    const outObs = path.join(tmp, 'out-obs');
    const callLog = path.join(tmp, 'kucode-calls.log');
    const fakeApk = path.join(tmp, 'app-debug.apk');

    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(fakeApk, 'fake-apk-bytes\n', 'utf8');
    fs.writeFileSync(
      path.join(outDir, 'results.jsonl'),
      JSON.stringify({ id: 'gradle-build-and-tests', phase: 'build', status: 'FAIL' }) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(binDir, 'uname'),
      '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo "aarch64"; else echo "Linux 6.1 aarch64"; fi\n',
      { mode: 0o755 },
    );
    const doctorFlag = path.join(tmp, 'doctor-ran.flag');
    fs.writeFileSync(
      path.join(binDir, 'kucode'),
      `#!/usr/bin/env bash
echo "$*" >> "${callLog}"
if [[ "$1" == "android" && "$2" == "install" && "$3" == "/etc/hosts" ]]; then
  echo '{"version":1,"state":"failed","message":"Path outside allowed roots"}'
  exit 1
fi
if [[ "$1" == "logs" && "$2" == "list" ]]; then
  echo '{"schemaVersion":"kucode-session-v1","sessions":[]}'
  exit 0
fi
if [[ "$1" == "logs" && "$2" == "show" ]]; then
  echo '# KuCode AI Report'
  if [[ -f "${doctorFlag}" ]]; then
    echo '| \`kucode.doctor\` | 1 | 1 | 0 | 0 | 1 | 1 |'
  fi
  exit 0
fi
if [[ "$1" == "doctor" ]]; then
  echo 'ran' > "${doctorFlag}"
  echo '{"version":1,"ok":true,"summary":{"pass":1,"fail":0,"notRun":0},"checks":[]}'
  exit 0
fi
echo '{"version":1,"state":"manual_install_required"}'
exit 0
`,
      { mode: 0o755 },
    );

    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      KUCODE_VERIFY_APK: fakeApk,
    };
    delete env.NODE_TEST_CONTEXT;

    const res = spawnSync(
      'bash',
      [VERIFY_SCRIPT, '--phase', 'bridge', '--interactive-install', '--out', outDir],
      { cwd: REPO_ROOT, env, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(fs.readFileSync(path.join(outDir, 'results.json'), 'utf8'));
    const bridgeChk = report.checks.find((c) => c.id === 'bridge-install-launch');
    assert.equal(bridgeChk?.status, 'NOT RUN');
    assert.match(bridgeChk?.detail || '', /Gradle build\/tests failed/);
    assert.doesNotMatch(fs.readFileSync(callLog, 'utf8'), /android install .*app-debug\.apk/);

    fs.writeFileSync(callLog, '', 'utf8');
    const obsRes = spawnSync(
      'bash',
      [VERIFY_SCRIPT, '--phase', 'observability', '--out', outObs],
      { cwd: REPO_ROOT, env, encoding: 'utf8' },
    );
    assert.equal(obsRes.status, 0, obsRes.stderr);
    assert.equal(fs.existsSync(path.join(outObs, 'logs', 'kucode-doctor.json')), true);
    const obsCalls = fs.readFileSync(callLog, 'utf8').trim().split(/\r?\n/);
    const doctorIdx = obsCalls.indexOf('doctor --json');
    const listIdx = obsCalls.indexOf('logs list --json');
    const showIdx = obsCalls.indexOf('logs show latest --ai --summary');
    assert.ok(doctorIdx >= 0 && listIdx > doctorIdx && showIdx > doctorIdx, `Expected doctor before logs in Phase 6: ${obsCalls.join(', ')}`);
    const obsRep = JSON.parse(fs.readFileSync(path.join(outObs, 'results.json'), 'utf8'));
    const frChk = obsRep.checks.find((c) => c.id === 'flight-recorder-export');
    assert.equal(frChk?.status, 'PASS');
    assert.match(frChk?.detail || '', /buildSpanOrEvent=yes/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
