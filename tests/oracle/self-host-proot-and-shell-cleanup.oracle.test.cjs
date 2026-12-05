'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(__dirname, '../..');
const ASSETS_DIR = path.join(REPO_ROOT, 'android/app/src/main/assets');
const KUCODE_CLI_PATH = path.join(ASSETS_DIR, 'kucode-cli.cjs');
const TOOLS_DIR = path.join(ASSETS_DIR, 'kucode-tools');
const TOOLS_PKG_PATH = path.join(TOOLS_DIR, 'package.json');
const TOOLS_EXT_PATH = path.join(TOOLS_DIR, 'extension.js');
const TOOLS_WEBVIEW_PATH = path.join(TOOLS_DIR, 'acp-webview.js');
const TOOLS_CLIENT_PATH = path.join(TOOLS_DIR, 'acp-client.js');

const BUILD_GRADLE_PATH = path.join(REPO_ROOT, 'android/app/build.gradle.kts');
const MANIFEST_PATH = path.join(REPO_ROOT, 'android/app/src/main/AndroidManifest.xml');
const POSIX_CONFIG_PATH = path.join(
  REPO_ROOT,
  'android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt'
);
const RUNTIME_FILES_PATH = path.join(
  REPO_ROOT,
  'android/app/src/main/java/dev/koduki/kucode/RuntimeFiles.kt'
);
const LAUNCHER_PATH = path.join(
  REPO_ROOT,
  'android/app/src/main/java/dev/koduki/kucode/OpenVsCodeLauncher.kt'
);
const SHELL_EXEC_PATH = path.join(
  REPO_ROOT,
  'android/app/src/main/java/dev/koduki/kucode/PosixShellExecutor.kt'
);
const INSTALLER_TEST_PATH = path.join(
  REPO_ROOT,
  'android/app/src/test/java/dev/koduki/kucode/RuntimeInstallerTest.kt'
);
const ARM64_PROBE_DOC_PATH = path.join(REPO_ROOT, 'docs/android-arm64-probe.md');
const AURA_ACCEPTANCE_DOC_PATH = path.join(REPO_ROOT, 'docs/aura-self-host-acceptance.md');

async function withEnv(overrides, fn) {
  const previous = {};
  for (const [k, v] of Object.entries(overrides)) {
    previous[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function writeExecutable(filePath, content = '#!/usr/bin/env sh\nexit 0\n') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function createFakeJdk(rootDir, name, options = {}) {
  const {
    withRelease = true,
    releaseAsDir = false,
    withJavac = true,
    withJava = true,
    executableJava = true,
    binDirName = 'bin',
  } = options;
  const jdkDir = path.join(rootDir, name);
  const binDir = path.join(jdkDir, binDirName);
  fs.mkdirSync(binDir, { recursive: true });
  if (withRelease) {
    const relPath = path.join(jdkDir, 'release');
    if (releaseAsDir) fs.mkdirSync(relPath, { recursive: true });
    else fs.writeFileSync(relPath, 'JAVA_VERSION="21.0.1"\n', 'utf8');
  }
  const javacPath = path.join(binDir, 'javac');
  const javaPath = path.join(binDir, 'java');
  if (withJavac) writeExecutable(javacPath);
  if (withJava) {
    fs.writeFileSync(javaPath, '#!/usr/bin/env sh\nexit 0\n', {
      encoding: 'utf8',
      mode: executableJava ? 0o755 : 0o644,
    });
    fs.chmodSync(javaPath, executableJava ? 0o755 : 0o644);
  }
  return { jdkDir, javacPath, javaPath };
}

function extractKotlinRawTripleStringFunction(ktSource, fnName) {
  const normalized = ktSource.replace(/\r\n/g, '\n');
  const fnRe = new RegExp(
    `fun\\s+${fnName}\\s*\\([^)]*\\)\\s*:\\s*String\\s*=\\s*"""\\n([\\s\\S]*?)"""\\.trimIndent\\(\\)`
  );
  const match = normalized.match(fnRe);
  assert.ok(match, `PosixRuntimeConfig.kt must define fun ${fnName}(...): String = """...""".trimIndent()`);

  const lines = match[1].split('\n');
  while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();

  let minIndent = Infinity;
  for (const line of lines) {
    if (line.trim() === '') continue;
    const indentMatch = line.match(/^(\s*)/);
    const indentLen = indentMatch ? indentMatch[1].length : 0;
    if (indentLen < minIndent) minIndent = indentLen;
  }
  if (!Number.isFinite(minIndent)) minIndent = 0;

  return (
    lines
      .map((line) => (line.trim() === '' ? '' : line.slice(minIndent)))
      .join('\n')
      .replace(/\$\{'\$'\}/g, '$') + '\n'
  );
}

// ---------------------------------------------------------------------------
// [AC-4] kucode-cli.cjs resolveJavaHome & sdk doctor wiring
// ---------------------------------------------------------------------------
test('[AC-4] kucode-cli.cjs exports resolveJavaHome with explicit JAVA_HOME, javac/java root derivation, defaultJavaHome validation, and sdk doctor integration', async (t) => {
  const cli = require(KUCODE_CLI_PATH);
  assert.equal(typeof cli.resolveJavaHome, 'function', 'kucode-cli.cjs must export resolveJavaHome');
  assert.equal(typeof cli.main, 'function', 'kucode-cli.cjs must export main');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-ac4-javahome-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const javacJdk = createFakeJdk(tmp, 'jdk-javac');
  const javaJdk = createFakeJdk(tmp, 'jdk-java', { withJavac: false });
  const brokenJdk = createFakeJdk(tmp, 'jdk-no-release', { withRelease: false });
  const dirReleaseJdk = createFakeJdk(tmp, 'jdk-dir-release', { releaseAsDir: true });
  const nonBinTool = createFakeJdk(tmp, 'non-bin-tool', { binDirName: 'tools' });
  const defaultJava = createFakeJdk(tmp, 'default-java', { withJavac: false });
  const defaultJavaNoExec = createFakeJdk(tmp, 'default-java-noexec', {
    withJavac: false,
    executableJava: false,
  });
  const defaultJavaNoRelease = createFakeJdk(tmp, 'default-java-norel', {
    withJavac: false,
    withRelease: false,
  });

  // 1. Explicit env.JAVA_HOME wins and trims whitespace; blank JAVA_HOME falls through
  assert.equal(
    cli.resolveJavaHome(
      { javac: { real: javacJdk.javacPath }, java: { real: javaJdk.javaPath } },
      { JAVA_HOME: '  /opt/custom-jdk  ' }
    ),
    '/opt/custom-jdk'
  );
  assert.equal(
    cli.resolveJavaHome({ javac: { real: javacJdk.javacPath } }, { JAVA_HOME: '   \t  ' }),
    javacJdk.jdkDir
  );

  // 2. tools.javac.real precedes tools.java.real when both are valid
  assert.equal(
    cli.resolveJavaHome(
      { javac: { real: javacJdk.javacPath }, java: { real: javaJdk.javaPath } },
      {}
    ),
    javacJdk.jdkDir
  );

  // 3. Falls back to tools.java.real when javac is absent or invalid (missing release / directory release / non-bin)
  assert.equal(
    cli.resolveJavaHome({ java: { real: javaJdk.javaPath } }, {}),
    javaJdk.jdkDir
  );
  assert.equal(
    cli.resolveJavaHome(
      { javac: { real: brokenJdk.javacPath }, java: { real: javaJdk.javaPath } },
      {}
    ),
    javaJdk.jdkDir
  );
  assert.equal(
    cli.resolveJavaHome(
      { javac: { real: dirReleaseJdk.javacPath }, java: { real: javaJdk.javaPath } },
      {}
    ),
    javaJdk.jdkDir
  );
  assert.equal(
    cli.resolveJavaHome(
      { javac: { real: nonBinTool.javacPath }, java: { real: javaJdk.javaPath } },
      {}
    ),
    javaJdk.jdkDir
  );

  // 4. Rejects filesystem root '/' derivation and relative paths cleanly
  assert.equal(
    cli.resolveJavaHome(
      { javac: { real: '/bin/javac' }, java: { real: 'bin/java' } },
      {},
      { defaultJavaHome: path.join(tmp, 'missing-default') }
    ),
    'unknown'
  );

  // 5. Falls back to options.defaultJavaHome ONLY if release is a file AND bin/java is executable
  assert.equal(
    cli.resolveJavaHome(
      { javac: { real: brokenJdk.javacPath } },
      {},
      { defaultJavaHome: defaultJava.jdkDir }
    ),
    defaultJava.jdkDir
  );
  assert.equal(
    cli.resolveJavaHome({}, {}, { defaultJavaHome: defaultJavaNoExec.jdkDir }),
    'unknown'
  );
  assert.equal(
    cli.resolveJavaHome({}, {}, { defaultJavaHome: defaultJavaNoRelease.jdkDir }),
    'unknown'
  );
  assert.equal(
    cli.resolveJavaHome({}, {}, { defaultJavaHome: path.join(tmp, 'does-not-exist') }),
    'unknown'
  );

  // 6. E2E `await main(['sdk', 'doctor'])` with JAVA_HOME unset uses PATH javac -> javaHome
  const pathBinOnlyJdk = path.dirname(javacJdk.javacPath);
  const emptyPathDir = path.join(tmp, 'empty-bin');
  fs.mkdirSync(emptyPathDir, { recursive: true });

  const originalLog = console.log;
  console.log = () => {};
  try {
    await withEnv({ ANDROID_HOME: undefined, JAVA_HOME: undefined, PATH: pathBinOnlyJdk }, async () => {
      const { result, exit } = await cli.main(['sdk', 'doctor']);
      assert.equal(exit, process.arch === 'arm64' ? 0 : 1);
      assert.equal(result.javaHome, javacJdk.jdkDir);
    });

    await withEnv({ ANDROID_HOME: undefined, JAVA_HOME: '  /explicit/env/jdk  ', PATH: emptyPathDir }, async () => {
      const { result, exit } = await cli.main(['sdk', 'doctor']);
      assert.equal(exit, process.arch === 'arm64' ? 0 : 1);
      assert.equal(result.javaHome, '/explicit/env/jdk');
    });

    await withEnv({ ANDROID_HOME: undefined, JAVA_HOME: '', PATH: emptyPathDir }, async () => {
      const { result, exit } = await cli.main(['sdk', 'doctor']);
      assert.equal(exit, process.arch === 'arm64' ? 0 : 1);
      let expectedFallback = 'unknown';
      try {
        if (fs.statSync('/usr/lib/jvm/default-java/release').isFile()) {
          fs.accessSync('/usr/lib/jvm/default-java/bin/java', fs.constants.X_OK);
          expectedFallback = '/usr/lib/jvm/default-java';
        }
      } catch {
        expectedFallback = 'unknown';
      }
      assert.equal(result.javaHome, expectedFallback);
    });
  } finally {
    console.log = originalLog;
  }
});

// ---------------------------------------------------------------------------
// [AC-5] Bashrc sourcing, Manifest cleanup, test warnings, boundaries & AURA docs
// ---------------------------------------------------------------------------
test('[AC-5] PosixRuntimeConfig.buildDefaultBashrc() passes bash -n and sources /etc/profile.d/kucode-env.sh before ~/.local/bin; Manifest, RuntimeInstallerTest, pure-JVM boundaries, and AURA docs comply', async (t) => {
  // 1. PosixRuntimeConfig.buildDefaultBashrc() extraction + bash -n + sourcing check
  const posixKt = fs.readFileSync(POSIX_CONFIG_PATH, 'utf8');
  const bashrc = extractKotlinRawTripleStringFunction(posixKt, 'buildDefaultBashrc');
  const profileD = extractKotlinRawTripleStringFunction(posixKt, 'buildProfileDEnvScript');

  const sourceIdx = bashrc.indexOf('/etc/profile.d/kucode-env.sh');
  const localBinIdx = bashrc.indexOf('$HOME/.local/bin');
  assert.ok(sourceIdx >= 0, 'buildDefaultBashrc() must reference /etc/profile.d/kucode-env.sh');
  assert.ok(localBinIdx >= 0, 'buildDefaultBashrc() must retain $HOME/.local/bin fallback');
  assert.ok(sourceIdx < localBinIdx, 'buildDefaultBashrc() must source /etc/profile.d/kucode-env.sh BEFORE $HOME/.local/bin');
  assert.match(bashrc, /if\s+\[\s+-r\s+\/etc\/profile\.d\/kucode-env\.sh\s*\];\s*then[\s\S]*\.\s+\/etc\/profile\.d\/kucode-env\.sh/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-ac5-bash-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bashrcPath = path.join(tmp, 'bashrc');
  const profileDPath = path.join(tmp, 'kucode-env.sh');
  fs.writeFileSync(bashrcPath, bashrc, 'utf8');
  fs.writeFileSync(profileDPath, profileD, 'utf8');

  await execFileAsync('bash', ['-n', bashrcPath]);
  await execFileAsync('bash', ['-n', profileDPath]);

  // 2. AndroidManifest.xml removes redundant android:extractNativeLibs while build.gradle.kts keeps Guard 7 invariants
  const manifestXml = fs.readFileSync(MANIFEST_PATH, 'utf8');
  assert.equal(
    /android:extractNativeLibs/.test(manifestXml),
    false,
    'AndroidManifest.xml must not specify redundant android:extractNativeLibs'
  );
  const buildGradle = fs.readFileSync(BUILD_GRADLE_PATH, 'utf8');
  assert.match(buildGradle, /\btargetSdk\s*=\s*35\b/);
  assert.match(buildGradle, /"arm64-v8a"/);
  assert.match(buildGradle, /useLegacyPackaging\s*=\s*true/);
  assert.match(buildGradle, /noCompress\s*\+=\s*listOf\([^)]*"tgz"[^)]*"tar"[^)]*"xz"/);

  // 3. RuntimeInstallerTest.kt has zero unguarded parentFile.mkdirs() calls
  const installerTestKt = fs.readFileSync(INSTALLER_TEST_PATH, 'utf8');
  assert.equal(
    /\bparentFile\.mkdirs\s*\(/.test(installerTestKt),
    false,
    'RuntimeInstallerTest.kt must replace parentFile.mkdirs() with safe call parentFile?.mkdirs()'
  );
  assert.match(installerTestKt, /\bparentFile\?\.mkdirs\s*\(/);

  // 4. Pure-JVM Android compatibility boundaries (no ProcessHandle, no android.* imports, no @Suppress)
  for (const [label, filePath] of [
    ['RuntimeFiles.kt', RUNTIME_FILES_PATH],
    ['OpenVsCodeLauncher.kt', LAUNCHER_PATH],
    ['PosixShellExecutor.kt', SHELL_EXEC_PATH],
    ['PosixRuntimeConfig.kt', POSIX_CONFIG_PATH],
  ]) {
    const src = fs.readFileSync(filePath, 'utf8');
    assert.equal(/\bProcessHandle\b/.test(src), false, `${label} must NOT reference java.lang.ProcessHandle`);
    assert.equal(/^\s*import\s+android\./m.test(src), false, `${label} must remain pure-JVM (no android.* imports)`);
    assert.equal(/@Suppress(?:Lint)?\b/.test(src), false, `${label} must contain zero @Suppress/@SuppressLint annotations`);
  }

  // 5. Verified Debian 12 (glibc 2.36) AURA toolchain docs & spec.md §5.5 truthfulness (all manual gates NOT RUN)
  const probeDoc = fs.readFileSync(ARM64_PROBE_DOC_PATH, 'utf8');
  assert.match(probeDoc, /Status:\s*NOT RUN on AURA/i);
  assert.match(probeDoc, /cmdline-tools;19\.0/);
  assert.match(probeDoc, /cmdline-tools;24\.0/);
  assert.match(probeDoc, /glibc\s*2\.36/i);
  assert.match(probeDoc, /GLIBC_2\.38/);
  assert.match(probeDoc, /aapt2/i);
  assert.match(probeDoc, /zipalign/i);
  assert.match(probeDoc, /37\.0\.0/);
  assert.match(probeDoc, /zipalign\s+-c\s+-P\s+16\s+4/);

  const acceptanceDoc = fs.readFileSync(AURA_ACCEPTANCE_DOC_PATH, 'utf8');
  assert.match(acceptanceDoc, /\*\*Status:\s*NOT RUN on XREAL AURA\.\*\*/);
  assert.match(acceptanceDoc, /cmdline-tools;19\.0/);
  assert.match(acceptanceDoc, /glibc\s*2\.36/i);
  assert.match(acceptanceDoc, /aapt2/i);

  const manualGatesMatch = acceptanceDoc.match(/## Manual gates\s+([\s\S]*?)(?:\n## |\n$|$)/);
  assert.ok(manualGatesMatch, 'docs/aura-self-host-acceptance.md must contain ## Manual gates table');
  const tableRows = manualGatesMatch[1]
    .split('\n')
    .filter((line) => line.trim().startsWith('|') && !/^\|\s*Gate\s*\|/.test(line) && !/^\|\s*---/.test(line));
  assert.ok(tableRows.length >= 10, 'Expected Manual gates table rows');
  for (const row of tableRows) {
    assert.match(row, /\|\s*NOT RUN\s*\|\s*$/, `Manual gate must remain NOT RUN: ${row}`);
    assert.equal(/\|\s*PASS\s*\|/i.test(row), false, `Manual gate must NEVER be marked PASS without device evidence: ${row}`);
  }
});

// ---------------------------------------------------------------------------
// [AC-6] Release v0.10.5 (versionCode >= 16) Cross-File Parity
// ---------------------------------------------------------------------------
test('[AC-6] Release metadata maintains >= 0.10.5 (versionCode >= 16) with exact cross-file parity across all 6 production files', () => {
  const buildGradle = fs.readFileSync(BUILD_GRADLE_PATH, 'utf8');
  const vcMatch = buildGradle.match(/\bversionCode\s*=\s*(\d+)\b/);
  assert.ok(vcMatch, 'build.gradle.kts must define integer versionCode');
  const versionCode = Number(vcMatch[1]);
  assert.ok(versionCode >= 16, `build.gradle.kts versionCode must be >= 16, got ${versionCode}`);

  const vnMatch = buildGradle.match(/\bversionName\s*=\s*"(\d+)\.(\d+)\.(\d+)"/);
  assert.ok(vnMatch, 'build.gradle.kts must define semver versionName = "X.Y.Z"');
  const major = Number(vnMatch[1]);
  const minor = Number(vnMatch[2]);
  const patch = Number(vnMatch[3]);
  const versionName = `${major}.${minor}.${patch}`;
  const isAtLeast0105 =
    major > 0 || (major === 0 && (minor > 10 || (minor === 10 && patch >= 5)));
  assert.ok(isAtLeast0105, `build.gradle.kts versionName must be >= 0.10.5, got ${versionName}`);

  const escapedVersion = versionName.replace(/\./g, '\\.');

  const posixKt = fs.readFileSync(POSIX_CONFIG_PATH, 'utf8');
  assert.match(
    posixKt,
    new RegExp(`const val RUNTIME_VERSION\\s*=\\s*"${escapedVersion}-debian12-openvscode-[^"]+"`),
    `PosixRuntimeConfig.RUNTIME_VERSION must start with "${versionName}-debian12-openvscode-"`
  );

  const toolsPkg = JSON.parse(fs.readFileSync(TOOLS_PKG_PATH, 'utf8'));
  assert.equal(toolsPkg.version, versionName, `kucode-tools/package.json version must be ${versionName}`);

  const extensionJs = fs.readFileSync(TOOLS_EXT_PATH, 'utf8');
  assert.match(
    extensionJs,
    new RegExp(`EXTENSION_VERSION\\s*=\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/extension.js must define EXTENSION_VERSION = '${versionName}'`
  );
  assert.match(
    extensionJs,
    new RegExp(`extensionVersion\\s*:\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/extension.js must pass extensionVersion: '${versionName}'`
  );

  const acpWebviewJs = fs.readFileSync(TOOLS_WEBVIEW_PATH, 'utf8');
  assert.match(
    acpWebviewJs,
    new RegExp(`this\\.extensionVersion\\s*=\\s*(?:\\(\\s*options\\s*&&\\s*options\\.extensionVersion\\s*\\)|options\\.extensionVersion)\\s*\\|\\|\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/acp-webview.js must default extensionVersion fallback to '${versionName}'`
  );

  const acpClientJs = fs.readFileSync(TOOLS_CLIENT_PATH, 'utf8');
  assert.match(
    acpClientJs,
    new RegExp(`this\\.clientVersion\\s*=\\s*(?:\\(\\s*options\\s*&&\\s*options\\.clientVersion\\s*\\)|options\\.clientVersion)\\s*\\|\\|\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/acp-client.js must default clientVersion fallback to '${versionName}'`
  );
});
