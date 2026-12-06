'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(__dirname, '../..');
const ASSETS_DIR = path.join(REPO_ROOT, 'android/app/src/main/assets');
const TOOLS_DIR = path.join(ASSETS_DIR, 'kucode-tools');
const TOOLS_PKG_PATH = path.join(TOOLS_DIR, 'package.json');
const TOOLS_EXT_PATH = path.join(TOOLS_DIR, 'extension.js');
const TOOLS_WEBVIEW_PATH = path.join(TOOLS_DIR, 'acp-webview.js');
const TOOLS_CLIENT_PATH = path.join(TOOLS_DIR, 'acp-client.js');

const BUILD_GRADLE_PATH = path.join(REPO_ROOT, 'android/app/build.gradle.kts');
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
const LAUNCHER_TEST_PATH = path.join(
  REPO_ROOT,
  'android/app/src/test/java/dev/koduki/kucode/OpenVsCodeLauncherTest.kt'
);
const MEDIUM_ORACLE_KT_PATH = path.join(
  REPO_ROOT,
  'android/app/src/test/java/dev/koduki/kucode/oracle/SelfHostProotAndShellCleanupMediumOracleTest.kt'
);

const VERIFY_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/aura-real-device-verify.sh');
const REPORT_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/aura-verify-report.mjs');
const E2E_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/aura-self-host-e2e.sh');
const LANG_SMOKE_PATH = path.join(REPO_ROOT, 'scripts/aura-language-smoke.sh');

const ROOT_SPEC_PATH = path.join(REPO_ROOT, 'spec.md');
const ADR_0012_PATH = path.join(REPO_ROOT, 'docs/adr/0012-aura-self-host-standard-linux.md');
const AURA_ACCEPTANCE_DOC_PATH = path.join(REPO_ROOT, 'docs/aura-self-host-acceptance.md');
const AURA_SKILL_PATH = path.join(REPO_ROOT, '.agents/skills/aura-device-verify/SKILL.md');

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function loadAcpWebviewWithMock(mockVscode) {
  delete require.cache[TOOLS_WEBVIEW_PATH];
  delete require.cache[TOOLS_CLIENT_PATH];
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') return mockVscode;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return require(TOOLS_WEBVIEW_PATH);
  } finally {
    Module._load = origLoad;
  }
}

async function execFileCollect(cmd, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      ...options,
    });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return {
      status: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || '',
      error: err,
    };
  }
}

function createIsolatedPosixBin(binDir, extraTools = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const utils = [
    'bash',
    'sh',
    'cat',
    'cp',
    'date',
    'dirname',
    'basename',
    'mkdir',
    'mktemp',
    'printf',
    'realpath',
    'rm',
    'tee',
    'timeout',
    'tr',
    'awk',
    'grep',
    'find',
    'sort',
    'head',
    'tail',
    'sha256sum',
    'wc',
    'seq',
    'sleep',
    'mv',
    'env',
    'chmod',
  ];
  for (const u of utils) {
    for (const dir of ['/usr/bin', '/bin']) {
      const target = path.join(dir, u);
      if (fs.existsSync(target)) {
        const dest = path.join(binDir, u);
        if (!fs.existsSync(dest)) fs.symlinkSync(target, dest);
        break;
      }
    }
  }
  for (const [name, content] of Object.entries(extraTools)) {
    writeExecutable(path.join(binDir, name), content);
  }
}

function createStubVerifyWorkspace(tmpRoot, options = {}) {
  const repoDir = path.join(tmpRoot, 'repo');
  const binDir = path.join(tmpRoot, 'bin');
  const callLog = path.join(tmpRoot, 'kucode-calls.log');

  fs.mkdirSync(path.join(repoDir, 'scripts/guards'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'android/app/src/main/java/dev/koduki/kucode'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'android/app/src/main/assets/runtime'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'android/app/build/outputs/apk/debug'), { recursive: true });

  fs.copyFileSync(VERIFY_SCRIPT_PATH, path.join(repoDir, 'scripts/aura-real-device-verify.sh'));
  fs.copyFileSync(REPORT_SCRIPT_PATH, path.join(repoDir, 'scripts/aura-verify-report.mjs'));
  fs.copyFileSync(E2E_SCRIPT_PATH, path.join(repoDir, 'scripts/aura-self-host-e2e.sh'));
  fs.chmodSync(path.join(repoDir, 'scripts/aura-real-device-verify.sh'), 0o755);
  fs.chmodSync(path.join(repoDir, 'scripts/aura-self-host-e2e.sh'), 0o755);

  fs.writeFileSync(path.join(repoDir, 'runtime-assets.lock.json'), '{}\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'scripts/runtime-assets.py'),
    'import sys\nsys.exit(0)\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(repoDir, 'tests/test_runtime_assets.py'),
    'import unittest\nclass StubTest(unittest.TestCase):\n    def test_ok(self): pass\n',
    'utf8'
  );

  const guardsStub =
    options.guardsJs ||
    "console.log('OK: stub guards');\nprocess.exit(0);\n";
  const oraclesStub =
    options.oraclesJs ||
    "console.log('OK: stub oracles');\nprocess.exit(0);\n";
  const nodeTestStub =
    options.nodeTestJs ||
    "const test = require('node:test'); test('stub', () => {});\n";

  fs.writeFileSync(path.join(repoDir, 'scripts/guards/run-all-guards.mjs'), guardsStub, 'utf8');
  fs.writeFileSync(path.join(repoDir, 'scripts/guards/run-oracle-tests.mjs'), oraclesStub, 'utf8');
  fs.writeFileSync(path.join(repoDir, 'tests/stub.test.cjs'), nodeTestStub, 'utf8');

  writeExecutable(
    path.join(repoDir, 'android/gradlew'),
    `#!/usr/bin/env bash
exit "\${STUB_GRADLE_RC:-0}"
`
  );

  const apkPath = path.join(repoDir, 'android/app/build/outputs/apk/debug/app-debug.apk');
  const sourceKtPath = path.join(repoDir, 'android/app/src/main/java/dev/koduki/kucode/App.kt');
  const buildGradlePath = path.join(repoDir, 'android/app/build.gradle.kts');
  const runtimeAssetPath = path.join(repoDir, 'android/app/src/main/assets/runtime/debian-manifest.txt');

  fs.writeFileSync(apkPath, 'stub-apk-v1\n', 'utf8');
  fs.writeFileSync(sourceKtPath, 'package dev.koduki.kucode\nclass App\n', 'utf8');
  fs.writeFileSync(buildGradlePath, 'android { compileSdk = 36 }\n', 'utf8');
  fs.writeFileSync(runtimeAssetPath, 'manifest-v1\n', 'utf8');

  const kucodeStub = `#!/usr/bin/env bash
echo "$*" >> "${callLog}"
if [[ "$1" == "build" && "$2" == "--" ]]; then
  shift 2
  exec "$@"
fi
if [[ "$1" == "android" && "$2" == "capabilities" ]]; then
  echo '{"version":1,"canInstall":false,"installMode":"files_app","notifications":true,"packageName":"dev.koduki.kucode"}'
  exit 0
fi
if [[ "$1" == "sdk" && "$2" == "doctor" ]]; then
  echo '{"version":1,"architecture":"arm64","javaHome":"/usr/lib/jvm/java-17-openjdk-arm64","platforms":["android-36"],"tools":{},"buildTools":{}}'
  exit 0
fi
if [[ "$1" == "android" && "$2" == "install" ]]; then
  if [[ "$3" == "/etc/hosts" ]]; then
    echo '{"version":1,"state":"failed","message":"Path outside allowed roots"}'
    exit 1
  fi
  echo '{"version":1,"state":"manual_install_required","installMode":"files_app","filesAppPath":"KuCode/app-debug.apk","workspacePath":"'"$3"'","filesAppOpened":true}'
  exit 0
fi
if [[ "$1" == "android" && "$2" == "launch" ]]; then
  echo '{"version":1,"state":"launched","message":""}'
  exit 0
fi
exit 1
`;

  createIsolatedPosixBin(binDir, {
    uname:
      '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo "aarch64"; else echo "Linux 6.1 aarch64"; fi\n',
    kucode: kucodeStub,
    git: '#!/usr/bin/env bash\necho "deadbeef"\n',
    python3:
      '#!/usr/bin/env bash\nexit 0\n',
  });

  // Symlink node so `command -v node` works with isolated PATH
  if (!fs.existsSync(path.join(binDir, 'node'))) {
    fs.symlinkSync(process.execPath, path.join(binDir, 'node'));
  }

  return {
    repoDir,
    binDir,
    callLog,
    apkPath,
    sourceKtPath,
    buildGradlePath,
    runtimeAssetPath,
    verifyScript: path.join(repoDir, 'scripts/aura-real-device-verify.sh'),
    e2eScript: path.join(repoDir, 'scripts/aura-self-host-e2e.sh'),
  };
}

function createMockAcpIdleAgent(dir, options = {}) {
  const name = options.name || 'mock-acp-idle-agent.cjs';
  const scriptPath = path.join(dir, name);
  const logPath = path.join(dir, `${name}.log.jsonl`);
  const sessionId = options.sessionId || 'sess-idle-001';

  const script = `'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const LOG_PATH = ${JSON.stringify(logPath)};
const SESSION_ID = ${JSON.stringify(sessionId)};

function record(entry) {
  fs.appendFileSync(LOG_PATH, JSON.stringify(entry) + '\\n', 'utf8');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));

let nextReqId = 1;
const pending = new Map();
let activeTimers = new Set();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function callClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = 'srv-' + (nextReqId++);
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

function sendChunk(text, overrideSessionId) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: overrideSessionId || SESSION_ID,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  });
}

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  if (msg.id !== undefined && msg.method === undefined) {
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'error'));
      else p.resolve(msg.result);
    }
    return;
  }

  record({ method: msg.method, params: msg.params || null });

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'IdleTestAgent', version: '1.0.0' },
        agentCapabilities: { loadSession: false },
        authMethods: [],
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: SESSION_ID, configOptions: [] },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    for (const t of activeTimers) clearInterval(t);
    activeTimers.clear();
    return;
  }

  if (msg.method === 'session/prompt') {
    const text = ((msg.params && msg.params.prompt) || []).map((b) => b.text || '').join('\\n');

    if (text.includes('STREAM_PAST_IDLE')) {
      let count = 0;
      const iv = setInterval(() => {
        count += 1;
        sendChunk('chunk-' + count + ' ');
        if (count >= 7) {
          clearInterval(iv);
          activeTimers.delete(iv);
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      }, 55);
      activeTimers.add(iv);
      return;
    }

    if (text.includes('STDERR_PAST_IDLE')) {
      let count = 0;
      const iv = setInterval(() => {
        count += 1;
        process.stderr.write('agent progress step ' + count + '\\n');
        if (count >= 6) {
          clearInterval(iv);
          activeTimers.delete(iv);
          sendChunk('stderr-done');
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      }, 55);
      activeTimers.add(iv);
      return;
    }

    if (text.includes('TERMINAL_PAST_IDLE')) {
      const created = await callClient('terminal/create', {
        command: process.execPath,
        args: [
          '-e',
          'let n=0; const iv=setInterval(()=>{ n++; console.log("term-out-"+n); if(n>=6){ clearInterval(iv); } }, 55);',
        ],
      });
      await callClient('terminal/wait_for_exit', { terminalId: created.terminalId });
      await callClient('terminal/release', { terminalId: created.terminalId });
      sendChunk('terminal-done');
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text.includes('SILENT_HANG')) {
      // Intentionally never reply to trigger true idle timeout
      return;
    }

    if (text.includes('OTHER_SESSION_SPAM')) {
      const iv = setInterval(() => {
        sendChunk('wrong-session-noise', 'different-session-999');
      }, 40);
      activeTimers.add(iv);
      return;
    }

    if (text.includes('PERMISSION_PAUSE_THEN_FINISH')) {
      const permRes = await callClient('session/request_permission', {
        sessionId: SESSION_ID,
        toolCall: {
          toolCallId: 'tc-perm-pause',
          title: 'Run pause check',
          kind: 'execute',
          rawInput: { command: 'echo ok' },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      record({ event: 'perm_resolved', result: permRes });
      setTimeout(() => {
        sendChunk('after-perm');
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 40);
      return;
    }

    if (text.includes('PERMISSION_PAUSE_THEN_HANG')) {
      const permRes = await callClient('session/request_permission', {
        sessionId: SESSION_ID,
        toolCall: {
          toolCallId: 'tc-perm-hang',
          title: 'Run then hang',
          kind: 'execute',
          rawInput: { command: 'echo hang' },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      record({ event: 'perm_resolved_then_hang', result: permRes });
      return;
    }

    if (text.includes('INFINITE_STREAM')) {
      let n = 0;
      const iv = setInterval(() => {
        n += 1;
        sendChunk('inf-' + n + ' ');
      }, 40);
      activeTimers.add(iv);
      return;
    }

    sendChunk('echo: ' + text);
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return {
    scriptPath,
    logPath,
    readLog() {
      if (!fs.existsSync(logPath)) return [];
      return fs
        .readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    },
  };
}

// ---------------------------------------------------------------------------
// [AC-2] Pure-JVM & raw-kill test cleanup boundary invariants
// ---------------------------------------------------------------------------
test('[AC-2] OpenVsCodeLauncher.kt and RuntimeFiles.kt maintain strict pure-JVM boundaries and tests avoid raw ProcessBuilder("kill", ...)', () => {
  const launcherKt = fs.readFileSync(LAUNCHER_PATH, 'utf8');
  const runtimeFilesKt = fs.readFileSync(RUNTIME_FILES_PATH, 'utf8');

  for (const [label, src] of [
    ['OpenVsCodeLauncher.kt', launcherKt],
    ['RuntimeFiles.kt', runtimeFilesKt],
  ]) {
    assert.equal(/\bProcessHandle\b/.test(src), false, `${label} must NOT reference ProcessHandle`);
    assert.equal(/^\s*import\s+android\./m.test(src), false, `${label} must NOT import android.*`);
    assert.equal(/android\.system\.Os\b|\bOs\.kill\b/.test(src), false, `${label} must NOT use Os.kill reflection`);
    assert.equal(/@Suppress(?:Lint)?\b/.test(src), false, `${label} must contain zero @Suppress/@SuppressLint annotations`);
  }

  assert.match(launcherKt, /\binternal\s+fun\s+sendPosixSignal\s*\(/);
  assert.match(launcherKt, /\binternal\s+fun\s+sendPosixSignalWithCandidates\s*\(/);

  for (const [label, filePath] of [
    ['OpenVsCodeLauncherTest.kt', LAUNCHER_TEST_PATH],
    ['SelfHostProotAndShellCleanupMediumOracleTest.kt', MEDIUM_ORACLE_KT_PATH],
  ]) {
    const testSrc = fs.readFileSync(filePath, 'utf8');
    assert.equal(
      /ProcessBuilder\s*\(\s*"kill"/.test(testSrc),
      false,
      `${label} must NOT invoke raw ProcessBuilder("kill", ...) in cleanup`,
    );
  }
});

// ---------------------------------------------------------------------------
// [AC-3] scripts/aura-real-device-verify.sh stale-APK truthfulness guard
// ---------------------------------------------------------------------------
test('[AC-3] aura-real-device-verify.sh refuses apk-verify and --interactive-install on Gradle failure or stale APK while preserving --skip-gradle and KUCODE_VERIFY_APK', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-ac3-verify-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const envStub = createStubVerifyWorkspace(tmp);
  const baseEnv = {
    ...process.env,
    HOME: tmp,
    PATH: `${envStub.binDir}:/usr/bin:/bin`,
    ANDROID_HOME: path.join(tmp, 'empty-sdk'),
  };
  delete baseEnv.NODE_TEST_CONTEXT;
  delete baseEnv.KUCODE_VERIFY_APK;
  delete baseEnv.KUCODE_FILES_INSTALL_HANDOFF;

  // 1. gradle_rc != 0 with pre-existing app-debug.apk & pre-existing stale apk.sha256
  const outFail = path.join(tmp, 'out-gradle-fail');
  fs.mkdirSync(outFail, { recursive: true });
  fs.writeFileSync(path.join(outFail, 'apk.sha256'), 'deadbeef  app-debug.apk\n', 'utf8');
  fs.writeFileSync(envStub.callLog, '', 'utf8');

  const resFail = await execFileCollect(
    'bash',
    [envStub.verifyScript, '--phase', 'build,bridge', '--interactive-install', '--out', outFail],
    {
      cwd: envStub.repoDir,
      env: { ...baseEnv, STUB_GRADLE_RC: '1' },
    },
  );
  assert.notEqual(resFail.status, 0, 'Failing Gradle build must fail verification script');
  const repFail = JSON.parse(fs.readFileSync(path.join(outFail, 'results.json'), 'utf8'));
  const gradleChk = repFail.checks.find((c) => c.id === 'gradle-build-and-tests');
  const apkChk = repFail.checks.find((c) => c.id === 'apk-verify');
  const bridgeChk = repFail.checks.find((c) => c.id === 'bridge-install-launch');
  assert.equal(gradleChk?.status, 'FAIL');
  assert.equal(apkChk?.status, 'NOT RUN', 'apk-verify MUST be NOT RUN when Gradle fails');
  assert.equal(fs.existsSync(path.join(outFail, 'apk.sha256')), false, 'stale apk.sha256 must be removed and not rewritten');
  assert.equal(bridgeChk?.status, 'NOT RUN', 'bridge-install-launch MUST refuse with NOT RUN after Gradle failure');
  const callsFail = fs.readFileSync(envStub.callLog, 'utf8');
  assert.doesNotMatch(callsFail, /android install .*app-debug\.apk/);
  assert.doesNotMatch(callsFail, /android launch/);

  // 2. --skip-gradle marks gradle-build-and-tests & apk-verify as NOT RUN
  const outSkip = path.join(tmp, 'out-skip-gradle');
  const resSkip = await execFileCollect(
    'bash',
    [envStub.verifyScript, '--phase', 'build', '--skip-gradle', '--out', outSkip],
    { cwd: envStub.repoDir, env: baseEnv },
  );
  assert.equal(resSkip.status, 0, resSkip.stderr);
  const repSkip = JSON.parse(fs.readFileSync(path.join(outSkip, 'results.json'), 'utf8'));
  assert.equal(repSkip.checks.find((c) => c.id === 'gradle-build-and-tests')?.status, 'NOT RUN');
  assert.equal(repSkip.checks.find((c) => c.id === 'apk-verify')?.status, 'NOT RUN');

  // 3. Standalone --phase bridge --interactive-install refuses when default app-debug.apk is older than Kotlin source
  const nowSec = Math.floor(Date.now() / 1000);
  fs.utimesSync(envStub.apkPath, nowSec - 120, nowSec - 120);
  fs.utimesSync(envStub.sourceKtPath, nowSec, nowSec);
  fs.utimesSync(envStub.buildGradlePath, nowSec - 200, nowSec - 200);
  fs.utimesSync(envStub.runtimeAssetPath, nowSec - 200, nowSec - 200);

  const outStaleSrc = path.join(tmp, 'out-stale-src');
  fs.writeFileSync(envStub.callLog, '', 'utf8');
  const resStaleSrc = await execFileCollect(
    'bash',
    [envStub.verifyScript, '--phase', 'bridge', '--interactive-install', '--out', outStaleSrc],
    { cwd: envStub.repoDir, env: baseEnv },
  );
  assert.equal(resStaleSrc.status, 0, resStaleSrc.stderr);
  const repStaleSrc = JSON.parse(fs.readFileSync(path.join(outStaleSrc, 'results.json'), 'utf8'));
  assert.equal(
    repStaleSrc.checks.find((c) => c.id === 'bridge-install-launch')?.status,
    'NOT RUN',
    'Standalone bridge must refuse older default app-debug.apk when Kotlin source is newer',
  );
  assert.doesNotMatch(fs.readFileSync(envStub.callLog, 'utf8'), /android install .*app-debug\.apk/);

  // 4. Standalone --phase bridge refuses when build.gradle.kts is newer than app-debug.apk
  fs.utimesSync(envStub.sourceKtPath, nowSec - 200, nowSec - 200);
  fs.utimesSync(envStub.buildGradlePath, nowSec, nowSec);
  const outStaleGradle = path.join(tmp, 'out-stale-gradle-kts');
  fs.writeFileSync(envStub.callLog, '', 'utf8');
  await execFileCollect(
    'bash',
    [envStub.verifyScript, '--phase', 'bridge', '--interactive-install', '--out', outStaleGradle],
    { cwd: envStub.repoDir, env: baseEnv },
  );
  const repStaleGradle = JSON.parse(fs.readFileSync(path.join(outStaleGradle, 'results.json'), 'utf8'));
  assert.equal(
    repStaleGradle.checks.find((c) => c.id === 'bridge-install-launch')?.status,
    'NOT RUN',
    'Standalone bridge must refuse older default app-debug.apk when build.gradle.kts is newer',
  );
  assert.doesNotMatch(fs.readFileSync(envStub.callLog, 'utf8'), /android install .*app-debug\.apk/);

  // 5. assets/runtime/ modifications are excluded from staleness check so bridge proceeds to install handoff
  fs.utimesSync(envStub.buildGradlePath, nowSec - 200, nowSec - 200);
  fs.utimesSync(envStub.runtimeAssetPath, nowSec, nowSec);
  const outRuntimeOnly = path.join(tmp, 'out-runtime-newer');
  fs.writeFileSync(envStub.callLog, '', 'utf8');
  await execFileCollect(
    'bash',
    [envStub.verifyScript, '--phase', 'bridge', '--interactive-install', '--out', outRuntimeOnly],
    { cwd: envStub.repoDir, env: baseEnv },
  );
  assert.match(
    fs.readFileSync(envStub.callLog, 'utf8'),
    /android install .*app-debug\.apk dev\.koduki\.kucode\.debug/,
    'Newer files under assets/runtime/ must NOT trigger stale-APK refusal',
  );

  // 6. Explicit KUCODE_VERIFY_APK bypasses default workspace staleness check
  fs.utimesSync(envStub.sourceKtPath, nowSec + 10, nowSec + 10);
  const explicitApk = path.join(tmp, 'custom-explicit.apk');
  fs.writeFileSync(explicitApk, 'explicit-apk\n', 'utf8');
  const outExplicit = path.join(tmp, 'out-explicit-apk');
  fs.writeFileSync(envStub.callLog, '', 'utf8');
  await execFileCollect(
    'bash',
    [envStub.verifyScript, '--phase', 'bridge', '--interactive-install', '--out', outExplicit],
    { cwd: envStub.repoDir, env: { ...baseEnv, KUCODE_VERIFY_APK: explicitApk } },
  );
  assert.match(
    fs.readFileSync(envStub.callLog, 'utf8'),
    /android install .*custom-explicit\.apk dev\.koduki\.kucode\.debug/,
    'Explicit KUCODE_VERIFY_APK override must proceed to bridge install',
  );

  // 7. Mismatched apk.sha256 in OUT_DIR refuses --interactive-install even when APK is fresh
  fs.utimesSync(envStub.apkPath, nowSec + 60, nowSec + 60);
  const outShaMismatch = path.join(tmp, 'out-sha-mismatch');
  fs.mkdirSync(outShaMismatch, { recursive: true });
  fs.writeFileSync(path.join(outShaMismatch, 'apk.sha256'), '0'.repeat(64) + '  app-debug.apk\n', 'utf8');
  fs.writeFileSync(envStub.callLog, '', 'utf8');
  await execFileCollect(
    'bash',
    [envStub.verifyScript, '--phase', 'bridge', '--interactive-install', '--out', outShaMismatch],
    { cwd: envStub.repoDir, env: baseEnv },
  );
  const repShaMismatch = JSON.parse(fs.readFileSync(path.join(outShaMismatch, 'results.json'), 'utf8'));
  assert.equal(repShaMismatch.checks.find((c) => c.id === 'bridge-install-launch')?.status, 'NOT RUN');
  assert.doesNotMatch(fs.readFileSync(envStub.callLog, 'utf8'), /android install .*app-debug\.apk/);
});

// ---------------------------------------------------------------------------
// [AC-4] ACP session/prompt Activity-Based Idle Timeout + Hard Cap
// ---------------------------------------------------------------------------
test('[AC-4] package.json schema, AcpChatViewProvider application-scoped promptIdleTimeoutMs + permission cleanup, and AcpSessionClient activity/pause/hard-cap behavior', async (t) => {
  // 1. package.json schema
  const pkg = JSON.parse(fs.readFileSync(TOOLS_PKG_PATH, 'utf8'));
  const props = pkg.contributes?.configuration?.properties || {};
  for (const key of ['kucode.acp.defaultAgent', 'kucode.acp.permissionMode', 'kucode.acp.agents']) {
    assert.equal(props[key]?.scope, 'application', `${key} must keep scope=application`);
    assert.equal(props[key]?.restricted, true, `${key} must keep restricted=true`);
  }
  const idleProp = props['kucode.acp.promptIdleTimeoutMs'];
  assert.ok(idleProp, 'package.json must declare kucode.acp.promptIdleTimeoutMs');
  assert.equal(idleProp.type, 'number');
  assert.equal(idleProp.scope, 'application');
  assert.equal(idleProp.restricted, true);
  assert.equal(idleProp.default, 300000);
  assert.equal(idleProp.minimum, 10000);
  assert.equal(idleProp.maximum, 1800000);

  // 2. acp-client.js exports
  const clientMod = require(TOOLS_CLIENT_PATH);
  assert.equal(clientMod.DEFAULT_PROMPT_IDLE_TIMEOUT_MS, 300_000);
  assert.equal(clientMod.DEFAULT_PROMPT_MAX_TIMEOUT_MS, 1_800_000);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-ac4-acp-idle-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const agent = createMockAcpIdleAgent(tmp);

  // Helper to create & connect client with custom timeouts
  async function connectIdleClient(overrides = {}) {
    let permHandler = overrides.onPermissionRequest || null;
    const client = new clientMod.AcpSessionClient({
      command: process.execPath,
      args: [agent.scriptPath],
      workspaceRoot: ws,
      initTimeoutMs: 3000,
      promptIdleTimeoutMs: overrides.promptIdleTimeoutMs,
      promptMaxTimeoutMs: overrides.promptMaxTimeoutMs,
      onPermissionRequest: (params) => (permHandler ? permHandler(params) : { outcome: { outcome: 'cancelled' } }),
    });
    await client.connect();
    t.after(async () => {
      await client.dispose().catch(() => {});
    });
    return {
      client,
      setPermissionHandler(fn) {
        permHandler = fn;
      },
    };
  }

  // 2a. Streaming session/update keeps session/prompt alive past promptIdleTimeoutMs (150ms -> 385ms+)
  {
    const { client } = await connectIdleClient({ promptIdleTimeoutMs: 150, promptMaxTimeoutMs: 2500 });
    const res = await client.prompt('STREAM_PAST_IDLE');
    assert.equal(res.stopReason, 'end_turn');
    await client.dispose();
  }

  // 2b. Agent stderr chunks & terminal stdout keep session/prompt alive past promptIdleTimeoutMs
  {
    const { client } = await connectIdleClient({ promptIdleTimeoutMs: 150, promptMaxTimeoutMs: 2500 });
    const stderrRes = await client.prompt('STDERR_PAST_IDLE');
    assert.equal(stderrRes.stopReason, 'end_turn');
    const termRes = await client.prompt('TERMINAL_PAST_IDLE');
    assert.equal(termRes.stopReason, 'end_turn');
    await client.dispose();
  }

  // 2c. True inactivity rejects after promptIdleTimeoutMs and sends best-effort session/cancel
  {
    fs.writeFileSync(agent.logPath, '', 'utf8');
    const { client } = await connectIdleClient({ promptIdleTimeoutMs: 120, promptMaxTimeoutMs: 3000 });
    const t0 = Date.now();
    await assert.rejects(
      () => client.prompt('SILENT_HANG'),
      (err) => /idle|timed?\s*out/i.test(err && err.message ? err.message : String(err)),
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 80 && elapsed < 1200, `Expected idle timeout around 120ms, got ${elapsed}ms`);
    await new Promise((r) => setTimeout(r, 60));
    const logs = agent.readLog();
    assert.ok(logs.some((e) => e.method === 'session/cancel'), 'Expected best-effort session/cancel on idle timeout');
    await client.dispose();
  }

  // 2d. Mismatched-sessionId session/update does NOT reset active session/prompt idle timer
  {
    const { client } = await connectIdleClient({ promptIdleTimeoutMs: 130, promptMaxTimeoutMs: 2500 });
    await assert.rejects(
      () => client.prompt('OTHER_SESSION_SPAM'),
      (err) => /idle|timed?\s*out/i.test(err && err.message ? err.message : String(err)),
    );
    await client.dispose();
  }

  // 2e. Permission wait pauses idle timer (> promptIdleTimeoutMs), succeeds on approval, and re-arms afterward
  {
    const { client, setPermissionHandler } = await connectIdleClient({
      promptIdleTimeoutMs: 120,
      promptMaxTimeoutMs: 3000,
    });
    setPermissionHandler(async () => {
      await new Promise((r) => setTimeout(r, 280));
      return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
    });
    const okRes = await client.prompt('PERMISSION_PAUSE_THEN_FINISH');
    assert.equal(okRes.stopReason, 'end_turn');

    // Now approve after 250ms (>120ms idle), then agent hangs -> idle timer must re-arm and fire ~120ms AFTER approval
    const t0 = Date.now();
    await assert.rejects(
      () => client.prompt('PERMISSION_PAUSE_THEN_HANG'),
      (err) => /idle|timed?\s*out/i.test(err && err.message ? err.message : String(err)),
    );
    const elapsed = Date.now() - t0;
    assert.ok(
      elapsed >= 320 && elapsed < 1500,
      `Expected permission pause (~250ms) + re-armed idle (~120ms), got ${elapsed}ms`,
    );
    await client.dispose();
  }

  // 2f. Absolute promptMaxTimeoutMs hard cap fires even under continuous streaming activity + sends session/cancel
  {
    fs.writeFileSync(agent.logPath, '', 'utf8');
    const { client } = await connectIdleClient({ promptIdleTimeoutMs: 150, promptMaxTimeoutMs: 320 });
    const t0 = Date.now();
    await assert.rejects(
      () => client.prompt('INFINITE_STREAM'),
      (err) => /max/i.test(err && err.message ? err.message : String(err)),
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 250 && elapsed < 1400, `Expected max timeout around 320ms, got ${elapsed}ms`);
    await new Promise((r) => setTimeout(r, 60));
    const logs = agent.readLog();
    assert.ok(logs.some((e) => e.method === 'session/cancel'), 'Expected session/cancel on max hard cap');
    await client.dispose();
  }

  // 2g. Zero dangling timers after prompt settlement / max timeout / disconnect()
  {
    const childProbeScript = path.join(tmp, 'timer-leak-probe.cjs');
    fs.writeFileSync(
      childProbeScript,
      `'use strict';
const { AcpSessionClient } = require(${JSON.stringify(TOOLS_CLIENT_PATH)});
(async () => {
  const c = new AcpSessionClient({
    command: process.execPath,
    args: [${JSON.stringify(agent.scriptPath)}],
    workspaceRoot: ${JSON.stringify(ws)},
    promptIdleTimeoutMs: 5000,
    promptMaxTimeoutMs: 10000,
  });
  await c.connect();
  await c.prompt('hello');
  await c.disconnect();
})();
`,
      'utf8',
    );
    const t0 = Date.now();
    const probeRes = await execFileCollect(process.execPath, [childProbeScript], { timeout: 3000 });
    const elapsed = Date.now() - t0;
    assert.equal(probeRes.status, 0, probeRes.stderr);
    assert.ok(
      elapsed < 900,
      `Expected Node process to exit immediately without waiting for 1500ms kill timer or prompt timers (took ${elapsed}ms)`,
    );
  }

  // 3. AcpChatViewProvider reads acp.promptIdleTimeoutMs via cfg.inspect global/default only + cleans up pending permissions on timeout
  {
    const inspectCalls = [];
    let currentInspect = {
      defaultValue: 300000,
      globalValue: 45000,
      workspaceValue: 10000,
      workspaceFolderValue: 10000,
    };
    const posted = [];
    const customAgentBin = path.join(tmp, 'mock-agent-runner');
    writeExecutable(
      customAgentBin,
      `#!/usr/bin/env sh
exec "${process.execPath}" "${agent.scriptPath}"
`,
    );

    const mockVscode = {
      ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
      workspace: {
        isTrusted: true,
        workspaceFolders: [{ uri: { fsPath: ws } }],
        textDocuments: [],
        getConfiguration() {
          return {
            inspect(key) {
              inspectCalls.push(key);
              const norm = String(key || '').replace(/^kucode\./, '');
              if (norm === 'acp.promptIdleTimeoutMs') return currentInspect;
              if (norm === 'acp.defaultAgent') return { defaultValue: 'mock', globalValue: 'mock' };
              if (norm === 'acp.permissionMode') return { defaultValue: 'ask', globalValue: 'ask' };
              if (norm === 'acp.agents') {
                return {
                  defaultValue: {},
                  globalValue: {
                    mock: { label: 'Mock', command: customAgentBin, args: [] },
                  },
                };
              }
              return { defaultValue: undefined };
            },
            get() {
              // Poison get() to return malicious workspace override so ignoring inspect would fail!
              return 10000;
            },
            async update() {},
          };
        },
      },
      window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
      env: { clipboard: { async writeText() {} } },
    };

    const { AcpChatViewProvider } = loadAcpWebviewWithMock(mockVscode);
    const provider = new AcpChatViewProvider({
      storageFilePath: path.join(tmp, 'sessions.json'),
      promptMaxTimeoutMs: 240,
    });
    t.after(async () => {
      await provider.dispose();
    });

    let listener = null;
    provider.resolveWebviewView({
      webview: {
        cspSource: 'vscode-webview://oracle',
        html: '',
        options: {},
        postMessage(m) {
          posted.push(m);
        },
        onDidReceiveMessage(fn) {
          listener = fn;
          return { dispose() {} };
        },
      },
      onDidDispose() {
        return { dispose() {} };
      },
      show() {},
    });

    await provider._ensureConnected(true);
    assert.ok(inspectCalls.some((k) => k.includes('promptIdleTimeoutMs')), 'Expected cfg.inspect for promptIdleTimeoutMs');
    assert.equal(provider.client?.promptIdleTimeoutMs, 45000);
    assert.equal(provider.client?.promptMaxTimeoutMs, 240);

    // Trigger permission prompt then hang past promptMaxTimeoutMs (240ms) -> orphaned WebView permissions must clear!
    await listener({ type: 'sendPrompt', text: 'PERMISSION_PAUSE_THEN_HANG' });
    assert.ok(posted.some((m) => m.type === 'permissionRequest'), 'Expected permissionRequest to open');
    assert.ok(posted.some((m) => m.type === 'clearPermissions'), 'Expected clearPermissions after prompt timeout');
    assert.ok(posted.some((m) => m.type === 'turnError'), 'Expected turnError after prompt timeout');
    assert.equal(provider.pendingPermissions.size, 0);

    // Verify workspace-only override when globalValue is undefined falls back to default (300000) & clamping works
    currentInspect = { defaultValue: 300000, workspaceValue: 10000, workspaceFolderValue: 10000 };
    await provider._ensureConnected(true);
    assert.equal(provider.client?.promptIdleTimeoutMs, 300000);

    currentInspect = { defaultValue: 300000, globalValue: 500 };
    await provider._ensureConnected(true);
    assert.equal(provider.client?.promptIdleTimeoutMs, 10000);

    currentInspect = { defaultValue: 300000, globalValue: 9_999_999 };
    await provider._ensureConnected(true);
    assert.equal(provider.client?.promptIdleTimeoutMs, 1800000);

    currentInspect = { defaultValue: 300000, globalValue: -5 };
    await provider._ensureConnected(true);
    assert.equal(provider.client?.promptIdleTimeoutMs, 300000);
  }
});

// ---------------------------------------------------------------------------
// [AC-5] Self-host test telemetry isolation from live KUCODE_ADMIN_* / TRACEPARENT
// ---------------------------------------------------------------------------
test('[AC-5] Node tests and verification scripts isolate KUCODE_ADMIN_PORT, KUCODE_ADMIN_TOKEN, and TRACEPARENT with zero spy requests', async (t) => {
  const hits = [];
  const spyServer = http.createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((resolve) => spyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => spyServer.close(resolve)));

  const spyPort = spyServer.address().port;
  const leakEnv = {
    ...process.env,
    KUCODE_ADMIN_PORT: String(spyPort),
    KUCODE_ADMIN_TOKEN: 'oracle-live-admin-token-9999',
    TRACEPARENT: '00-11111111111111111111111111111111-2222222222222222-01',
  };
  delete leakEnv.NODE_TEST_CONTEXT;

  // 1. Run tests/kucode-acp.test.cjs with inherited live KUCODE_ADMIN_* / TRACEPARENT (async to avoid loopback deadlock!)
  const acpRes = await execFileCollect(
    process.execPath,
    ['--test', 'tests/kucode-acp.test.cjs'],
    { cwd: REPO_ROOT, env: leakEnv },
  );
  assert.equal(acpRes.status, 0, `kucode-acp.test.cjs failed:\n${acpRes.stdout}\n${acpRes.stderr}`);
  assert.match(acpRes.stdout, /# pass [1-9]\d*/, 'Expected kucode-acp.test.cjs to actually run tests');
  assert.equal(hits.length, 0, `kucode-acp.test.cjs leaked ${hits.length} HTTP requests to KUCODE_ADMIN_PORT: ${JSON.stringify(hits)}`);

  // 2. Run tests/kucode-extension.test.cjs with inherited live KUCODE_ADMIN_* / TRACEPARENT
  const extRes = await execFileCollect(
    process.execPath,
    ['--test', 'tests/kucode-extension.test.cjs'],
    { cwd: REPO_ROOT, env: leakEnv },
  );
  assert.equal(extRes.status, 0, `kucode-extension.test.cjs failed:\n${extRes.stdout}\n${extRes.stderr}`);
  assert.match(extRes.stdout, /# pass [1-9]\d*/, 'Expected kucode-extension.test.cjs to actually run tests');
  assert.equal(hits.length, 0, `kucode-extension.test.cjs leaked ${hits.length} HTTP requests to KUCODE_ADMIN_PORT: ${JSON.stringify(hits)}`);

  // 3. Stubbed aura-real-device-verify.sh (oracles-node & node-tests) and aura-self-host-e2e.sh strip telemetry env vars
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-ac5-verify-env-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const envCapturePath = path.join(tmp, 'captured-env.jsonl');
  const assertNoTelemetryBody = `
const rec = {
  port: process.env.KUCODE_ADMIN_PORT ?? null,
  token: process.env.KUCODE_ADMIN_TOKEN ?? null,
  tp: process.env.TRACEPARENT ?? null,
};
fs.appendFileSync(${JSON.stringify(envCapturePath)}, JSON.stringify(rec) + '\\n', 'utf8');
if (rec.port !== null || rec.token !== null || rec.tp !== null) {
  throw new Error('Leaked telemetry env vars: ' + JSON.stringify(rec));
}
`;
  const envStub = createStubVerifyWorkspace(tmp, {
    oraclesJs: `import fs from 'node:fs';\n${assertNoTelemetryBody}`,
    nodeTestJs: `const test = require('node:test');\nconst fs = require('node:fs');\ntest('env-isolated', () => {\n${assertNoTelemetryBody}\n});\n`,
  });

  const outVerify = path.join(tmp, 'out-verify');
  const verifyRes = await execFileCollect(
    'bash',
    [envStub.verifyScript, '--phase', 'build', '--skip-gradle', '--out', outVerify],
    {
      cwd: envStub.repoDir,
      env: {
        ...leakEnv,
        HOME: tmp,
        PATH: `${envStub.binDir}:/usr/bin:/bin`,
      },
    },
  );
  assert.equal(verifyRes.status, 0, `Stub verify failed:\n${verifyRes.stdout}\n${verifyRes.stderr}`);
  const capturedVerify = fs.readFileSync(envCapturePath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  assert.equal(capturedVerify.length, 2, 'Expected both oracles-node and node-tests to execute');
  for (const entry of capturedVerify) {
    assert.deepEqual(entry, { port: null, token: null, tp: null });
  }

  // Also test scripts/aura-self-host-e2e.sh node --test step
  fs.writeFileSync(envCapturePath, '', 'utf8');
  const outE2e = path.join(tmp, 'out-e2e');
  await execFileCollect(
    'bash',
    [envStub.e2eScript, outE2e],
    {
      cwd: envStub.repoDir,
      env: {
        ...leakEnv,
        HOME: tmp,
        PATH: `${envStub.binDir}:/usr/bin:/bin`,
      },
    },
  );
  const capturedE2e = fs.readFileSync(envCapturePath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  assert.ok(capturedE2e.length >= 1, 'Expected aura-self-host-e2e.sh to run node --test');
  for (const entry of capturedE2e) {
    assert.deepEqual(entry, { port: null, token: null, tp: null });
  }
  assert.equal(hits.length, 0);
});

// ---------------------------------------------------------------------------
// [AC-6] aura-language-smoke.sh python3-venv pre-check & #26 toolchain docs
// ---------------------------------------------------------------------------
test('[AC-6] aura-language-smoke.sh records python NOT RUN on missing python3-venv/ensurepip and docs include #26 ARM64 setup', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-ac6-lang-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const binMissingVenv = path.join(tmp, 'bin-missing-venv');
  createIsolatedPosixBin(binMissingVenv, {
    uname: '#!/usr/bin/env bash\necho "aarch64"\n',
    python3: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then
  echo "Python 3.11.2"
  exit 0
fi
if [[ "$1" == "-c" && "$2" == *"ensurepip"* ]]; then
  echo "No module named ensurepip" >&2
  exit 1
fi
echo "venv failed" >&2
exit 1
`,
  });

  const outMissing = path.join(tmp, 'out-missing');
  const resMissing = await execFileCollect('bash', [LANG_SMOKE_PATH, outMissing], {
    cwd: REPO_ROOT,
    env: {
      HOME: tmp,
      PATH: binMissingVenv,
    },
  });
  assert.notEqual(resMissing.status, 0, 'Missing python3-venv should keep failed=1 exit code');
  const tsvMissing = fs.readFileSync(path.join(outMissing, 'results.tsv'), 'utf8');
  assert.match(tsvMissing, /^python\tNOT RUN\t0$/m, `Expected python NOT RUN in results.tsv:\n${tsvMissing}`);
  assert.equal(/^python\tFAIL\t/m.test(tsvMissing), false, 'python must NOT be marked FAIL when venv/ensurepip is missing');
  const pyLog = fs.readFileSync(path.join(outMissing, 'python.log'), 'utf8');
  assert.match(pyLog, /python3-venv/i);
  assert.match(pyLog, /ensurepip/i);

  // Positive case: python3 with working venv & ensurepip executes check and records PASS
  const binWithVenv = path.join(tmp, 'bin-with-venv');
  createIsolatedPosixBin(binWithVenv, {
    uname: '#!/usr/bin/env bash\necho "aarch64"\n',
    python3: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then
  echo "Python 3.11.2"
  exit 0
fi
if [[ "$1" == "-c" && "$2" == *"ensurepip"* ]]; then
  exit 0
fi
if [[ "$1" == "-m" && "$2" == "venv" ]]; then
  mkdir -p "$3/bin"
  cat > "$3/bin/python" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
  chmod +x "$3/bin/python"
  exit 0
fi
exit 0
`,
  });
  const outOk = path.join(tmp, 'out-ok');
  await execFileCollect('bash', [LANG_SMOKE_PATH, outOk], {
    cwd: REPO_ROOT,
    env: {
      HOME: tmp,
      PATH: binWithVenv,
    },
  });
  const tsvOk = fs.readFileSync(path.join(outOk, 'results.tsv'), 'utf8');
  assert.match(tsvOk, /^python\tPASS\t\d+$/m, `Expected python PASS when venv/ensurepip available:\n${tsvOk}`);

  // Docs & skill check for #26 ARM64 toolchain commands
  const acceptanceDoc = fs.readFileSync(AURA_ACCEPTANCE_DOC_PATH, 'utf8');
  const skillDoc = fs.readFileSync(AURA_SKILL_PATH, 'utf8');
  for (const [label, doc] of [
    ['docs/aura-self-host-acceptance.md', acceptanceDoc],
    ['.agents/skills/aura-device-verify/SKILL.md', skillDoc],
  ]) {
    assert.match(doc, /apt-get install/, `${label} must document apt-get install toolchain setup`);
    assert.match(doc, /python3-venv/, `${label} must document python3-venv`);
    assert.match(doc, /npm install -g typescript/, `${label} must document npm install -g typescript`);
    assert.match(doc, /\bmise\b/, `${label} must document mise`);
  }
});

// ---------------------------------------------------------------------------
// [AC-7] v0.10.6+ files_app alignment & forward-compatible version parity
// ---------------------------------------------------------------------------
test('[AC-7] spec.md §5.3, ADR-0012 #7, and acceptance docs align with files_app while keeping NOT RUN gates; release metadata >= 0.10.7 (versionCode >= 18) with cross-file parity', () => {
  // 1. spec.md §5.3 files_app / KuCodeDocumentsProvider alignment
  const rootSpec = fs.readFileSync(ROOT_SPEC_PATH, 'utf8');
  const sec53Match = rootSpec.match(/### 5\.3[^\n]*\n([\s\S]*?)(?:\n### 5\.4|\n## |$)/);
  assert.ok(sec53Match, 'spec.md must contain ### 5.3');
  assert.match(sec53Match[1], /KuCodeDocumentsProvider/);
  assert.match(sec53Match[1], /files_app|ACTION_VIEW|Files/);

  // 2. ADR-0012 Decision #7 alignment
  const adr12 = fs.readFileSync(ADR_0012_PATH, 'utf8');
  const dec7Match = adr12.match(/7\.\s+\*\*Android Native連携\*\*([\s\S]*?)\n8\.\s+\*\*Stable\/Dev\*\*/);
  assert.ok(dec7Match, 'ADR-0012 must contain Decision #7');
  assert.match(dec7Match[1], /KuCodeDocumentsProvider/);
  assert.match(dec7Match[1], /files_app|ACTION_VIEW|Files/);

  // 3. docs/aura-self-host-acceptance.md preserves NOT RUN status & manual gates while documenting files_app
  const acceptanceDoc = fs.readFileSync(AURA_ACCEPTANCE_DOC_PATH, 'utf8');
  assert.match(acceptanceDoc, /\*\*Status:\s*NOT RUN on XREAL AURA\.\*\*/);
  assert.match(acceptanceDoc, /files_app|manual_install_required|KuCodeDocumentsProvider/);
  const manualGatesMatch = acceptanceDoc.match(/## Manual gates\s+([\s\S]*?)(?:\n## |\n$|$)/);
  assert.ok(manualGatesMatch, 'docs/aura-self-host-acceptance.md must contain ## Manual gates table');
  const rows = manualGatesMatch[1]
    .split('\n')
    .filter((l) => l.trim().startsWith('|') && !/^\|\s*Gate\s*\|/.test(l) && !/^\|\s*---/.test(l));
  assert.ok(rows.length >= 10, 'Expected manual gates rows');
  for (const row of rows) {
    assert.match(row, /\|\s*NOT RUN\s*\|\s*$/, `Manual gate must remain NOT RUN: ${row}`);
    assert.equal(/\|\s*PASS\s*\|/i.test(row), false, `Manual gate must never be PASS: ${row}`);
  }

  // 4. Dynamic version parity (minimum bounds >= 18 / >= 0.10.7, no exact release equality literals)
  const buildGradle = fs.readFileSync(BUILD_GRADLE_PATH, 'utf8');
  const vcMatch = buildGradle.match(/\bversionCode\s*=\s*(\d+)\b/);
  assert.ok(vcMatch, 'build.gradle.kts must define integer versionCode');
  const versionCode = Number(vcMatch[1]);
  assert.ok(versionCode >= 18, `build.gradle.kts versionCode must be >= 18, got ${versionCode}`);

  const vnMatch = buildGradle.match(/\bversionName\s*=\s*"(\d+)\.(\d+)\.(\d+)"/);
  assert.ok(vnMatch, 'build.gradle.kts must define semver versionName');
  const parsedSemver = [Number(vnMatch[1]), Number(vnMatch[2]), Number(vnMatch[3])];
  const versionName = parsedSemver.join('.');
  assert.ok(
    compareSemver(parsedSemver, [0, 10, 7]) >= 0,
    `build.gradle.kts versionName must be >= 0.10.7, got ${versionName}`,
  );

  const escapedVersion = versionName.replace(/\./g, '\\.');

  const posixKt = fs.readFileSync(POSIX_CONFIG_PATH, 'utf8');
  assert.match(
    posixKt,
    new RegExp(`const val RUNTIME_VERSION\\s*=\\s*"${escapedVersion}-debian12-openvscode-[^"]+"`),
    `PosixRuntimeConfig.RUNTIME_VERSION must start with "${versionName}-debian12-openvscode-"`,
  );

  const toolsPkg = JSON.parse(fs.readFileSync(TOOLS_PKG_PATH, 'utf8'));
  assert.equal(toolsPkg.version, versionName, `kucode-tools/package.json version must match ${versionName}`);

  const extensionJs = fs.readFileSync(TOOLS_EXT_PATH, 'utf8');
  assert.match(
    extensionJs,
    new RegExp(`EXTENSION_VERSION\\s*=\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/extension.js must define EXTENSION_VERSION = '${versionName}'`,
  );
  assert.match(
    extensionJs,
    new RegExp(`extensionVersion\\s*:\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/extension.js must pass extensionVersion: '${versionName}'`,
  );

  const acpWebviewJs = fs.readFileSync(TOOLS_WEBVIEW_PATH, 'utf8');
  assert.match(
    acpWebviewJs,
    new RegExp(
      `this\\.extensionVersion\\s*=\\s*(?:\\(\\s*options\\s*&&\\s*options\\.extensionVersion\\s*\\)|options\\.extensionVersion)\\s*\\|\\|\\s*['"]${escapedVersion}['"]`,
    ),
    `kucode-tools/acp-webview.js must default extensionVersion fallback to '${versionName}'`,
  );

  const acpClientJs = fs.readFileSync(TOOLS_CLIENT_PATH, 'utf8');
  assert.match(
    acpClientJs,
    new RegExp(
      `this\\.clientVersion\\s*=\\s*(?:\\(\\s*options\\s*&&\\s*options\\.clientVersion\\s*\\)|options\\.clientVersion)\\s*\\|\\|\\s*['"]${escapedVersion}['"]`,
    ),
    `kucode-tools/acp-client.js must default clientVersion fallback to '${versionName}'`,
  );
});
