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
  validateConfinedDirectory,
  validateConfinedRegularFile,
  request,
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

async function withTempEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('doctor honors confined KUCODE_* env overrides, options.* precedence, empty env compatibility, and symlink/relative/NUL/segment rejections', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-doctor-env-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));

  const caPath = path.join(tmp, 'ca.crt');
  fs.writeFileSync(caPath, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n', 'utf8');

  const ovMinimal = path.join(tmp, 'ov-minimal');
  fs.mkdirSync(path.join(ovMinimal, 'bin'), {recursive: true});
  const minBin = path.join(ovMinimal, 'bin', 'openvscode-server');
  fs.writeFileSync(minBin, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  fs.chmodSync(minBin, 0o755);

  const wsDir = path.join(tmp, 'workspace');
  const mntA = path.join(tmp, 'mnt-a');
  const mntB = path.join(tmp, 'mnt-b');
  fs.mkdirSync(wsDir, {recursive: true});
  fs.mkdirSync(mntA, {recursive: true});
  fs.mkdirSync(mntB, {recursive: true});

  // 1. Minimal KUCODE_OPENVSCODE_DIR (without optional native modules) + KUCODE_WORKSPACE_DIR + KUCODE_MOUNT_DIRS
  const minReport = await withTempEnv({
    KUCODE_OPENVSCODE_DIR: ovMinimal,
    KUCODE_WORKSPACE_DIR: wsDir,
    KUCODE_MOUNT_DIRS: ` ${mntA} ${path.delimiter} ${path.delimiter} ${mntB} `,
  }, () => doctor(['--runtime-only'], {caCertPath: caPath}));
  assert.equal(minReport.ok, true);
  assert.equal(minReport.checks.find(c => c.id === 'runtime-binaries')?.status, 'PASS');
  assert.equal(minReport.checks.find(c => c.id === 'pty')?.status, 'NOT RUN');
  assert.equal(minReport.checks.find(c => c.id === 'watcher')?.status, 'NOT RUN');
  assert.equal(minReport.checks.find(c => c.id === 'bind-mounts')?.status, 'PASS');
  assert.deepEqual(fs.readdirSync(mntA), []);
  assert.deepEqual(fs.readdirSync(mntB), []);

  // 2. Full KUCODE_OPENVSCODE_DIR with node-pty & @parcel/watcher + KUCODE_WORKSPACE_DIR
  const ovFull = path.join(tmp, 'ov-full');
  fs.mkdirSync(path.join(ovFull, 'bin'), {recursive: true});
  const fullBin = path.join(ovFull, 'bin', 'openvscode-server');
  fs.writeFileSync(fullBin, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  fs.chmodSync(fullBin, 0o755);
  fs.mkdirSync(path.join(ovFull, 'node_modules/node-pty'), {recursive: true});
  fs.mkdirSync(path.join(ovFull, 'node_modules/@parcel/watcher'), {recursive: true});
  fs.writeFileSync(
    path.join(ovFull, 'node_modules/node-pty/index.js'),
    `'use strict';
module.exports = {
  spawn() {
    let cb = null;
    return {
      onData(fn) { cb = fn; return {dispose() {}}; },
      resize() {},
      write(str) {
        const m = String(str || '').match(/echo '([^']+)'/);
        setTimeout(() => { if (cb) cb('30 100\\r\\n' + (m ? m[1] : '') + '\\r\\n'); }, 5);
      },
      kill() {},
    };
  },
};
`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(ovFull, 'node_modules/@parcel/watcher/index.js'),
    `'use strict';
const fs = require('node:fs');
const path = require('node:path');
module.exports = {
  async subscribe(dir, onEvent) {
    const iv = setInterval(() => {
      const f = fs.readdirSync(dir).find(n => n.startsWith('.kucode-watch-'));
      if (f) {
        clearInterval(iv);
        onEvent(null, [{type: 'create', path: path.join(dir, f)}]);
      }
    }, 5);
    return {async unsubscribe() { clearInterval(iv); }};
  },
};
`,
    'utf8',
  );

  const customWs = path.join(tmp, 'custom-ws');
  fs.mkdirSync(customWs, {recursive: true});
  const fullReport = await withTempEnv({
    KUCODE_OPENVSCODE_DIR: ovFull,
    KUCODE_WORKSPACE_DIR: customWs,
    KUCODE_MOUNT_DIRS: mntA,
  }, () => doctor(['--runtime-only'], {caCertPath: caPath}));
  assert.equal(fullReport.ok, true);
  assert.equal(fullReport.checks.find(c => c.id === 'runtime-binaries')?.status, 'PASS');
  assert.equal(fullReport.checks.find(c => c.id === 'pty')?.status, 'PASS');
  const watcherChk = fullReport.checks.find(c => c.id === 'watcher');
  assert.equal(watcherChk?.status, 'PASS');
  assert.ok(watcherChk?.detail.includes(customWs));

  // 3. Explicit options.* take precedence over invalid/symlinked KUCODE_* env vars
  const ovSymlink = path.join(tmp, 'ov-symlink');
  fs.symlinkSync(ovFull, ovSymlink);
  const precReport = await withTempEnv({
    KUCODE_OPENVSCODE_DIR: ovSymlink,
    KUCODE_WORKSPACE_DIR: 'relative/ws',
    KUCODE_MOUNT_DIRS: 'relative/mnt',
  }, () => doctor(['--runtime-only'], {
    openvscodeBin: fullBin,
    ptyModule: require(path.join(ovFull, 'node_modules/node-pty')),
    watcherModule: require(path.join(ovFull, 'node_modules/@parcel/watcher')),
    workspaceDir: wsDir,
    mountDirs: [mntA],
    caCertPath: caPath,
  }));
  assert.equal(precReport.ok, true);
  for (const id of ['runtime-binaries', 'pty', 'watcher', 'bind-mounts']) {
    assert.equal(precReport.checks.find(c => c.id === id)?.status, 'PASS');
  }

  // 4. Empty string KUCODE_* preserves unset host NOT RUN semantics
  const unsetReport = await withTempEnv({
    KUCODE_OPENVSCODE_DIR: undefined,
    KUCODE_WORKSPACE_DIR: undefined,
    KUCODE_MOUNT_DIRS: undefined,
  }, () => doctor(['--runtime-only'], {caCertPath: caPath}));
  const emptyReport = await withTempEnv({
    KUCODE_OPENVSCODE_DIR: '',
    KUCODE_WORKSPACE_DIR: '',
    KUCODE_MOUNT_DIRS: '',
  }, () => doctor(['--runtime-only'], {caCertPath: caPath}));
  for (const id of ['runtime-binaries', 'pty', 'watcher', 'bind-mounts']) {
    assert.equal(
      emptyReport.checks.find(c => c.id === id)?.status,
      unsetReport.checks.find(c => c.id === id)?.status,
    );
  }

  // 5. Reject symlink (with and without trailing slash), relative, missing, file, NUL for KUCODE_OPENVSCODE_DIR
  const regularFile = path.join(tmp, 'plain-file');
  fs.writeFileSync(regularFile, 'x', 'utf8');
  for (const badOv of [
    ovSymlink,
    `${ovSymlink}/`,
    'relative/ov',
    path.join(tmp, 'missing-ov'),
    regularFile,
  ]) {
    const r = await withTempEnv({
      KUCODE_OPENVSCODE_DIR: badOv,
      KUCODE_WORKSPACE_DIR: wsDir,
      KUCODE_MOUNT_DIRS: mntA,
    }, () => doctor(['--runtime-only'], {caCertPath: caPath}));
    assert.equal(r.ok, false);
    for (const id of ['runtime-binaries', 'pty', 'watcher']) {
      assert.equal(r.checks.find(c => c.id === id)?.status, 'FAIL', `Expected ${id} FAIL for ${JSON.stringify(badOv)}`);
    }
  }
  const nulOvReport = await doctor(['--runtime-only'], {
    caCertPath: caPath,
    env: {
      ...process.env,
      KUCODE_OPENVSCODE_DIR: `${ovFull}\0nul`,
      KUCODE_WORKSPACE_DIR: wsDir,
      KUCODE_MOUNT_DIRS: mntA,
    },
  });
  assert.equal(nulOvReport.ok, false);
  for (const id of ['runtime-binaries', 'pty', 'watcher']) {
    assert.equal(nulOvReport.checks.find(c => c.id === id)?.status, 'FAIL');
  }
  assert.equal(validateConfinedDirectory(`${ovFull}\0nul`), null);

  // Reject symlinked or non-executable bin/openvscode-server under valid KUCODE_OPENVSCODE_DIR
  const ovBadBin = path.join(tmp, 'ov-bad-bin');
  fs.mkdirSync(path.join(ovBadBin, 'bin'), {recursive: true});
  const targetBin = path.join(tmp, 'real-bin');
  fs.writeFileSync(targetBin, '#!/bin/sh\n', {mode: 0o755});
  fs.chmodSync(targetBin, 0o755);
  fs.symlinkSync(targetBin, path.join(ovBadBin, 'bin/openvscode-server'));
  const badBinReport = await withTempEnv({
    KUCODE_OPENVSCODE_DIR: ovBadBin,
    KUCODE_WORKSPACE_DIR: wsDir,
    KUCODE_MOUNT_DIRS: mntA,
  }, () => doctor(['--runtime-only'], {caCertPath: caPath}));
  assert.equal(badBinReport.checks.find(c => c.id === 'runtime-binaries')?.status, 'FAIL');

  // 6. Reject symlink, relative, missing, file, NUL for KUCODE_WORKSPACE_DIR even before loading @parcel/watcher
  const wsSymlink = path.join(tmp, 'ws-symlink');
  fs.symlinkSync(wsDir, wsSymlink);
  for (const badWs of [
    wsSymlink,
    `${wsSymlink}/`,
    'relative/ws',
    path.join(tmp, 'missing-ws'),
    regularFile,
  ]) {
    const r = await withTempEnv({
      KUCODE_OPENVSCODE_DIR: ovMinimal,
      KUCODE_WORKSPACE_DIR: badWs,
      KUCODE_MOUNT_DIRS: mntA,
    }, () => doctor(['--runtime-only'], {caCertPath: caPath}));
    assert.equal(r.checks.find(c => c.id === 'watcher')?.status, 'FAIL');
  }
  const nulWsReport = await doctor(['--runtime-only'], {
    caCertPath: caPath,
    env: {
      ...process.env,
      KUCODE_OPENVSCODE_DIR: ovMinimal,
      KUCODE_WORKSPACE_DIR: `${wsDir}\0nul`,
      KUCODE_MOUNT_DIRS: mntA,
    },
  });
  assert.equal(nulWsReport.checks.find(c => c.id === 'watcher')?.status, 'FAIL');

  // 7. KUCODE_MOUNT_DIRS rejects 0 segments, >16 segments, symlink, relative, missing, file, NUL; allows exactly 16
  const sixteenDirs = Array.from({length: 16}, (_, i) => {
    const d = path.join(tmp, `m16-${i}`);
    fs.mkdirSync(d, {recursive: true});
    return d;
  });
  const ok16 = await withTempEnv({
    KUCODE_OPENVSCODE_DIR: ovMinimal,
    KUCODE_WORKSPACE_DIR: wsDir,
    KUCODE_MOUNT_DIRS: sixteenDirs.join(path.delimiter),
  }, () => doctor(['--runtime-only'], {caCertPath: caPath}));
  assert.equal(ok16.checks.find(c => c.id === 'bind-mounts')?.status, 'PASS');

  const seventeenth = path.join(tmp, 'm16-16');
  fs.mkdirSync(seventeenth, {recursive: true});
  const mntSymlink = path.join(tmp, 'mnt-symlink');
  fs.symlinkSync(mntA, mntSymlink);
  for (const badMounts of [
    '   ',
    ` ${path.delimiter} ${path.delimiter} `,
    [...sixteenDirs, seventeenth].join(path.delimiter),
    mntSymlink,
    `${mntSymlink}/`,
    'relative/mount',
    path.join(tmp, 'missing-mount'),
    regularFile,
  ]) {
    const r = await withTempEnv({
      KUCODE_OPENVSCODE_DIR: ovMinimal,
      KUCODE_WORKSPACE_DIR: wsDir,
      KUCODE_MOUNT_DIRS: badMounts,
    }, () => doctor(['--runtime-only'], {caCertPath: caPath}));
    assert.equal(r.checks.find(c => c.id === 'bind-mounts')?.status, 'FAIL');
  }
  const nulMntReport = await doctor(['--runtime-only'], {
    caCertPath: caPath,
    env: {
      ...process.env,
      KUCODE_OPENVSCODE_DIR: ovMinimal,
      KUCODE_WORKSPACE_DIR: wsDir,
      KUCODE_MOUNT_DIRS: `${mntA}\0nul`,
    },
  });
  assert.equal(nulMntReport.checks.find(c => c.id === 'bind-mounts')?.status, 'FAIL');
});

test('runLogs honors KUCODE_LOGS_FALLBACK_PATH precedence, confinement, and redactAdminToken', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-logs-env-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));

  // Obtain an unused port so bridge requests fail with ECONNREFUSED (!err.httpStatus)
  const unusedServer = http.createServer();
  await new Promise(resolve => unusedServer.listen(0, '127.0.0.1', resolve));
  const deadPort = unusedServer.address().port;
  await new Promise(resolve => unusedServer.close(resolve));

  const secretTok = ['adm', '_tok_', 'unit_secret_9911'].join('');
  const envFallback = path.join(tmp, 'env-fallback.md');
  const optFallback = path.join(tmp, 'opt-fallback.md');
  fs.writeFileSync(envFallback, `# Env Fallback\nleaked=${secretTok}\n`, 'utf8');
  fs.writeFileSync(optFallback, `# Opt Fallback\nleaked=${secretTok}\n`, 'utf8');

  // 1. options.offlineFallbackPath takes precedence over KUCODE_LOGS_FALLBACK_PATH and redacts token
  await withTempEnv({
    KUCODE_ADMIN_PORT: String(deadPort),
    KUCODE_ADMIN_TOKEN: secretTok,
    KUCODE_LOGS_FALLBACK_PATH: envFallback,
  }, async () => {
    const out = await runLogs(['show', 'latest', '--ai'], {offlineFallbackPath: optFallback});
    assert.match(out, /# Opt Fallback/);
    assert.equal(out.includes(secretTok), false);
    assert.match(out, /\[REDACTED\]/);
  });

  // 2. KUCODE_LOGS_FALLBACK_PATH redacts token on show and export
  const exportedDest = path.join(tmp, 'exported-env.md');
  await withTempEnv({
    KUCODE_ADMIN_PORT: String(deadPort),
    KUCODE_ADMIN_TOKEN: secretTok,
    KUCODE_LOGS_FALLBACK_PATH: envFallback,
  }, async () => {
    const showOut = await runLogs(['show', 'latest', '--ai']);
    assert.match(showOut, /# Env Fallback/);
    assert.equal(showOut.includes(secretTok), false);
    assert.match(showOut, /\[REDACTED\]/);

    const expPath = (await runLogs(['export', 'latest', exportedDest, '--ai'])).trim();
    assert.equal(expPath, exportedDest);
    const expText = fs.readFileSync(exportedDest, 'utf8');
    assert.match(expText, /# Env Fallback/);
    assert.equal(expText.includes(secretTok), false);
    assert.match(expText, /\[REDACTED\]/);
  });

  // 3. Invalid/symlink/relative/dir/missing/NUL KUCODE_LOGS_FALLBACK_PATH rethrows original error
  const fallbackSymlink = path.join(tmp, 'fallback-symlink.md');
  fs.symlinkSync(envFallback, fallbackSymlink);
  for (const badPath of [
    fallbackSymlink,
    'relative/fallback.md',
    path.join(tmp, 'missing-fallback.md'),
    tmp,
  ]) {
    await withTempEnv({
      KUCODE_ADMIN_PORT: String(deadPort),
      KUCODE_ADMIN_TOKEN: secretTok,
      KUCODE_LOGS_FALLBACK_PATH: badPath,
    }, async () => {
      await assert.rejects(
        () => runLogs(['show', 'latest', '--ai']),
        /ECONNREFUSED|connect|unavailable|timeout/i,
      );
    });
  }
  await withTempEnv({
    KUCODE_ADMIN_PORT: String(deadPort),
    KUCODE_ADMIN_TOKEN: secretTok,
  }, async () => {
    await assert.rejects(
      () => runLogs(['show', 'latest', '--ai'], {env: {...process.env, KUCODE_LOGS_FALLBACK_PATH: `${envFallback}\0nul`}}),
      /ECONNREFUSED|connect|unavailable|timeout/i,
    );
    await assert.rejects(
      () => runLogs(['show', 'latest', '--ai'], {offlineFallbackPath: `${envFallback}\0nul`}),
      /ECONNREFUSED|connect|unavailable|timeout/i,
    );
  });
  assert.equal(validateConfinedRegularFile(`${envFallback}\0nul`), null);
});

test('doctor network-ca honors confined KUCODE_NETWORK_URLS, options.networkUrls precedence, and rate-limited 403/429 TLS verification', async (t) => {
  const https = require('node:https');
  const util = require('node:util');
  const {execFile} = require('node:child_process');
  const execFileAsync = util.promisify(execFile);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-doctor-netca-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));

  const certKey = path.join(tmp, 'srv.key');
  const certPem = path.join(tmp, 'srv.crt');
  await execFileAsync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', certKey, '-out', certPem,
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ]);

  const fakeBin = path.join(tmp, 'openvscode-server');
  fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  fs.chmodSync(fakeBin, 0o755);
  const wsDir = path.join(tmp, 'ws');
  const mountDir = path.join(tmp, 'mnt');
  fs.mkdirSync(wsDir, {recursive: true});
  fs.mkdirSync(mountDir, {recursive: true});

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

  const server = https.createServer(
    {key: fs.readFileSync(certKey), cert: fs.readFileSync(certPem)},
    (req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, {'Content-Type': 'text/plain'});
        res.end('ok');
      } else if (req.url === '/rate-limited-403') {
        res.writeHead(403, {'Content-Type': 'text/plain', 'X-RateLimit-Remaining': '0'});
        res.end('rate limited');
      } else if (req.url === '/rate-limited-429') {
        res.writeHead(429, {'Content-Type': 'text/plain', 'X-RateLimit-Remaining': '0'});
        res.end('too many requests');
      } else if (req.url === '/remaining-403') {
        res.writeHead(403, {'Content-Type': 'text/plain', 'X-RateLimit-Remaining': '5'});
        res.end('forbidden');
      } else {
        res.writeHead(403, {'Content-Type': 'text/plain'});
        res.end('forbidden');
      }
    },
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;

  const baseOpts = {
    openvscodeBin: fakeBin,
    ptyModule: stubPty,
    watcherModule: stubWatcher,
    workspaceDir: wsDir,
    mountDirs: [mountDir],
    caCertPath: certPem,
  };

  // 1. Valid KUCODE_NETWORK_URLS override passes network-ca when options.networkUrls is omitted
  const validEnvReport = await withTempEnv({
    KUCODE_NETWORK_URLS: ` https://127.0.0.1:${port}/ok , https://127.0.0.1:${port}/rate-limited-403 `,
  }, () => doctor(['--runtime-only', '--network'], baseOpts));
  assert.equal(validEnvReport.ok, true);
  const validNetChk = validEnvReport.checks.find(c => c.id === 'network-ca');
  assert.equal(validNetChk?.status, 'PASS');
  assert.match(validNetChk?.detail || '', /HTTP 200/);
  assert.match(validNetChk?.detail || '', /HTTP 403 \(TLS verified, rate-limited\)/);

  // Exactly 8 valid URLs in KUCODE_NETWORK_URLS passes
  const eightUrls = Array.from({length: 8}, () => `https://127.0.0.1:${port}/ok`).join(',');
  const eightReport = await withTempEnv({
    KUCODE_NETWORK_URLS: eightUrls,
  }, () => doctor(['--runtime-only', '--network'], baseOpts));
  assert.equal(eightReport.checks.find(c => c.id === 'network-ca')?.status, 'PASS');

  // 2. options.networkUrls takes precedence over invalid KUCODE_NETWORK_URLS
  const precReport = await withTempEnv({
    KUCODE_NETWORK_URLS: 'http://127.0.0.1:1/bad?token=secret_leak_tok',
  }, () => doctor(['--runtime-only', '--network'], {
    ...baseOpts,
    networkUrls: [`https://127.0.0.1:${port}/ok`],
  }));
  assert.equal(precReport.ok, true);
  const precChk = precReport.checks.find(c => c.id === 'network-ca');
  assert.equal(precChk?.status, 'PASS');
  assert.equal((precChk?.detail || '').includes('secret_leak_tok'), false);

  // 3. Invalid KUCODE_NETWORK_URLS returns FAIL without leaking secrets/passwords in detail
  const nineUrls = Array.from({length: 9}, () => `https://127.0.0.1:${port}/ok`).join(',');
  for (const badEnvUrls of [
    'http://127.0.0.1:1/',
    'https://127.0.0.1:1/path?token=secret_leak_tok',
    'https://user:pass@127.0.0.1:1/',
    'https://127.0.0.1:1/path#secret_leak_tok',
    'not-a-url?token=secret_leak_tok',
    ' , , ',
    nineUrls,
  ]) {
    const badReport = await withTempEnv({
      KUCODE_NETWORK_URLS: badEnvUrls,
    }, () => doctor(['--runtime-only', '--network'], baseOpts));
    assert.equal(badReport.ok, false);
    const badChk = badReport.checks.find(c => c.id === 'network-ca');
    assert.equal(badChk?.status, 'FAIL', `Expected FAIL for KUCODE_NETWORK_URLS=${JSON.stringify(badEnvUrls)}`);
    assert.equal((badChk?.detail || '').includes('secret_leak_tok'), false);
    assert.equal((badChk?.detail || '').includes('pass'), false);
    assert.equal((badChk?.detail || '').includes('user:'), false);
  }

  // NUL byte rejection via options.env without leaking query secret
  const nulReport = await doctor(['--runtime-only', '--network'], {
    ...baseOpts,
    env: {
      ...process.env,
      KUCODE_NETWORK_URLS: `https://127.0.0.1:${port}/ok?token=secret_leak_tok\0nul`,
    },
  });
  assert.equal(nulReport.ok, false);
  const nulChk = nulReport.checks.find(c => c.id === 'network-ca');
  assert.equal(nulChk?.status, 'FAIL');
  assert.match(nulChk?.detail || '', /NUL/i);
  assert.equal((nulChk?.detail || '').includes('secret_leak_tok'), false);

  // 4. HTTPS 403/429 with X-RateLimit-Remaining: 0 passes; plain 403 or non-zero remaining fails
  const rate403Report = await doctor(['--runtime-only', '--network'], {
    ...baseOpts,
    networkUrls: [`https://127.0.0.1:${port}/rate-limited-403`],
  });
  assert.equal(rate403Report.ok, true);
  const rate403Chk = rate403Report.checks.find(c => c.id === 'network-ca');
  assert.equal(rate403Chk?.status, 'PASS');
  assert.match(rate403Chk?.detail || '', /HTTP 403 \(TLS verified, rate-limited\)/);

  const rate429Report = await doctor(['--runtime-only', '--network'], {
    ...baseOpts,
    networkUrls: [`https://127.0.0.1:${port}/rate-limited-429`],
  });
  assert.equal(rate429Report.ok, true);
  const rate429Chk = rate429Report.checks.find(c => c.id === 'network-ca');
  assert.equal(rate429Chk?.status, 'PASS');
  assert.match(rate429Chk?.detail || '', /HTTP 429 \(TLS verified, rate-limited\)/);

  for (const failPath of ['/plain-403', '/remaining-403']) {
    const plain403Report = await doctor(['--runtime-only', '--network'], {
      ...baseOpts,
      networkUrls: [`https://127.0.0.1:${port}${failPath}`],
    });
    assert.equal(plain403Report.ok, false);
    const plain403Chk = plain403Report.checks.find(c => c.id === 'network-ca');
    assert.equal(plain403Chk?.status, 'FAIL');
    assert.match(plain403Chk?.detail || '', /returned HTTP 403/);
    assert.equal((plain403Chk?.detail || '').includes('TLS verified'), false);
  }
});

test('kucode export and share support top-level & android aliases, flags, relative non-realpath resolution, and zero telemetry', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-export-share-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));

  const realRoot = fs.realpathSync(tmp);
  const wsDir = path.join(realRoot, 'workspace');
  const outsideDir = path.join(realRoot, 'outside');
  fs.mkdirSync(wsDir, {recursive: true});
  fs.mkdirSync(outsideDir, {recursive: true});

  const plainFile = path.join(wsDir, 'report.txt');
  fs.writeFileSync(plainFile, 'hello export\n', 'utf8');
  const outsideTarget = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(outsideTarget, 'outside\n', 'utf8');
  const symlinkRel = 'escape-link.txt';
  const symlinkFull = path.join(wsDir, symlinkRel);
  fs.symlinkSync(outsideTarget, symlinkFull);
  const symlinkDir = path.join(wsDir, 'dir-link');
  fs.symlinkSync(outsideDir, symlinkDir);

  const requests = [];
  const telemetryHits = [];

  await withMockHostServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/event' || req.url === '/span') {
        telemetryHits.push({url: req.url, raw});
        res.end('ok');
        return;
      }
      assert.equal(req.headers['x-kucode-token'], 'test-token');
      const body = raw ? JSON.parse(raw) : null;
      requests.push({method: req.method, url: req.url, body});
      if (req.url === '/api/v1/android/export') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          version: 1,
          state: 'exported',
          relativePath: 'Download/KuCode',
          displayName: body.displayName || path.basename(body.path),
          mimeType: body.mimeType || 'text/plain',
          bytes: 13,
          contentUri: 'content://media/external/downloads/42',
          message: 'Exported to Download/KuCode/' + (body.displayName || path.basename(body.path)),
        }));
      } else if (req.url === '/api/v1/android/share') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          version: 1,
          state: 'shared',
          displayName: path.basename(body.path),
          mimeType: body.mimeType || 'text/plain',
          bytes: 13,
          contentUri: 'content://dev.koduki.kucode.debug.diagnostic-share/file-share/1/report.txt',
          message: 'Opened Android share sheet for ' + path.basename(body.path),
        }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({version: 1, state: 'failed', message: 'Not found'}));
      }
    });
  }, async () => {
    // 1. Relative path resolves against CWD WITHOUT dereferencing symlink segments
    const prevCwd = process.cwd();
    process.chdir(wsDir);
    try {
      const symRes = await main(['export', symlinkRel]);
      assert.equal(symRes.exit, 0);
      assert.equal(symRes.result.state, 'exported');
      assert.equal(requests.at(-1).url, '/api/v1/android/export');
      assert.equal(requests.at(-1).body.path, symlinkFull);
      assert.notEqual(requests.at(-1).body.path, fs.realpathSync(symlinkFull));

      const symDirRes = await main(['share', path.join('dir-link', 'secret.txt')]);
      assert.equal(symDirRes.exit, 0);
      assert.equal(requests.at(-1).url, '/api/v1/android/share');
      assert.equal(requests.at(-1).body.path, path.join(wsDir, 'dir-link', 'secret.txt'));
      assert.notEqual(requests.at(-1).body.path, outsideTarget);
    } finally {
      process.chdir(prevCwd);
    }

    // 2. kucode export <path> --name <name> --mime <mime> (and flags before path / = form)
    const expWithFlags = await main(['export', plainFile, '--name', 'summary.md', '--mime', 'text/markdown']);
    assert.equal(expWithFlags.exit, 0);
    assert.equal(expWithFlags.result.displayName, 'summary.md');
    assert.deepEqual(requests.at(-1), {
      method: 'POST',
      url: '/api/v1/android/export',
      body: {path: plainFile, displayName: 'summary.md', mimeType: 'text/markdown'},
    });

    const expEqFlags = await main(['export', '--name=custom.json', '--mime=application/json', plainFile]);
    assert.equal(expEqFlags.exit, 0);
    assert.deepEqual(requests.at(-1), {
      method: 'POST',
      url: '/api/v1/android/export',
      body: {path: plainFile, displayName: 'custom.json', mimeType: 'application/json'},
    });

    // 3. kucode android export <path>
    const androidExp = await main(['android', 'export', plainFile, '--name', 'via-alias.txt']);
    assert.equal(androidExp.exit, 0);
    assert.deepEqual(requests.at(-1), {
      method: 'POST',
      url: '/api/v1/android/export',
      body: {path: plainFile, displayName: 'via-alias.txt'},
    });

    // 4. kucode share <path> [--mime <mime>] and kucode android share <path>
    const shareRes = await main(['share', plainFile, '--mime', 'text/plain']);
    assert.equal(shareRes.exit, 0);
    assert.equal(shareRes.result.state, 'shared');
    assert.deepEqual(requests.at(-1), {
      method: 'POST',
      url: '/api/v1/android/share',
      body: {path: plainFile, mimeType: 'text/plain'},
    });

    const androidShareRes = await main(['android', 'share', plainFile]);
    assert.equal(androidShareRes.exit, 0);
    assert.equal(androidShareRes.result.state, 'shared');
    assert.deepEqual(requests.at(-1), {
      method: 'POST',
      url: '/api/v1/android/share',
      body: {path: plainFile},
    });

    // 5. CLI subprocess E2E with relative path inside CWD symlink
    const {execFile} = require('node:child_process');
    const cliPath = path.resolve(__dirname, root + 'kucode-cli.cjs');
    const cliStdout = await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [cliPath, 'export', symlinkRel, '--name', 'sub.txt', '--mime', 'text/plain'],
        {cwd: wsDir, env: process.env},
        (err, stdout, stderr) => {
          if (err) reject(new Error(`Unexpected CLI failure (${err.code}): ${stdout} ${stderr}`));
          else resolve(stdout);
        },
      );
    });
    const cliParsed = JSON.parse(cliStdout.trim());
    assert.equal(cliParsed.version, 1);
    assert.equal(cliParsed.state, 'exported');
    assert.equal(cliParsed.displayName, 'sub.txt');
    assert.equal(requests.at(-1).body.path, symlinkFull);
  });

  assert.deepEqual(telemetryHits, []);
});

test('kucode export/share handles validation errors, server 400/409/500, timeoutMs, and KUCODE_ADMIN_TOKEN redaction without telemetry', async (t) => {
  const {execFile} = require('node:child_process');
  const cliPath = path.resolve(__dirname, root + 'kucode-cli.cjs');
  const secretTok = ['adm', '_exp_', 'secret_tok_7711'].join('');
  const telemetryHits = [];

  // 1. Local argument validation rejections (no server required)
  for (const badArgs of [
    ['export'],
    ['share'],
    ['android', 'export'],
    ['android', 'share'],
    ['export', ''],
    ['export', '   '],
    ['share', ''],
    ['export', '/workspace/a\0b.txt'],
    ['share', '/workspace/a\0b.txt'],
    ['export', '/workspace/a.txt', '--unknown'],
    ['share', '/workspace/a.txt', '--unknown'],
    ['share', '/workspace/a.txt', '--name', 'foo.txt'],
    ['share', '/workspace/a.txt', '--name=foo.txt'],
    ['export', '/workspace/a.txt', '--name'],
    ['export', '/workspace/a.txt', '--mime'],
    ['share', '/workspace/a.txt', '--mime'],
    ['export', '/workspace/a.txt', '--name', ''],
    ['export', '/workspace/a.txt', '--name', '   '],
    ['export', '/workspace/a.txt', '--name='],
    ['export', '/workspace/a.txt', '--name', 'bad\0name.txt'],
    ['export', '/workspace/a.txt', '--mime', ''],
    ['export', '/workspace/a.txt', '--mime', '   '],
    ['export', '/workspace/a.txt', '--mime='],
    ['export', '/workspace/a.txt', '--mime', 'text/plain\0'],
    ['export', '/workspace/a.txt', 'extra-arg'],
  ]) {
    await assert.rejects(() => main(badArgs), Error, `Expected rejection for ${JSON.stringify(badArgs)}`);
  }

  // CLI subprocess local validation exits 1 with JSON {version: 1, state: 'failed', message}
  const badCliRes = await new Promise((resolve) => {
    execFile(
      process.execPath,
      [cliPath, 'export', '/workspace/a.txt', '--unknown'],
      {env: {...process.env, KUCODE_ADMIN_TOKEN: secretTok}},
      (err, stdout, stderr) => resolve({code: err ? err.code : 0, stdout, stderr}),
    );
  });
  assert.equal(badCliRes.code, 1);
  const badCliJson = JSON.parse(badCliRes.stdout.trim());
  assert.equal(badCliJson.version, 1);
  assert.equal(badCliJson.state, 'failed');
  assert.match(badCliJson.message, /Unknown option/i);

  // 2. Server 400 / 409 / 500 JSON responses & non-JSON error with KUCODE_ADMIN_TOKEN redaction
  let mode = '400';
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/event' || req.url === '/span') {
        telemetryHits.push(req.url);
        res.end('ok');
        return;
      }
      if (mode === '400') {
        res.statusCode = 400;
        res.end(JSON.stringify({version: 1, state: 'failed', message: `Invalid path token=${secretTok}`}));
      } else if (mode === '409') {
        res.statusCode = 409;
        res.end(JSON.stringify({version: 1, state: 'failed', message: 'Keep KuCode in foreground'}));
      } else if (mode === '500') {
        res.statusCode = 500;
        res.end(JSON.stringify({version: 1, state: 'failed', message: `Disk I/O failed token=${secretTok}`}));
      } else if (mode === '500-bad-state') {
        res.statusCode = 500;
        res.end(JSON.stringify({version: 1, state: 'exported', message: 'Inconsistent'}));
      } else if (mode === '500-text') {
        res.statusCode = 500;
        res.end(`Internal Error secret=${secretTok}`);
      } else if (mode === 'slow') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.end(JSON.stringify({version: 1, state: 'exported'}));
          }
        }, 300);
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  await withTempEnv({
    KUCODE_ADMIN_PORT: String(server.address().port),
    KUCODE_ADMIN_TOKEN: secretTok,
  }, async () => {
    mode = '400';
    const res400 = await main(['export', '/workspace/file.txt']);
    assert.equal(res400.exit, 1);
    assert.equal(res400.result.version, 1);
    assert.equal(res400.result.state, 'failed');
    assert.equal(res400.result.message.includes(secretTok), false);
    assert.match(res400.result.message, /\[REDACTED\]/);

    mode = '409';
    const res409 = await main(['share', '/workspace/file.txt']);
    assert.equal(res409.exit, 1);
    assert.equal(res409.result.state, 'failed');

    mode = '500';
    const res500 = await main(['android', 'export', '/workspace/file.txt']);
    assert.equal(res500.exit, 1);
    assert.equal(res500.result.state, 'failed');
    assert.equal(res500.result.message.includes(secretTok), false);
    assert.match(res500.result.message, /\[REDACTED\]/);

    mode = '500-bad-state';
    const resBadState = await main(['export', '/workspace/file.txt']);
    assert.equal(resBadState.exit, 1);

    mode = '500-text';
    await assert.rejects(
      () => main(['export', '/workspace/file.txt']),
      err => {
        assert.match(err.message, /HTTP 500/);
        assert.equal(err.message.includes(secretTok), false);
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );

    // Subprocess CLI handles 500 non-JSON & redacts KUCODE_ADMIN_TOKEN cleanly
    const cliErrRes = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [cliPath, 'share', '/workspace/file.txt'],
        {env: process.env},
        (err, stdout, stderr) => resolve({code: err ? err.code : 0, stdout, stderr}),
      );
    });
    assert.equal(cliErrRes.code, 1);
    assert.equal(cliErrRes.stdout.includes(secretTok), false);
    assert.equal(cliErrRes.stderr.includes(secretTok), false);
    const cliErrJson = JSON.parse(cliErrRes.stdout.trim());
    assert.equal(cliErrJson.version, 1);
    assert.equal(cliErrJson.state, 'failed');
    assert.match(cliErrJson.message, /HTTP 500.*\[REDACTED\]/);

    // request() honors custom timeoutMs option
    mode = 'slow';
    await assert.rejects(
      () => request('POST', '/api/v1/android/export', {path: '/workspace/file.txt'}, {timeoutMs: 50}),
      /timed out/i,
    );
  });

  assert.deepEqual(telemetryHits, []);
});

test('doctor network-ca sends KuCode-Doctor/0.13.1 User-Agent header', async (t) => {
  const https = require('node:https');
  const util = require('node:util');
  const {execFile} = require('node:child_process');
  const execFileAsync = util.promisify(execFile);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-cli-ua-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));

  const certKey = path.join(tmp, 'srv.key');
  const certPem = path.join(tmp, 'srv.crt');
  await execFileAsync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', certKey, '-out', certPem,
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ]);

  const seenUserAgents = [];
  const server = https.createServer(
    {key: fs.readFileSync(certKey), cert: fs.readFileSync(certPem)},
    (req, res) => {
      seenUserAgents.push(req.headers['user-agent']);
      res.writeHead(200, {'Content-Type': 'text/plain'});
      res.end('ok');
    },
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const fakeBin = path.join(tmp, 'openvscode-server');
  fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  fs.chmodSync(fakeBin, 0o755);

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

  const report = await doctor(['--runtime-only', '--network'], {
    openvscodeBin: fakeBin,
    ptyModule: stubPty,
    watcherModule: stubWatcher,
    workspaceDir: tmp,
    mountDirs: [tmp],
    caCertPath: certPem,
    networkUrls: [`https://127.0.0.1:${server.address().port}/ok`],
  });
  assert.equal(report.ok, true);
  assert.deepEqual(seenUserAgents, ['KuCode-Doctor/0.13.1']);
});

