'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const Module = require('node:module');
const root = '../android/app/src/main/assets/';
const {
  main,
  findTool,
  resolveJavaHome,
  build,
  checkWatcher,
  checkPty,
  doctor,
  renderDoctorMarkdown,
  runLogs,
} = require(root + 'kucode-cli.cjs');

async function withMockHostServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const previousPort = process.env.KUCODE_ADMIN_PORT;
  const previousToken = process.env.KUCODE_ADMIN_TOKEN;
  process.env.KUCODE_ADMIN_PORT = String(server.address().port);
  process.env.KUCODE_ADMIN_TOKEN = 'test-token';
  try {
    return await fn(server.address().port);
  } finally {
    if (previousPort === undefined) delete process.env.KUCODE_ADMIN_PORT;
    else process.env.KUCODE_ADMIN_PORT = previousPort;
    if (previousToken === undefined) delete process.env.KUCODE_ADMIN_TOKEN;
    else process.env.KUCODE_ADMIN_TOKEN = previousToken;
    await new Promise(resolve => server.close(resolve));
  }
}

test('CLI uses authenticated versioned request, handles pending/cancel exit codes, and rejects version mismatch', async () => {
  await withMockHostServer((req, res) => {
    assert.equal(req.headers['x-kucode-token'], 'test-token');
    if (req.url === '/api/v1/android/operations/test-id') {
      res.end(JSON.stringify({version: 1, operationId: 'test-id', state: 'awaiting_user'}));
    } else if (req.url === '/api/v1/android/cancel') {
      res.end(JSON.stringify({version: 1, operationId: 'test-id', state: 'cancelled', message: 'Cancelled by caller'}));
    } else if (req.url === '/api/v1/android/capabilities') {
      res.end(JSON.stringify({version: 2, canInstall: true}));
    } else {
      res.statusCode = 403;
      res.end('Forbidden');
    }
  }, async () => {
    const pending = await main(['android', 'operation-status', 'test-id']);
    assert.equal(pending.result.state, 'awaiting_user');
    assert.equal(pending.exit, 10);

    // Successful cancellation must return exit code 0, not 1
    const cancelled = await main(['android', 'cancel', 'test-id']);
    assert.equal(cancelled.result.state, 'cancelled');
    assert.equal(cancelled.exit, 0);

    // Unsupported bridge API version must fail clearly
    await assert.rejects(() => main(['android', 'capabilities']), /Unsupported Android host bridge version/);

    // Non-JSON HTTP errors must surface status code
    await assert.rejects(() => main(['android', 'launch', 'com.example.app']), /HTTP 403/);
  });
});

test('kucode build strips admin token from child env and posts start/end telemetry events', async () => {
  const events = [];
  await withMockHostServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/event') {
        events.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      }
      res.end('ok');
    });
  }, async () => {
    const code = await build(['--', process.execPath, '-e',
      'if (process.env.KUCODE_ADMIN_TOKEN || process.env.KUCODE_ADMIN_PORT) process.exit(42);']);
    assert.equal(code, 0);
  });
  assert.equal(events.length, 2);
  assert.equal(events[0].source, 'selfhost.build');
  assert.match(events[0].msg, /^start tool=/);
  assert.match(events[1].msg, /^end tool=.*exit=0 elapsedMs=/);
});

test('SDK doctor inspects paths without running commands', async () => {
  const {result} = await main(['sdk', 'doctor']);
  assert.equal(result.architecture, process.arch);
  assert.equal(typeof result.tools, 'object');
  assert.ok(Array.isArray(result.platforms));
  assert.equal(findTool('unlikely-nonexistent-kucode-cli'), null);
});

test('resolveJavaHome handles env override, javac/java realpath derivation, guards, defaultJavaHome fallback, and unknown', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-javahome-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));

  const missingDefault = path.join(base, 'no-such-default-java');

  const jdkJavac = path.join(base, 'jdk-javac');
  fs.mkdirSync(path.join(jdkJavac, 'bin'), {recursive: true});
  fs.writeFileSync(path.join(jdkJavac, 'release'), 'JAVA_VERSION="17"\n');
  const javacReal = path.join(jdkJavac, 'bin', 'javac');
  fs.writeFileSync(javacReal, '#!/bin/sh\n', {mode: 0o755});

  const jdkJava = path.join(base, 'jdk-java');
  fs.mkdirSync(path.join(jdkJava, 'bin'), {recursive: true});
  fs.writeFileSync(path.join(jdkJava, 'release'), 'JAVA_VERSION="21"\n');
  const javaReal = path.join(jdkJava, 'bin', 'java');
  fs.writeFileSync(javaReal, '#!/bin/sh\n', {mode: 0o755});

  // 1. Trimmed env.JAVA_HOME overrides tools and defaults
  assert.equal(
    resolveJavaHome(
      {javac: {real: javacReal}, java: {real: javaReal}},
      {JAVA_HOME: '  /custom/jdk-home  '},
      {defaultJavaHome: missingDefault},
    ),
    '/custom/jdk-home',
  );

  // Whitespace-only JAVA_HOME falls through to tool derivation
  assert.equal(
    resolveJavaHome(
      {javac: {real: javacReal}, java: {real: javaReal}},
      {JAVA_HOME: '   '},
      {defaultJavaHome: missingDefault},
    ),
    jdkJavac,
  );

  // 2. Falls back from javac to java when javac is absent or lacks release file
  const noReleaseJdk = path.join(base, 'no-release-jdk');
  fs.mkdirSync(path.join(noReleaseJdk, 'bin'), {recursive: true});
  const noReleaseJavac = path.join(noReleaseJdk, 'bin', 'javac');
  fs.writeFileSync(noReleaseJavac, '#!/bin/sh\n', {mode: 0o755});
  assert.equal(
    resolveJavaHome(
      {javac: {real: noReleaseJavac}, java: {real: javaReal}},
      {},
      {defaultJavaHome: missingDefault},
    ),
    jdkJava,
  );

  // 3. Guards: non-bin parent, directory named release, relative path, and root '/' are rejected
  const nonBinDir = path.join(base, 'non-bin-jdk');
  fs.mkdirSync(path.join(nonBinDir, 'tools'), {recursive: true});
  fs.writeFileSync(path.join(nonBinDir, 'release'), 'JAVA_VERSION="17"\n');
  const nonBinJavac = path.join(nonBinDir, 'tools', 'javac');
  fs.writeFileSync(nonBinJavac, '#!/bin/sh\n', {mode: 0o755});

  const dirReleaseJdk = path.join(base, 'dir-release-jdk');
  fs.mkdirSync(path.join(dirReleaseJdk, 'bin'), {recursive: true});
  fs.mkdirSync(path.join(dirReleaseJdk, 'release'), {recursive: true});
  const dirReleaseJava = path.join(dirReleaseJdk, 'bin', 'java');
  fs.writeFileSync(dirReleaseJava, '#!/bin/sh\n', {mode: 0o755});

  assert.equal(
    resolveJavaHome(
      {javac: {real: nonBinJavac}, java: {real: dirReleaseJava}},
      {},
      {defaultJavaHome: missingDefault},
    ),
    'unknown',
  );
  assert.equal(
    resolveJavaHome(
      {javac: {real: '/bin/javac'}, java: {real: 'relative/bin/java'}},
      {},
      {defaultJavaHome: missingDefault},
    ),
    'unknown',
  );

  // 4. defaultJavaHome fallback requires release file + executable bin/java file
  const validDefault = path.join(base, 'default-java');
  fs.mkdirSync(path.join(validDefault, 'bin'), {recursive: true});
  fs.writeFileSync(path.join(validDefault, 'release'), 'JAVA_VERSION="17"\n');
  const validDefaultJava = path.join(validDefault, 'bin', 'java');
  fs.writeFileSync(validDefaultJava, '#!/bin/sh\n', {mode: 0o755});
  assert.equal(resolveJavaHome({}, {}, {defaultJavaHome: validDefault}), validDefault);

  // Non-executable bin/java in defaultJavaHome is rejected
  const nonExecDefault = path.join(base, 'nonexec-default-java');
  fs.mkdirSync(path.join(nonExecDefault, 'bin'), {recursive: true});
  fs.writeFileSync(path.join(nonExecDefault, 'release'), 'JAVA_VERSION="17"\n');
  const nonExecJava = path.join(nonExecDefault, 'bin', 'java');
  fs.writeFileSync(nonExecJava, '#!/bin/sh\n', {mode: 0o644});
  fs.chmodSync(nonExecJava, 0o644);
  assert.equal(resolveJavaHome({}, {}, {defaultJavaHome: nonExecDefault}), 'unknown');

  // Missing release file in defaultJavaHome is rejected
  const noReleaseDefault = path.join(base, 'norelease-default-java');
  fs.mkdirSync(path.join(noReleaseDefault, 'bin'), {recursive: true});
  fs.writeFileSync(path.join(noReleaseDefault, 'bin', 'java'), '#!/bin/sh\n', {mode: 0o755});
  assert.equal(resolveJavaHome({}, {}, {defaultJavaHome: noReleaseDefault}), 'unknown');

  // 5. Null/empty inputs return 'unknown' when defaultJavaHome is missing
  assert.equal(resolveJavaHome(null, null, {defaultJavaHome: missingDefault}), 'unknown');
});

test('sdk doctor sets javaHome from resolveJavaHome using symlinked tool realpath and JAVA_HOME env', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-doctor-javahome-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));

  const jdkDir = path.join(base, 'jdk-17');
  const jdkBin = path.join(jdkDir, 'bin');
  const pathBin = path.join(base, 'usr-bin');
  fs.mkdirSync(jdkBin, {recursive: true});
  fs.mkdirSync(pathBin, {recursive: true});
  fs.writeFileSync(path.join(jdkDir, 'release'), 'JAVA_VERSION="17.0.10"\n');
  const realJava = path.join(jdkBin, 'java');
  fs.writeFileSync(realJava, '#!/bin/sh\nexit 1\n', {mode: 0o755});
  fs.symlinkSync(realJava, path.join(pathBin, 'java'));

  const prevPath = process.env.PATH;
  const prevJavaHome = process.env.JAVA_HOME;
  t.after(() => {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevJavaHome === undefined) delete process.env.JAVA_HOME;
    else process.env.JAVA_HOME = prevJavaHome;
  });

  process.env.PATH = pathBin;
  delete process.env.JAVA_HOME;
  const derived = await main(['sdk', 'doctor']);
  assert.equal(derived.result.javaHome, fs.realpathSync(jdkDir));
  assert.equal(derived.result.tools.java.real, fs.realpathSync(realJava));

  process.env.JAVA_HOME = ' /opt/override-jdk ';
  const overridden = await main(['sdk', 'doctor']);
  assert.equal(overridden.result.javaHome, '/opt/override-jdk');
});

test('Android extension detects nested projects, registers tasks/commands, checks API version, and retries launch', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-android-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));

  const registeredCommands = new Map();
  let registeredTaskProvider = null;
  const contexts = new Map();
  const mockVscode = {
    ProgressLocation: {Notification: 15},
    Task: class Task {
      constructor(definition, scope, name, source, execution) {
        this.definition = definition;
        this.scope = scope;
        this.name = name;
        this.source = source;
        this.execution = execution;
      }
    },
    ProcessExecution: class ProcessExecution {
      constructor(processPath, args, options) {
        this.process = processPath;
        this.args = args;
        this.options = options;
      }
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{uri: {fsPath: base}}],
      onDidChangeWorkspaceFolders() { return {dispose() {}}; },
      onDidGrantWorkspaceTrust() { return {dispose() {}}; },
      createFileSystemWatcher() {
        return {
          onDidCreate() { return {dispose() {}}; },
          onDidDelete() { return {dispose() {}}; },
          dispose() {},
        };
      },
    },
    tasks: {
      registerTaskProvider(type, provider) {
        registeredTaskProvider = {type, provider};
        return {dispose() {}};
      },
    },
    commands: {
      executeCommand(cmd, key, val) {
        if (cmd === 'setContext') contexts.set(key, val);
      },
      registerCommand(id, fn) {
        registeredCommands.set(id, fn);
        return {dispose() {}};
      },
    },
    window: {
      createOutputChannel() { return {appendLine() {}, show() {}, dispose() {}}; },
      showErrorMessage() {},
      withProgress(_opts, taskFn) {
        return taskFn({report() {}}, {isCancellationRequested: false});
      },
    },
  };

  const extPath = require.resolve(root + 'kucode-android/extension.js');
  delete require.cache[extPath];
  const oldLoad = Module._load;
  Module._load = function(name, ...args) { return name === 'vscode' ? mockVscode : oldLoad.call(this, name, ...args); };
  let ext;
  try { ext = require(extPath); }
  finally { Module._load = oldLoad; }

  // 1. Non-Android Gradle project is ignored; nested monorepo project (depth 2) is detected
  fs.writeFileSync(path.join(base, 'gradlew'), '');
  fs.writeFileSync(path.join(base, 'build.gradle.kts'), 'plugins { java }');
  assert.equal(ext.androidProject(base), false);
  fs.writeFileSync(path.join(base, 'build.gradle.kts'), 'plugins { id("com.android.application") }');
  assert.equal(ext.androidProject(base), true);
  const nested = path.join(base, 'kucode', 'android');
  fs.mkdirSync(nested, {recursive: true});
  fs.renameSync(path.join(base, 'gradlew'), path.join(nested, 'gradlew'));
  fs.renameSync(path.join(base, 'build.gradle.kts'), path.join(nested, 'build.gradle.kts'));
  assert.deepEqual(ext.findAndroidRoots(base), [nested]);

  // 2. Gradle args include low-memory flags and optional ARM64 aapt2 override
  assert.deepEqual(ext.gradleArgs(['assembleDebug'], {}), ['--no-daemon', '--max-workers=2', 'assembleDebug']);
  assert.deepEqual(
    ext.gradleArgs(['assembleDebug'], {KUCODE_AAPT2: '/root/Android/Sdk/build-tools/36.0.0/aapt2'}),
    ['--no-daemon', '--max-workers=2', '-Pandroid.aapt2FromMavenOverride=/root/Android/Sdk/build-tools/36.0.0/aapt2', 'assembleDebug'],
  );

  // 3. Extension activates, registers all manifest commands and TaskProvider
  const pkgManifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, root + 'kucode-android/package.json'), 'utf8'));
  const context = {subscriptions: []};
  ext.activate(context);
  assert.equal(contexts.get('kucodeAndroid.project'), true);
  for (const cmd of pkgManifest.contributes.commands) {
    assert.ok(registeredCommands.has(cmd.command), 'Missing registered command: ' + cmd.command);
  }
  assert.equal(registeredTaskProvider.type, 'kucodeAndroid');
  const provided = registeredTaskProvider.provider.provideTasks();
  assert.equal(provided.length, 2);
  assert.deepEqual(provided.map(t => t.definition.task), ['assembleDebug', 'testDebugUnitTest']);

  // 4. cli() rejects mismatched host bridge API versions cleanly
  await assert.rejects(
    () => ext.cli(['android', 'capabilities'], (_bin, _args, _opts, cb) => cb(null, JSON.stringify({version: 99}))),
    /Unsupported host bridge API/,
  );

  // 5. launchWithRetry retries transient focus errors and succeeds once KuCode regains focus
  let attempts = 0;
  const launched = await ext.launchWithRetry('dev.koduki.kucode.debug', async () => {
    attempts++;
    if (attempts < 3) throw new Error('Keep KuCode foreground');
    return {version: 1, state: 'launched'};
  }, {maxAttempts: 5, delayMs: 1});
  assert.equal(attempts, 3);
  assert.equal(launched.state, 'launched');
});

test('Android extension installApk handles manual_install_required Files-app delegation cleanly', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-android-install-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));

  const infoMessages = [];
  const cliCalls = [];
  const apkPath = path.join(base, 'app-debug.apk');
  fs.writeFileSync(apkPath, 'apk');

  const mockVscode = {
    Uri: {file: (fsPath) => ({fsPath})},
    ProgressLocation: {Notification: 15},
    workspace: {
      isTrusted: true,
      workspaceFolders: [{uri: {fsPath: base}}],
      onDidChangeWorkspaceFolders() { return {dispose() {}}; },
      onDidGrantWorkspaceTrust() { return {dispose() {}}; },
      createFileSystemWatcher() {
        return {
          onDidCreate() { return {dispose() {}}; },
          onDidDelete() { return {dispose() {}}; },
          dispose() {},
        };
      },
    },
    tasks: {registerTaskProvider() { return {dispose() {}}; }},
    commands: {executeCommand() {}, registerCommand() { return {dispose() {}}; }},
    window: {
      createOutputChannel() { return {appendLine() {}, show() {}, dispose() {}}; },
      async showOpenDialog() { return [{fsPath: apkPath}]; },
      async showInformationMessage(msg) { infoMessages.push(msg); },
      showErrorMessage() {},
      withProgress() { throw new Error('withProgress must not be called for manual_install_required'); },
    },
  };

  const extPath = require.resolve(root + 'kucode-android/extension.js');
  delete require.cache[extPath];
  const oldLoad = Module._load;
  Module._load = function(name, ...args) { return name === 'vscode' ? mockVscode : oldLoad.call(this, name, ...args); };
  let ext;
  try { ext = require(extPath); }
  finally { Module._load = oldLoad; }

  const pkg = await ext.installApk({root: base}, async (args) => {
    cliCalls.push(args);
    assert.deepEqual(args, ['android', 'install', apkPath]);
    return {
      version: 1,
      state: 'manual_install_required',
      installMode: 'files_app',
      filesAppPath: 'KuCode/app-debug.apk',
      workspacePath: '/workspace/app-debug.apk',
      filesAppOpened: true,
      message: 'Open Android Files -> KuCode/app-debug.apk and tap the APK to install.',
    };
  });

  assert.equal(pkg, null);
  assert.equal(cliCalls.length, 1);
  assert.equal(infoMessages.length, 1);
  assert.match(infoMessages[0], /KuCode\/app-debug\.apk/);
});

test('checkWatcher rejects unrelated watcher events, preserves user files, and supports concurrent probe runs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-watcher-unit-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  fs.writeFileSync(path.join(dir, 'keep'), 'user data');
  let closed = false;
  const unrelatedWatcher = {
    async subscribe(rootDir, onEvent) {
      onEvent(null, [{type: 'create', path: path.join(rootDir, 'other')}]);
      return {async unsubscribe() { closed = true; }};
    },
  };
  await assert.rejects(() => checkWatcher(unrelatedWatcher, dir, 40), /timed out: no create event/i);
  assert.equal(closed, true);
  assert.deepEqual(fs.readdirSync(dir), ['keep']);
  assert.equal(fs.readFileSync(path.join(dir, 'keep'), 'utf8'), 'user data');

  // Two simultaneous runs in the same workspace clean up only their own markers
  const concurrentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-watcher-concurrent-'));
  t.after(() => fs.rmSync(concurrentDir, {recursive: true, force: true}));
  const liveMockWatcher = {
    async subscribe(rootDir, onEvent) {
      const seen = new Set();
      const iv = setInterval(() => {
        for (const name of fs.readdirSync(rootDir)) {
          if (name.startsWith('.kucode-watch-') && !seen.has(name)) {
            seen.add(name);
            onEvent(null, [{type: 'create', path: path.join(rootDir, name)}]);
          }
        }
      }, 5);
      return {
        async unsubscribe() {
          clearInterval(iv);
        },
      };
    },
  };
  await Promise.all([checkWatcher(liveMockWatcher, concurrentDir, 1500), checkWatcher(liveMockWatcher, concurrentDir, 1500)]);
  assert.deepEqual(fs.readdirSync(concurrentDir), []);
});

test('checkPty rejects raw input echo without resized stty size and kills PTY on completion and timeout', async () => {
  let echoData;
  let echoKilled = false;
  const echoOnlyTerminal = {
    onData(handler) { echoData = handler; return {dispose() {}}; },
    resize() {},
    write(input) { if (echoData) echoData(input); },
    kill() { echoKilled = true; },
  };
  await assert.rejects(() => checkPty({spawn: () => echoOnlyTerminal}, 50), /acknowledgement missing|timed out/i);
  assert.equal(echoKilled, true);

  let happyKilled = 0;
  let resizedTo = null;
  const validPty = {
    spawn() {
      let cb = null;
      let cols = 80;
      let rows = 24;
      return {
        onData(fn) { cb = fn; return {dispose() {}}; },
        resize(c, r) { cols = c; rows = r; resizedTo = {cols: c, rows: r}; },
        write(input) {
          const m = String(input).match(/echo '([^']+)'/);
          setTimeout(() => {
            if (cb) {
              cb(`${rows} ${cols}\r\n`);
              if (m) cb(`${m[1]}\r\n`);
            }
          }, 5);
        },
        kill() { happyKilled++; },
      };
    },
  };
  await checkPty(validPty, 1500);
  assert.deepEqual(resizedTo, {cols: 100, rows: 30});
  assert.equal(happyKilled, 1);
});

const nativeModulesDir = process.env.KUCODE_NATIVE_MODULES;
if (nativeModulesDir) {
  test('OpenVSCode native node-pty and @parcel/watcher round trip', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-native-probes-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    await checkPty(require(path.join(nativeModulesDir, 'node-pty')));
    const watcher = require(path.join(nativeModulesDir, '@parcel/watcher'));
    await Promise.all([checkWatcher(watcher, dir), checkWatcher(watcher, dir)]);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

test('kucode doctor runs runtime checks, cleans bind-mount sentinels, emits telemetry span/event, and renders markdown without token leaks', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-doctor-unit-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));

  const fakeBin = path.join(tmp, 'openvscode-server');
  fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  fs.chmodSync(fakeBin, 0o755);
  const mountDir = path.join(tmp, 'mount');
  fs.mkdirSync(mountDir, {recursive: true});
  const caPath = path.join(tmp, 'ca.crt');
  fs.writeFileSync(caPath, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n', 'utf8');

  const stubPty = {
    spawn() {
      let cb = null;
      return {
        onData(fn) { cb = fn; return {dispose() {}}; },
        resize() {},
        write(str) {
          const m = String(str).match(/echo '([^']+)'/);
          setTimeout(() => { if (cb) cb(`30 100\r\n${m ? m[1] : ''}\r\n`); }, 5);
        },
        kill() {},
      };
    },
  };
  const stubWatcher = {
    async subscribe(rootDir, onEvent) {
      const iv = setInterval(() => {
        const f = fs.readdirSync(rootDir).find(n => n.startsWith('.kucode-watch-'));
        if (f) {
          clearInterval(iv);
          onEvent(null, [{type: 'create', path: path.join(rootDir, f)}]);
        }
      }, 5);
      return {async unsubscribe() { clearInterval(iv); }};
    },
  };

  const events = [];
  const spans = [];
  await withMockHostServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/host-status') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({state: 'READY'}));
      } else if (req.url === '/event') {
        events.push(JSON.parse(raw));
        res.end('ok');
      } else if (req.url === '/span') {
        spans.push(JSON.parse(raw));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ok: true}));
      } else {
        res.statusCode = 404;
        res.end('not found');
      }
    });
  }, async () => {
    const report = await doctor(['--runtime-only'], {
      openvscodeBin: fakeBin,
      ptyModule: stubPty,
      watcherModule: stubWatcher,
      workspaceDir: tmp,
      mountDirs: [mountDir],
      caCertPath: caPath,
    });
    assert.equal(report.ok, true);
    assert.equal(report.summary.fail, 0);
    assert.deepEqual(fs.readdirSync(mountDir), []);
    const md = renderDoctorMarkdown(report);
    assert.ok(md.startsWith('# KuCode Environment & Runtime Doctor'));
    assert.equal(md.includes('test-token'), false);
  });

  assert.ok(events.some(e => e.source === 'kucode.doctor' && e.level === 'INFO'));
  assert.ok(spans.some(s => s.name === 'kucode.doctor' && s.status === 'OK'));
});

test('runLogs supports list, show, export default filenames, otlp-flush, and offline fallback', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-logs-unit-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));

  await withMockHostServer((req, res) => {
    assert.equal(req.headers['x-kucode-token'], 'test-token');
    if (req.method === 'GET' && req.url === '/sessions') {
      res.end(JSON.stringify({
        sessions: [{
          sessionId: '20261207-050000-cafe',
          status: 'RUNNING',
          exitCategory: 'RUNNING',
          durationHuman: '10s',
          errorCount: 0,
          warnCount: 0,
          startedAtUtc: '2026-12-07T05:00:00Z',
          isCurrentSession: true,
        }],
      }));
    } else if (req.method === 'GET' && req.url === '/sessions/latest?format=ai') {
      res.end('# AI Summary\n');
    } else if (req.method === 'GET' && req.url === '/sessions/current?format=otlp&granularity=summary-and-errors') {
      res.end(JSON.stringify({resourceSpans: []}));
    } else if (req.method === 'POST' && req.url === '/otlp/flush') {
      res.end(JSON.stringify({ok: true, enabled: true, flushed: 1, remaining: 0}));
    } else {
      res.statusCode = 404;
      res.end('not found');
    }
  }, async () => {
    const listText = await runLogs(['list']);
    assert.match(listText, /20261207-050000-cafe/);
    assert.match(listText, /\[CURRENT\]/);

    const showText = await runLogs(['show', 'latest', '--ai']);
    assert.match(showText, /# AI Summary/);

    const exportedPath = (await runLogs(['export', 'current', '--otlp'], {cwd: tmp})).trim();
    assert.equal(exportedPath, path.join(tmp, 'kucode-session-current-otlp.json'));
    assert.deepEqual(JSON.parse(fs.readFileSync(exportedPath, 'utf8')), {resourceSpans: []});

    const flushOut = JSON.parse(await runLogs(['otlp-flush', 'current']));
    assert.equal(flushOut.ok, true);
  });

  // Offline fallback when host bridge env vars are absent
  const fallbackFile = path.join(tmp, 'latest-ai-report.md');
  fs.writeFileSync(fallbackFile, '# Offline AI Report\n', 'utf8');
  const prevPort = process.env.KUCODE_ADMIN_PORT;
  const prevTok = process.env.KUCODE_ADMIN_TOKEN;
  delete process.env.KUCODE_ADMIN_PORT;
  delete process.env.KUCODE_ADMIN_TOKEN;
  try {
    const offline = await runLogs(['show', 'latest', '--ai'], {offlineFallbackPath: fallbackFile});
    assert.match(offline, /# Offline AI Report/);
  } finally {
    if (prevPort !== undefined) process.env.KUCODE_ADMIN_PORT = prevPort;
    if (prevTok !== undefined) process.env.KUCODE_ADMIN_TOKEN = prevTok;
  }
});

test('kucodeAndroid.diagnostics invokes /usr/local/bin/kucode logs list', async () => {
  const registered = new Map();
  const execCalls = [];
  const channelLines = [];
  const mockExecFile = (bin, args, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    execCalls.push({bin, args});
    if (callback) callback(null, '20261207-050000-cafe  [CURRENT]\n', '');
  };
  const mockVscode = {
    ProgressLocation: {Notification: 15},
    Task: class Task {},
    ProcessExecution: class ProcessExecution {},
    workspace: {
      isTrusted: true,
      workspaceFolders: [],
      onDidChangeWorkspaceFolders() { return {dispose() {}}; },
      onDidGrantWorkspaceTrust() { return {dispose() {}}; },
      createFileSystemWatcher() { return {onDidCreate() { return {dispose() {}}; }, onDidDelete() { return {dispose() {}}; }, dispose() {}}; },
    },
    tasks: {registerTaskProvider() { return {dispose() {}}; }},
    commands: {
      executeCommand() {},
      registerCommand(id, fn) { registered.set(id, fn); return {dispose() {}}; },
    },
    window: {
      createOutputChannel() { return {appendLine(l) { channelLines.push(l); }, show() {}, dispose() {}}; },
      showErrorMessage() {},
      showInformationMessage() {},
      withProgress(_opts, fn) { return fn({report() {}}, {isCancellationRequested: false}); },
    },
  };

  const extPath = require.resolve(root + 'kucode-android/extension.js');
  delete require.cache[extPath];
  const realCp = require('node:child_process');
  const oldLoad = Module._load;
  Module._load = function(name, ...args) {
    if (name === 'vscode') return mockVscode;
    if (name === 'child_process' || name === 'node:child_process') return {...realCp, execFile: mockExecFile};
    return oldLoad.call(this, name, ...args);
  };
  let ext;
  try { ext = require(extPath); }
  finally { Module._load = oldLoad; }

  ext.activate({subscriptions: []});
  await registered.get('kucodeAndroid.diagnostics')();
  assert.deepEqual(execCalls, [{bin: '/usr/local/bin/kucode', args: ['logs', 'list']}]);
  assert.ok(channelLines.some(l => l.includes('20261207-050000-cafe')));
});

