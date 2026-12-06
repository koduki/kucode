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

