'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileRel(rootDir, rel, content) {
  const full = path.join(rootDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function copyOssRequiredFiles(rootDir) {
  for (const rel of ['LICENSE', 'THIRD_PARTY_NOTICES.md', path.join('LICENSES', 'MIT-OpenVSCode.txt')]) {
    const src = path.join(REPO_ROOT, rel);
    if (fs.existsSync(src)) {
      const dst = path.join(rootDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
}

async function loadRunGuards() {
  const modUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'guards', 'run-all-guards.mjs')).href;
  const mod = await import(modUrl);
  return mod.runGuards;
}

function sha256File(absPath) {
  return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}

// ---------------------------------------------------------------------------
// AC-1: KuCode Overlay Guards (scripts/guards/repo-guards.mjs)
// ---------------------------------------------------------------------------

test('[AC-1] no-android-unsupported-process-handle flags ProcessHandle in Android main Kotlin and ignores comments, string literals, test sources, and safe /proc code', async () => {
  const runGuards = await loadRunGuards();
  const tmpBad = makeTempDir('kucode-oracle-ac1-ph-bad-');
  const tmpSafe = makeTempDir('kucode-oracle-ac1-ph-safe-');

  try {
    copyOssRequiredFiles(tmpBad);
    writeFileRel(
      tmpBad,
      'android/app/src/main/java/dev/koduki/kucode/Foo.kt',
      [
        'package dev.koduki.kucode',
        '',
        'import java.lang.ProcessHandle',
        '',
        'class Foo {',
        '    fun currentPid(): Long = ProcessHandle.current().pid()',
        '}',
        '',
      ].join('\n'),
    );

    const badReport = runGuards(tmpBad, { changedOnly: false });
    assert.equal(badReport.passed, false);
    const hits = badReport.violations.filter((v) => v.ruleId === 'no-android-unsupported-process-handle');
    assert.ok(hits.length >= 2, `Expected >=2 ProcessHandle violations (import + call), got ${JSON.stringify(hits)}`);
    assert.ok(hits.some((v) => v.line === 3), `Expected line 3 import violation, got ${JSON.stringify(hits)}`);
    assert.ok(hits.some((v) => v.line === 6), `Expected line 6 call violation, got ${JSON.stringify(hits)}`);
    for (const v of hits) {
      assert.equal(v.file, 'android/app/src/main/java/dev/koduki/kucode/Foo.kt');
      assert.ok(typeof v.remediation === 'string' && v.remediation.trim().length > 10, `Expected non-empty remediation: ${JSON.stringify(v)}`);
      assert.match(v.remediation, /ProcessHandle|Android|\/proc/i);
    }

    copyOssRequiredFiles(tmpSafe);
    writeFileRel(
      tmpSafe,
      'android/app/src/main/java/dev/koduki/kucode/SafeProcessHelper.kt',
      [
        'package dev.koduki.kucode',
        '',
        'import java.io.File',
        '',
        '// ProcessHandle.current() is unavailable on Android API 34-36',
        '/*',
        ' * Multiline block comment mentioning ProcessHandle',
        ' * java.lang.ProcessHandle',
        ' */',
        'class SafeProcessHelper {',
        '    val url = "https://example.com/*not-comment*/" // ProcessHandle comment after string',
        '    val inlineComment = 1 /* ProcessHandle */ + 2',
        '    val message = "ProcessHandle"',
        '    val rawDoc = """ProcessHandle"""',
        '',
        '    fun readStat(pid: Long): String? {',
        '        val stat = File("/proc/$pid/stat")',
        '        return if (stat.exists()) stat.readText() else null',
        '    }',
        '}',
        '',
      ].join('\n'),
    );
    // Unit test source under src/test should NOT be flagged by production ^android/app/src/main/.+\.kt$ rule
    writeFileRel(
      tmpSafe,
      'android/app/src/test/java/dev/koduki/kucode/HostTestHelper.kt',
      [
        'package dev.koduki.kucode',
        '',
        'class HostTestHelper {',
        '    fun pid(): Long = ProcessHandle.current().pid()',
        '}',
        '',
      ].join('\n'),
    );

    const safeReport = runGuards(tmpSafe, { changedOnly: false });
    const safeHits = safeReport.violations.filter((v) => v.ruleId === 'no-android-unsupported-process-handle');
    assert.equal(safeHits.length, 0, `Expected 0 ProcessHandle violations on safe Kotlin, got ${JSON.stringify(safeHits)}`);
    assert.equal(safeReport.passed, true, `Expected clean guard report on safe Kotlin, got ${JSON.stringify(safeReport.violations)}`);
  } finally {
    fs.rmSync(tmpBad, { recursive: true, force: true });
    fs.rmSync(tmpSafe, { recursive: true, force: true });
  }
});

test('[AC-1] no-hardcoded-exact-oracle-version flags hardcoded release versions/versionCodes and allows dynamic assertions and comments', async () => {
  const runGuards = await loadRunGuards();
  const tmpBad = makeTempDir('kucode-oracle-ac1-ver-bad-');
  const tmpSafe = makeTempDir('kucode-oracle-ac1-ver-safe-');

  try {
    // Construct all negative fixture strings dynamically so this oracle file never contains banned exact-release patterns.
    const semverPlain = ['0', '10', '4'].join('.');
    const semverEscaped = ['0', '10', '4'].join('\\.');

    const negativeFixtures = [
      {
        label: 'plain versionCode assignment',
        file: 'tests/oracle/sample-vc-plain.oracle.test.cjs',
        line: ['assert.ok(buildGradle.includes(', "'", 'versionCode', ' = ', '15', "'", '));'].join(''),
      },
      {
        label: 'regex versionCode assertion',
        file: 'tests/oracle/sample-vc-regex.oracle.test.cjs',
        line: ['assert.match(buildGradle, /\\b', 'versionCode', '\\s*=\\s*', '15', '\\b/);'].join(''),
      },
      {
        label: 'plain versionName assignment',
        file: 'tests/oracle/sample-vn-plain.oracle.test.cjs',
        line: ['assert.ok(buildGradle.includes(', "'", 'versionName', ' = "', semverPlain, '"', "'", '));'].join(''),
      },
      {
        label: 'regex versionName assertion',
        file: 'tests/oracle/sample-vn-regex.oracle.test.cjs',
        line: ['assert.match(buildGradle, /\\b', 'versionName', '\\s*=\\s*"', semverEscaped, '"\\b/);'].join(''),
      },
      {
        label: 'plain RUNTIME_VERSION assignment',
        file: 'tests/oracle/sample-rv-plain.oracle.test.cjs',
        line: ['assert.ok(script.includes(', "'", 'RUNTIME_VERSION', ' = "', semverPlain, '-debian12-openvscode-1.99.0"', "'", '));'].join(''),
      },
      {
        label: 'regex RUNTIME_VERSION assertion',
        file: 'tests/oracle/sample-rv-regex.oracle.test.cjs',
        line: ['assert.match(script, /', 'RUNTIME_VERSION', '\\s*=\\s*"', semverEscaped, '-debian12-openvscode-/);'].join(''),
      },
      {
        label: 'assert.equal(toolsPkg.version, exact)',
        file: 'tests/oracle/sample-pkg-equal.oracle.test.cjs',
        line: ['assert.equal(', 'toolsPkg', '.version, ', "'", semverPlain, "'", ');'].join(''),
      },
      {
        label: 'assert.strictEqual(manifest.version, exact)',
        file: 'tests/oracle/sample-manifest-strict.oracle.test.cjs',
        line: ['assert.strictEqual(', 'manifest', '.version, "', semverPlain, '");'].join(''),
      },
    ];

    copyOssRequiredFiles(tmpBad);
    for (const fx of negativeFixtures) {
      writeFileRel(
        tmpBad,
        fx.file,
        [
          "'use strict';",
          "const test = require('node:test');",
          "const assert = require('node:assert/strict');",
          "test('[AC-1] negative fixture', () => {",
          `  ${fx.line}`,
          '});',
          '',
        ].join('\n'),
      );
    }

    const badReport = runGuards(tmpBad, { changedOnly: false });
    assert.equal(badReport.passed, false);
    for (const fx of negativeFixtures) {
      const hits = badReport.violations.filter(
        (v) => v.ruleId === 'no-hardcoded-exact-oracle-version' && v.file === fx.file,
      );
      assert.ok(hits.length >= 1, `Expected no-hardcoded-exact-oracle-version violation for ${fx.label} (${fx.file})`);
      for (const hit of hits) {
        assert.ok(typeof hit.remediation === 'string' && hit.remediation.trim().length > 10, `Expected remediation for ${fx.label}`);
        assert.match(hit.remediation, /versionCode|versionName|>=|parity/i);
      }
    }

    copyOssRequiredFiles(tmpSafe);
    writeFileRel(
      tmpSafe,
      'tests/oracle/safe.oracle.test.cjs',
      [
        "'use strict';",
        "const test = require('node:test');",
        "const assert = require('node:assert/strict');",
        ['// ', 'versionCode', ' = ', '15', ' in comment must be ignored'].join(''),
        '/*',
        [' * ', 'versionName', ' = "', semverPlain, '" in block comment must be ignored'].join(''),
        [' * ', 'RUNTIME_VERSION', ' = "', semverPlain, '-debian12-openvscode-1.0.0"'].join(''),
        ' */',
        "test('[AC-1] dynamic forward-compatible version parity', () => {",
        "  const buildGradle = 'versionCode = 16\\nversionName = \"0.10.5\"';",
        '  const vcMatch = buildGradle.match(/\\bversionCode\\s*=\\s*(\\d+)\\b/);',
        '  const vnMatch = buildGradle.match(/\\bversionName\\s*=\\s*"(\\d+)\\.(\\d+)\\.(\\d+)"/);',
        '  assert.ok(vcMatch && Number(vcMatch[1]) >= 15);',
        '  assert.ok(vnMatch);',
        "  const versionName = `${vnMatch[1]}.${vnMatch[2]}.${vnMatch[3]}`;",
        '  const toolsPkg = { version: versionName };',
        '  assert.equal(toolsPkg.version, versionName);',
        '});',
        '',
      ].join('\n'),
    );
    // Non-oracle test files are out of scope for no-hardcoded-exact-oracle-version
    writeFileRel(
      tmpSafe,
      'tests/non-oracle-regular.test.cjs',
      [
        "'use strict';",
        "const test = require('node:test');",
        "const assert = require('node:assert/strict');",
        "test('regular unit test', () => {",
        "  const pkg = { version: ['0', '10', '4'].join('.') };",
        ['  assert.equal(', 'pkg', '.version, ', "'", semverPlain, "'", ');'].join(''),
        '});',
        '',
      ].join('\n'),
    );

    const safeReport = runGuards(tmpSafe, { changedOnly: false });
    const safeHits = safeReport.violations.filter((v) => v.ruleId === 'no-hardcoded-exact-oracle-version');
    assert.equal(safeHits.length, 0, `Expected 0 violations on safe oracle file, got ${JSON.stringify(safeHits)}`);
    assert.equal(safeReport.passed, true, `Expected clean report on safe oracle dir, got ${JSON.stringify(safeReport.violations)}`);
  } finally {
    fs.rmSync(tmpBad, { recursive: true, force: true });
    fs.rmSync(tmpSafe, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AC-2: KuCode Domain Rules (.agents/rules/)
// ---------------------------------------------------------------------------

test('[AC-2] .agents/rules/vscode-extensions-and-cli.md documents kucode sdk doctor cross-arch exit codes and ANDROID_HOME isolation', () => {
  const rulePath = path.join(REPO_ROOT, '.agents', 'rules', 'vscode-extensions-and-cli.md');
  assert.equal(fs.existsSync(rulePath), true, 'Missing .agents/rules/vscode-extensions-and-cli.md');
  const text = fs.readFileSync(rulePath, 'utf8');

  assert.ok(/kucode\s+sdk\s+doctor|sdk\s+doctor/i.test(text), 'Must document kucode sdk doctor');
  assert.ok(/arm64/i.test(text), 'Must document arm64 architecture semantics');
  assert.ok(/aarch64/i.test(text), 'Must document aarch64/script tool expectation on arm64');
  assert.ok(/x64|non-`?arm64/i.test(text), 'Must document non-arm64 (x64) host behavior');
  assert.ok(
    /process\.arch\s*===\s*['"]arm64['"]\s*\?\s*0\s*:\s*1|exit(?:\s+code)?[^.\n]*0[^.\n]*arm64/i.test(text),
    'Must document exit code 0 on arm64',
  );
  assert.ok(
    /process\.arch\s*===\s*['"]arm64['"]\s*\?\s*0\s*:\s*1|exit(?:\s+code)?[^.\n]*1/i.test(text),
    'Must document exit code 1 on non-arm64 hosts',
  );
  assert.ok(/ANDROID_HOME/.test(text), 'Must document ANDROID_HOME handling');
  assert.ok(/clear|unset|delete|isolat/i.test(text), 'Must advise clearing/unsetting ANDROID_HOME when isolating test SDKs');
});

test('[AC-2] .agents/rules/kotlin-android-host.md documents ProcessHandle prohibition and subprocess/PID-reuse/interrupt/3-stream hygiene', () => {
  const rulePath = path.join(REPO_ROOT, '.agents', 'rules', 'kotlin-android-host.md');
  assert.equal(fs.existsSync(rulePath), true, 'Missing .agents/rules/kotlin-android-host.md');
  const text = fs.readFileSync(rulePath, 'utf8');

  assert.ok(/java\.lang\.ProcessHandle|ProcessHandle/.test(text), 'Must prohibit java.lang.ProcessHandle');
  assert.ok(/!process\.isAlive/.test(text), 'Must require checking !process.isAlive before inspecting pid or /proc');
  assert.ok(/\/proc/.test(text), 'Must document /proc walk guard');
  assert.ok(/PID[- ]reuse|TOCTOU/i.test(text), 'Must document PID-reuse TOCTOU hazard');
  assert.ok(/Thread\.interrupted\(\)/.test(text), 'Must require preserving/restoring Thread.interrupted()');
  assert.ok(/outputStream/.test(text), 'Must require closing Process.outputStream');
  assert.ok(/inputStream/.test(text), 'Must require closing Process.inputStream');
  assert.ok(/errorStream/.test(text), 'Must require closing Process.errorStream');
  assert.ok(/destroyForcibly\(\)/.test(text), 'Must require destroyForcibly() on waitFor timeout');
});

// ---------------------------------------------------------------------------
// AC-3: Agent Overlays, Exact v0.2.1 Recomposition & karakuri.lock.json Sync
// ---------------------------------------------------------------------------

function extractFrontmatterTools(frontmatter) {
  const lines = frontmatter.split('\n');
  const collected = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^tools:\s*(.*)$/);
    if (!m) continue;
    if (m[1].trim()) {
      collected.push(m[1].trim());
    } else {
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\s+-/.test(lines[j])) {
          collected.push(lines[j].trim());
        } else if (/^\S/.test(lines[j])) {
          break;
        }
      }
    }
  }
  return collected.join(' ');
}

test('[AC-3] KuCode agent overlays record sdk doctor cross-arch, >= version parity, pure-JVM Kotlin rules, serial verification, and subprocess hygiene', () => {
  const overlayDir = path.join(REPO_ROOT, '.agents', 'agent-overlays');

  const oracleOverlay = fs.readFileSync(path.join(overlayDir, 'oracle-test-author.md'), 'utf8');
  assert.ok(/sdk\s+doctor/i.test(oracleOverlay), 'oracle-test-author overlay must document sdk doctor');
  assert.ok(/arm64/.test(oracleOverlay), 'oracle-test-author overlay must document arm64');
  assert.ok(/x64|non-`?arm64/i.test(oracleOverlay), 'oracle-test-author overlay must document non-arm64/x64');
  assert.ok(
    /process\.arch\s*===\s*['"]arm64['"]\s*\?\s*0\s*:\s*1|exit(?:\s+code)?[^.\n]*1/i.test(oracleOverlay),
    'oracle-test-author overlay must document cross-arch exit code assertion',
  );
  assert.ok(/ANDROID_HOME/.test(oracleOverlay), 'oracle-test-author overlay must document ANDROID_HOME unset/clear');
  assert.ok(/>=|minimum/i.test(oracleOverlay), 'oracle-test-author overlay must document >= / minimum bounds');
  assert.ok(/versionCode|versionName/i.test(oracleOverlay), 'oracle-test-author overlay must document versionCode/versionName parity');
  assert.ok(/parity|hardcod/i.test(oracleOverlay), 'oracle-test-author overlay must forbid hardcoded exact versions');
  assert.ok(/ProcessHandle/.test(oracleOverlay), 'oracle-test-author overlay must forbid ProcessHandle');
  assert.ok(/@Suppress|@SuppressLint/.test(oracleOverlay), 'oracle-test-author overlay must forbid new @Suppress/@SuppressLint');

  const verifierOverlay = fs.readFileSync(path.join(overlayDir, 'ship-verifier.md'), 'utf8');
  assert.ok(/serial|sequential/i.test(verifierOverlay), 'ship-verifier overlay must enforce strictly serial execution');
  assert.ok(
    /concurrent|parallel|CPU contention|flake/i.test(verifierOverlay),
    'ship-verifier overlay must forbid concurrent suite runs causing CPU contention flakes',
  );

  for (const name of ['ship-implementer', 'ship-reviewer']) {
    const text = fs.readFileSync(path.join(overlayDir, `${name}.md`), 'utf8');
    assert.ok(/!process\.isAlive/.test(text), `${name} overlay must mention !process.isAlive`);
    assert.ok(/\/proc/.test(text), `${name} overlay must mention /proc walk hygiene`);
    assert.ok(/startTimeTicks/.test(text), `${name} overlay must mention startTimeTicks PID-reuse check`);
    assert.ok(/Thread\.interrupted\(\)/.test(text), `${name} overlay must mention Thread.interrupted()`);
    assert.ok(/outputStream/.test(text), `${name} overlay must mention outputStream`);
    assert.ok(/inputStream/.test(text), `${name} overlay must mention inputStream`);
    assert.ok(/errorStream/.test(text), `${name} overlay must mention errorStream`);
    assert.ok(/destroyForcibly\(\)/.test(text), `${name} overlay must mention destroyForcibly()`);
    assert.ok(/ProcessHandle/.test(text), `${name} overlay must prohibit ProcessHandle`);
  }
});

test('[AC-3] .agents/agents/*.md match exact v0.2.1 karakuri recomposition, read-only frontmatter invariants, and .agents/karakuri.lock.json SHA-256 parity', async () => {
  const runGuards = await loadRunGuards();
  const lockPath = path.join(REPO_ROOT, '.agents', 'karakuri.lock.json');
  assert.equal(fs.existsSync(lockPath), true, 'Missing .agents/karakuri.lock.json');
  const lockData = JSON.parse(fs.readFileSync(lockPath, 'utf8'));

  assert.equal(lockData.harness, 'koduki/karakuri-harness');
  assert.equal(lockData.version, '0.2.1');
  assert.equal(lockData.sourceRef, 'v0.2.1');

  for (const agentName of [
    'ship-recon',
    'oracle-test-author',
    'ship-architect',
    'ship-implementer',
    'ship-reviewer',
    'ship-verifier',
  ]) {
    const agentRel = `.agents/agents/${agentName}.md`;
    const overlayRel = `.agents/agent-overlays/${agentName}.md`;
    const agentText = fs.readFileSync(path.join(REPO_ROOT, agentRel), 'utf8');
    const overlayText = fs.readFileSync(path.join(REPO_ROOT, overlayRel), 'utf8');
    const delimiter = `\n\n<!-- karakuri-agent-overlay: ${overlayRel} -->\n\n`;

    const parts = agentText.split(delimiter);
    assert.equal(parts.length, 2, `${agentRel} must contain exact overlay delimiter once`);
    const [coreBody, actualOverlay] = parts;
    assert.equal(
      actualOverlay,
      `${overlayText.trim()}\n`,
      `${agentRel} overlay body must match exact Karakuri recomposition of ${overlayRel}`,
    );

    const fmMatch = coreBody.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(fmMatch, `${agentRel} must begin with valid YAML frontmatter`);
    const frontmatter = fmMatch[1];
    assert.ok(new RegExp(`^name:\\s*${agentName}\\s*$`, 'm').test(frontmatter), `${agentRel} frontmatter name mismatch`);

    if (agentName === 'ship-verifier' || agentName === 'ship-reviewer') {
      const toolsText = extractFrontmatterTools(frontmatter);
      assert.equal(
        /\b(write_to_file|replace_file_content|multi_replace_file_content|Write|Edit)\b/.test(toolsText),
        false,
        `${agentName} must remain strictly read-only without write tools (found tools: ${toolsText})`,
      );
    }

    const meta = lockData.files[agentRel];
    assert.ok(meta, `Missing lock entry for ${agentRel}`);
    assert.equal(meta.overlay, overlayRel);
    assert.equal(sha256File(path.join(REPO_ROOT, agentRel)), meta.sha256, `SHA-256 mismatch for ${agentRel}`);
    assert.equal(sha256File(path.join(REPO_ROOT, overlayRel)), meta.overlaySha256, `overlaySha256 mismatch for ${overlayRel}`);
  }

  for (const [rel, meta] of Object.entries(lockData.files)) {
    const abs = path.join(REPO_ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Locked file missing on disk: ${rel}`);
    assert.equal(sha256File(abs), meta.sha256, `karakuri.lock.json SHA-256 mismatch for ${rel}`);
  }

  const coreReport = runGuards(REPO_ROOT, { changedOnly: false, skipRepoGuards: true });
  assert.equal(
    coreReport.passed,
    true,
    `Expected core-guards (karakuri-core-integrity & custom-subagent-frontmatter) to pass, got ${JSON.stringify(coreReport.violations)}`,
  );
});

// ---------------------------------------------------------------------------
// AC-4: Deterministic ACP Polling & Guard Unit Tests
// ---------------------------------------------------------------------------

test('[AC-4] tests/kucode-acp.test.cjs defines bounded waitFor helper, replaces fixed 120-300ms sleeps in AcpChatViewProvider auth/config test, and passes syntax check', async () => {
  const acpTestPath = path.join(REPO_ROOT, 'tests', 'kucode-acp.test.cjs');
  await execFileAsync(process.execPath, ['--check', acpTestPath]);

  const src = fs.readFileSync(acpTestPath, 'utf8');
  assert.ok(
    /(?:async\s+function\s+waitFor\b|(?:const|let|var)\s+waitFor\s*=\s*async\b)/.test(src),
    'tests/kucode-acp.test.cjs must define an async waitFor helper',
  );
  assert.ok(/timeoutMs\s*=/.test(src), 'waitFor helper must accept bounded timeoutMs option');
  assert.ok(/intervalMs\s*=/.test(src), 'waitFor helper must accept poll intervalMs option');
  assert.ok(/Timed out waiting for /.test(src), 'waitFor helper must throw descriptive "Timed out waiting for ..." error');

  const markerMatch = src.match(/test\s*\(\s*['"`]AcpChatViewProvider defaults to antigravity/);
  assert.ok(markerMatch, 'Could not find AcpChatViewProvider defaults to antigravity test block in tests/kucode-acp.test.cjs');
  const startIdx = markerMatch.index;
  const nextTestIdx = src.indexOf('\ntest(', startIdx + markerMatch[0].length);
  const testBlock = nextTestIdx === -1 ? src.slice(startIdx) : src.slice(startIdx, nextTestIdx);

  const waitForCalls = testBlock.match(/\bwaitFor\s*\(/g) || [];
  assert.ok(
    waitForCalls.length >= 4,
    `Expected >=4 deterministic waitFor(...) waits (configOptions, thought_level=Max, turnEnd, needsLogin) in AcpChatViewProvider test, found ${waitForCalls.length}`,
  );
  assert.ok(/waitFor\([\s\S]{0,240}configOptions/.test(testBlock), 'Expected waitFor for configOptions');
  assert.ok(/waitFor\([\s\S]{0,240}(?:Max|thought_level)/.test(testBlock), 'Expected waitFor for thought_level Max');
  assert.ok(/waitFor\([\s\S]{0,240}turnEnd/.test(testBlock), 'Expected waitFor for turnEnd');
  assert.ok(/waitFor\([\s\S]{0,240}needsLogin/.test(testBlock), 'Expected waitFor for needsLogin');
  assert.equal(
    /setTimeout\s*\([\s\S]{1,40},\s*(?:1\d\d|[2-5]\d\d)\s*\)/.test(testBlock),
    false,
    'AcpChatViewProvider auth/config test must not use fixed 100-500ms setTimeout sleeps',
  );
});

test('[AC-4] tests/agentic-harness.test.cjs covers both new repo-guards rules and karakuri.lock.json integrity', async () => {
  const harnessTestPath = path.join(REPO_ROOT, 'tests', 'agentic-harness.test.cjs');
  await execFileAsync(process.execPath, ['--check', harnessTestPath]);

  const src = fs.readFileSync(harnessTestPath, 'utf8');
  assert.ok(/no-android-unsupported-process-handle/.test(src), 'Must unit-test no-android-unsupported-process-handle');
  assert.ok(/no-hardcoded-exact-oracle-version/.test(src), 'Must unit-test no-hardcoded-exact-oracle-version');
  assert.ok(/karakuri-core-integrity/.test(src), 'Must retain karakuri-core-integrity verification');
  assert.ok(/0\.2\.1/.test(src), 'Must verify v0.2.1 lock parity');
});

// ---------------------------------------------------------------------------
// AC-5: Live Repo Guards Pass
// ---------------------------------------------------------------------------

test('[AC-5] runGuards passes on the live repository with zero violations across all guards and live oracle files', async () => {
  const runGuards = await loadRunGuards();
  const report = runGuards(REPO_ROOT, { changedOnly: false });
  assert.equal(report.passed, true, `Unexpected live guard violations: ${JSON.stringify(report.violations, null, 2)}`);
  assert.equal(report.violations.length, 0);
});
