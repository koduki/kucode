'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const util = require('node:util');
const { execFile } = require('node:child_process');

const execFileAsync = util.promisify(execFile);

const REPO_ROOT = path.resolve(__dirname, '../..');
const ASSETS_DIR = path.join(REPO_ROOT, 'android/app/src/main/assets');
const CLI_PATH = path.join(ASSETS_DIR, 'kucode-cli.cjs');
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
const BOOT_HTML_PATH = path.join(ASSETS_DIR, 'boot.html');
const ROOT_SPEC_PATH = path.join(REPO_ROOT, 'spec.md');
const ACCEPTANCE_DOC_PATH = path.join(REPO_ROOT, 'docs/aura-self-host-acceptance.md');

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

async function execFileCollect(cmd, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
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

function buildCleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const k of ['KUCODE_ADMIN_PORT', 'KUCODE_ADMIN_TOKEN', 'TRACEPARENT']) {
    delete env[k];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined || v === null) delete env[k];
    else env[k] = String(v);
  }
  return env;
}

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

async function withMockHostServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    return await fn(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function createMockVscode() {
  const commands = new Map();
  const infoMessages = [];
  const errorMessages = [];
  const warningMessages = [];
  const statusMessages = [];
  const configUpdates = [];

  class TreeItem {
    constructor(label, collapsibleState) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  }
  class ThemeIcon {
    constructor(id) {
      this.id = id;
    }
  }
  class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  }

  const vscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ProgressLocation: { Notification: 15 },
    ConfigurationTarget: { Global: 1 },
    TreeItemCollapsibleState: { None: 0 },
    EndOfLine: { LF: 1, CRLF: 2 },
    CodeActionKind: { QuickFix: 'quickfix', Refactor: 'refactor' },
    TreeItem,
    ThemeIcon,
    ThemeColor,
    Uri: {
      file(fsPath) {
        return {
          scheme: 'file',
          fsPath,
          path: fsPath,
          toString() {
            return 'file://' + fsPath;
          },
        };
      },
      parse(str) {
        return {
          scheme: str.split(':')[0] || 'file',
          fsPath: '',
          path: str,
          toString() {
            return str;
          },
        };
      },
    },
    commands: {
      registerCommand(id, handler) {
        commands.set(id, handler);
        return { dispose() {} };
      },
      async executeCommand() {},
    },
    window: {
      activeTextEditor: undefined,
      activeTerminal: undefined,
      registerTreeDataProvider() {
        return { dispose() {} };
      },
      registerWebviewViewProvider() {
        return { dispose() {} };
      },
      createStatusBarItem() {
        return { show() {}, hide() {}, dispose() {} };
      },
      setStatusBarMessage(msg) {
        statusMessages.push(msg);
        return { dispose() {} };
      },
      async withProgress(_opts, task) {
        return await task();
      },
      async showTextDocument() {},
      async showQuickPick() {
        return undefined;
      },
      showInformationMessage(msg) {
        infoMessages.push(String(msg));
        return Promise.resolve(undefined);
      },
      showErrorMessage(msg) {
        errorMessages.push(String(msg));
        return Promise.resolve(undefined);
      },
      showWarningMessage(msg) {
        warningMessages.push(String(msg));
        return Promise.resolve(undefined);
      },
      onDidChangeActiveTextEditor() {
        return { dispose() {} };
      },
      onDidChangeTextEditorSelection() {
        return { dispose() {} };
      },
      onDidChangeWindowState() {
        return { dispose() {} };
      },
      onDidOpenTerminal() {
        return { dispose() {} };
      },
      onDidCloseTerminal() {
        return { dispose() {} };
      },
    },
    workspace: {
      workspaceFolders: [],
      textDocuments: [],
      async openTextDocument(opts) {
        return opts;
      },
      registerTextDocumentContentProvider() {
        return { dispose() {} };
      },
      getConfiguration() {
        return {
          get() {
            return undefined;
          },
          async update(key, value, target) {
            configUpdates.push({ key, value, target });
          },
        };
      },
    },
    languages: {
      registerCodeActionsProvider() {
        return { dispose() {} };
      },
    },
    env: {
      clipboard: {
        async writeText() {},
        async readText() {
          throw new Error('Clipboard readText must not be called in WebView');
        },
      },
    },
  };

  return {
    vscode,
    commands,
    infoMessages,
    errorMessages,
    warningMessages,
    statusMessages,
  };
}

function loadExtensionWithMockVscode(mockVscode) {
  delete require.cache[TOOLS_EXT_PATH];
  delete require.cache[TOOLS_WEBVIEW_PATH];
  delete require.cache[TOOLS_CLIENT_PATH];
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') return mockVscode;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return require(TOOLS_EXT_PATH);
  } finally {
    Module._load = origLoad;
  }
}

// ---------------------------------------------------------------------------
// [AC-6] kucode-cli.cjs export/share CLI E2E
// ---------------------------------------------------------------------------

test('[AC-6] kucode-cli.cjs supports export, share, android export/share, flags, non-realpath resolution, redaction, and zero telemetry leakage', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-cli-export-share-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const subDir = path.join(tmp, 'sub');
  fs.mkdirSync(subDir, { recursive: true });
  const realOutside = path.join(tmp, 'real-outside.txt');
  fs.writeFileSync(realOutside, 'hello', 'utf8');
  const symInSub = path.join(subDir, 'sym-report.md');
  fs.symlinkSync(realOutside, symInSub);

  const token = 'cli-secret-token-99887766';
  const requests = [];
  let overrideMode = null;

  await withMockHostServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (req.headers['x-kucode-token'] !== token) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }
      let parsedBody = null;
      try {
        parsedBody = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        parsedBody = rawBody;
      }
      requests.push({ method: req.method, url: req.url, body: parsedBody });

      if (overrideMode) {
        res.writeHead(overrideMode.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ version: 1, state: 'failed', message: overrideMode.message }));
        return;
      }

      if (req.method === 'POST' && req.url === '/api/v1/android/export') {
        const displayName = parsedBody.displayName || path.basename(parsedBody.path || 'file.bin');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          version: 1,
          state: 'exported',
          relativePath: 'Download/KuCode',
          displayName,
          mimeType: parsedBody.mimeType || 'text/markdown',
          bytes: 123,
          contentUri: 'content://media/external/downloads/12',
          message: `Exported to Download/KuCode/${displayName}`,
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v1/android/share') {
        const displayName = path.basename(parsedBody.path || 'file.bin');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          version: 1,
          state: 'shared',
          displayName,
          mimeType: parsedBody.mimeType || 'image/png',
          bytes: 456,
          contentUri: `content://dev.koduki.kucode.debug.diagnostic-share/file-share/uuid/${displayName}`,
          message: `Opened Android share sheet for ${displayName}`,
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ version: 1, state: 'failed', message: 'Not Found' }));
    });
  }, async (port) => {
    const cliEnv = buildCleanEnv({
      KUCODE_ADMIN_PORT: String(port),
      KUCODE_ADMIN_TOKEN: token,
    });

    // 1. `kucode export <relative-symlink-path>` resolves via path.resolve (NOT realpathSync)
    const expRel = await execFileCollect(
      process.execPath,
      [CLI_PATH, 'export', 'sub/sym-report.md'],
      { cwd: tmp, env: cliEnv }
    );
    assert.equal(expRel.status, 0, `kucode export failed: ${expRel.stdout}\n${expRel.stderr}`);
    const expRelJson = JSON.parse(expRel.stdout);
    assert.equal(expRelJson.version, 1);
    assert.equal(expRelJson.state, 'exported');
    assert.equal(requests.at(-1).url, '/api/v1/android/export');
    assert.equal(
      requests.at(-1).body.path,
      path.resolve(tmp, 'sub/sym-report.md'),
      'CLI must use path.resolve without resolving symlink target'
    );

    // 2. `kucode export <path> --name <n> --mime <m>`
    const expFlags = await execFileCollect(
      process.execPath,
      [CLI_PATH, 'export', '/workspace/out.raw', '--name', 'renamed.txt', '--mime', 'text/plain'],
      { cwd: tmp, env: cliEnv }
    );
    assert.equal(expFlags.status, 0, expFlags.stderr);
    assert.deepEqual(requests.at(-1).body, {
      path: '/workspace/out.raw',
      displayName: 'renamed.txt',
      mimeType: 'text/plain',
    });

    // 3. `kucode android export <path> --name <n>`
    const androidExp = await execFileCollect(
      process.execPath,
      [CLI_PATH, 'android', 'export', '/workspace/apk/app.apk', '--name', 'kucode.apk'],
      { cwd: tmp, env: cliEnv }
    );
    assert.equal(androidExp.status, 0, androidExp.stderr);
    assert.equal(requests.at(-1).url, '/api/v1/android/export');
    assert.deepEqual(requests.at(-1).body, {
      path: '/workspace/apk/app.apk',
      displayName: 'kucode.apk',
    });

    // 4. `kucode share <path> --mime <m>` & `kucode android share <path>`
    const shareRes = await execFileCollect(
      process.execPath,
      [CLI_PATH, 'share', 'sub/shot.png', '--mime', 'image/png'],
      { cwd: tmp, env: cliEnv }
    );
    assert.equal(shareRes.status, 0, shareRes.stderr);
    assert.equal(JSON.parse(shareRes.stdout).state, 'shared');
    assert.equal(requests.at(-1).url, '/api/v1/android/share');
    assert.deepEqual(requests.at(-1).body, {
      path: path.resolve(tmp, 'sub/shot.png'),
      mimeType: 'image/png',
    });

    const androidShare = await execFileCollect(
      process.execPath,
      [CLI_PATH, 'android', 'share', '/workspace/notes.md'],
      { cwd: tmp, env: cliEnv }
    );
    assert.equal(androidShare.status, 0, androidShare.stderr);
    assert.equal(requests.at(-1).url, '/api/v1/android/share');
    assert.deepEqual(requests.at(-1).body, { path: '/workspace/notes.md' });

    // 5. Local argument validation failures -> exit 1 without sending host request
    const reqCountBeforeInvalid = requests.length;
    for (const badArgs of [
      ['export'],
      ['share'],
      ['android', 'export'],
      ['android', 'share'],
      ['export', '/workspace/a.txt', '--unknown-flag', 'val'],
      ['export', '/workspace/a.txt', '--name', ''],
      ['export', '/workspace/a.txt', '--mime', '   '],
      ['share', '/workspace/a.txt', '--mime', ''],
    ]) {
      const badRes = await execFileCollect(process.execPath, [CLI_PATH, ...badArgs], {
        cwd: tmp,
        env: cliEnv,
      });
      assert.equal(badRes.status, 1, `Expected exit 1 for ${JSON.stringify(badArgs)}`);
    }
    assert.equal(requests.length, reqCountBeforeInvalid, 'Local arg errors must not call Host Bridge');

    // NUL byte rejection via exported main()
    const cli = require(CLI_PATH);
    await withEnv({ KUCODE_ADMIN_PORT: String(port), KUCODE_ADMIN_TOKEN: token }, async () => {
      await assert.rejects(() => cli.main(['export', '/workspace/bad\0path.txt']));
      await assert.rejects(() => cli.main(['share', '/workspace/bad\0path.txt']));
    });

    // 6. Server 400 / 409 / 500 -> exit 1, redacts KUCODE_ADMIN_TOKEN
    for (const [statusCode, msg] of [
      [400, `Path outside workspace token=${token}`],
      [409, `Keep KuCode in foreground token=${token}`],
      [500, `Disk failure token=${token}`],
    ]) {
      overrideMode = { status: statusCode, message: msg };
      const errRes = await execFileCollect(
        process.execPath,
        [CLI_PATH, 'export', '/workspace/a.txt'],
        { cwd: tmp, env: cliEnv }
      );
      assert.equal(errRes.status, 1, `Expected exit 1 on server HTTP ${statusCode}`);
      const combined = `${errRes.stdout}\n${errRes.stderr}`;
      assert.equal(combined.includes(token), false, `HTTP ${statusCode} output must redact KUCODE_ADMIN_TOKEN`);
    }

    // 7. Zero telemetry /event or /span payloads emitted by export/share
    const telemetryReqs = requests.filter((r) => r.url === '/event' || r.url === '/span');
    assert.equal(telemetryReqs.length, 0, 'export/share must emit zero telemetry /event or /span payloads');
  });
});

// ---------------------------------------------------------------------------
// [AC-6] kucode-tools extension commands, explorer/context menu & 5-file lock
// ---------------------------------------------------------------------------

test('[AC-6] kucode-tools keeps exact 5-file lock, zero kucode-android refs, and wires exportToDownloads & shareViaAndroid', async (t) => {
  const dirEntries = fs.readdirSync(TOOLS_DIR).sort();
  assert.deepEqual(
    dirEntries,
    ['acp-client.js', 'acp-webview.js', 'extension.js', 'icon.svg', 'package.json'],
    'kucode-tools must preserve the exact 5-file directory lock'
  );

  for (const file of dirEntries) {
    const text = fs.readFileSync(path.join(TOOLS_DIR, file), 'utf8');
    assert.equal(
      /kucode-android/.test(text),
      false,
      `${file} must contain zero references to kucode-android`
    );
  }

  const pkg = JSON.parse(fs.readFileSync(TOOLS_PKG_PATH, 'utf8'));
  assert.equal(pkg?.capabilities?.untrustedWorkspaces?.supported, 'limited');

  const cmds = new Set((pkg.contributes?.commands || []).map((c) => c.command));
  assert.ok(cmds.has('kucode.exportToDownloads'), 'package.json must declare kucode.exportToDownloads');
  assert.ok(cmds.has('kucode.shareViaAndroid'), 'package.json must declare kucode.shareViaAndroid');

  const explorerMenu = pkg.contributes?.menus?.['explorer/context'] || [];
  const exportMenu = explorerMenu.find((m) => m.command === 'kucode.exportToDownloads');
  const shareMenu = explorerMenu.find((m) => m.command === 'kucode.shareViaAndroid');
  assert.ok(exportMenu, 'menus["explorer/context"] must include kucode.exportToDownloads');
  assert.ok(shareMenu, 'menus["explorer/context"] must include kucode.shareViaAndroid');
  assert.equal(exportMenu.when, '!explorerResourceIsFolder && resourceScheme == file');
  assert.equal(shareMenu.when, '!explorerResourceIsFolder && resourceScheme == file');
  assert.equal(exportMenu.group, '7_kucode_transfer@1');
  assert.equal(shareMenu.group, '7_kucode_transfer@2');

  const token = 'ext-secret-token-77665544';
  const serverReqs = [];
  let failServerWith = null;

  await withMockHostServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.headers['x-kucode-token'] !== token) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }
      serverReqs.push({ method: req.method, url: req.url, body: bodyStr ? JSON.parse(bodyStr) : null });
      if (failServerWith) {
        res.writeHead(failServerWith.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ version: 1, state: 'failed', message: failServerWith.message }));
        return;
      }
      if (req.url === '/api/v1/android/export') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          version: 1,
          state: 'exported',
          relativePath: 'Download/KuCode',
          displayName: 'app.log',
          message: 'Exported to Download/KuCode/app.log',
        }));
        return;
      }
      if (req.url === '/api/v1/android/share') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          version: 1,
          state: 'shared',
          displayName: 'pic.png',
          message: 'Opened Android share sheet for pic.png',
        }));
        return;
      }
      if (req.url === '/host-status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ state: 'READY', batteryOptIgnored: true }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  }, async (port) => {
    await withEnv({ KUCODE_ADMIN_PORT: String(port), KUCODE_ADMIN_TOKEN: token }, async () => {
      const mock = createMockVscode();
      const ext = loadExtensionWithMockVscode(mock.vscode);
      const context = {
        subscriptions: [],
        globalState: {
          get() { return true; },
          async update() {},
        },
      };
      ext.activate(context);
      t.after(() => {
        try { ext.deactivate(); } catch {}
      });

      assert.ok(mock.commands.has('kucode.exportToDownloads'));
      assert.ok(mock.commands.has('kucode.shareViaAndroid'));

      // 1. Explorer URI target
      await mock.commands.get('kucode.exportToDownloads')(mock.vscode.Uri.file('/workspace/app.log'));
      assert.equal(serverReqs.at(-1).url, '/api/v1/android/export');
      assert.deepEqual(serverReqs.at(-1).body, { path: '/workspace/app.log' });
      assert.ok(mock.infoMessages.some((m) => m.includes('Download/KuCode/app.log')));

      await mock.commands.get('kucode.shareViaAndroid')(mock.vscode.Uri.file('/workspace/pic.png'));
      assert.equal(serverReqs.at(-1).url, '/api/v1/android/share');
      assert.deepEqual(serverReqs.at(-1).body, { path: '/workspace/pic.png' });
      assert.ok(mock.infoMessages.some((m) => m.includes('pic.png')));

      // 2. Fallback to activeTextEditor.document.uri when invoked without Explorer URI
      mock.vscode.window.activeTextEditor = {
        document: { uri: mock.vscode.Uri.file('/workspace/active.md') },
      };
      await mock.commands.get('kucode.exportToDownloads')(undefined);
      assert.equal(serverReqs.at(-1).url, '/api/v1/android/export');
      assert.deepEqual(serverReqs.at(-1).body, { path: '/workspace/active.md' });

      await mock.commands.get('kucode.shareViaAndroid')(undefined);
      assert.equal(serverReqs.at(-1).url, '/api/v1/android/share');
      assert.deepEqual(serverReqs.at(-1).body, { path: '/workspace/active.md' });

      // 3. No file URI / non-file scheme shows clean feedback without calling Host Bridge
      mock.vscode.window.activeTextEditor = undefined;
      const reqCountBeforeNoFile = serverReqs.length;
      await mock.commands.get('kucode.exportToDownloads')({ scheme: 'untitled', path: 'Untitled-1' });
      assert.equal(serverReqs.length, reqCountBeforeNoFile);
      assert.ok(
        mock.errorMessages.length + mock.warningMessages.length + mock.infoMessages.length > 0,
        'Non-file target must report clean message'
      );

      // 4. Host failure redacts KUCODE_ADMIN_TOKEN in showErrorMessage
      failServerWith = { status: 409, message: `Keep foreground token=${token}` };
      await mock.commands.get('kucode.shareViaAndroid')(mock.vscode.Uri.file('/workspace/pic.png'));
      assert.ok(mock.errorMessages.length >= 1);
      const lastErr = mock.errorMessages.at(-1);
      assert.equal(lastErr.includes(token), false, 'showErrorMessage must redact KUCODE_ADMIN_TOKEN');
      assert.ok(lastErr.includes('[REDACTED]') || lastErr.includes('409'));
    });
  });
});

// ---------------------------------------------------------------------------
// [AC-7] Forward-Compatible >= 0.13.0 (versionCode >= 22) Parity & UI/Docs Alignment
// ---------------------------------------------------------------------------

test('[AC-7] All 6 production version targets + kucode-cli.cjs maintain >= 0.13.0 (versionCode >= 22) parity and UI/docs align with MediaStore/FileProvider', () => {
  const buildGradle = fs.readFileSync(BUILD_GRADLE_PATH, 'utf8');
  const vcMatch = buildGradle.match(/\bversionCode\s*=\s*(\d+)\b/);
  assert.ok(vcMatch, 'build.gradle.kts must define integer versionCode');
  const versionCode = Number(vcMatch[1]);
  assert.ok(versionCode >= 22, `build.gradle.kts versionCode must be >= 22, got ${versionCode}`);

  const vnMatch = buildGradle.match(/\bversionName\s*=\s*"(\d+)\.(\d+)\.(\d+)"/);
  assert.ok(vnMatch, 'build.gradle.kts must define semver versionName');
  const parsedSemver = [Number(vnMatch[1]), Number(vnMatch[2]), Number(vnMatch[3])];
  const versionName = parsedSemver.join('.');
  assert.ok(
    compareSemver(parsedSemver, [0, 13, 0]) >= 0,
    `build.gradle.kts versionName must be >= 0.13.0, got ${versionName}`
  );

  const escapedVersion = versionName.replace(/\./g, '\\.');

  // 1. PosixRuntimeConfig.RUNTIME_VERSION
  const posixKt = fs.readFileSync(POSIX_CONFIG_PATH, 'utf8');
  assert.match(
    posixKt,
    new RegExp(`const val RUNTIME_VERSION\\s*=\\s*"${escapedVersion}-debian12-openvscode-[^"]+"`),
    `PosixRuntimeConfig.RUNTIME_VERSION must match "${versionName}-debian12-openvscode-*"`
  );

  // 2. kucode-tools/package.json
  const toolsPkg = JSON.parse(fs.readFileSync(TOOLS_PKG_PATH, 'utf8'));
  assert.equal(toolsPkg.version, versionName, `kucode-tools/package.json version must match ${versionName}`);

  // 3. kucode-tools/extension.js (EXTENSION_VERSION and all literal extensionVersion occurrences)
  const extensionJs = fs.readFileSync(TOOLS_EXT_PATH, 'utf8');
  assert.match(
    extensionJs,
    new RegExp(`EXTENSION_VERSION\\s*=\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/extension.js EXTENSION_VERSION must match '${versionName}'`
  );
  const extVerMatches = Array.from(extensionJs.matchAll(/extensionVersion\s*:\s*['"](\d+\.\d+\.\d+)['"]/g));
  assert.ok(extVerMatches.length >= 3, `Expected >= 3 literal extensionVersion entries in extension.js, got ${extVerMatches.length}`);
  for (const m of extVerMatches) {
    assert.equal(m[1], versionName, `extension.js extensionVersion literal must match ${versionName}`);
  }

  // 4. kucode-tools/acp-webview.js (all extensionVersion fallbacks)
  const acpWebviewJs = fs.readFileSync(TOOLS_WEBVIEW_PATH, 'utf8');
  const webviewFallbacks = Array.from(
    acpWebviewJs.matchAll(/this\.extensionVersion\s*=\s*(?:\(\s*options\s*&&\s*options\.extensionVersion\s*\)|options\.extensionVersion)\s*\|\|\s*['"](\d+\.\d+\.\d+)['"]/g)
  );
  assert.ok(webviewFallbacks.length >= 3, `Expected >= 3 extensionVersion fallbacks in acp-webview.js, got ${webviewFallbacks.length}`);
  for (const m of webviewFallbacks) {
    assert.equal(m[1], versionName, `acp-webview.js fallback must match ${versionName}`);
  }

  // 5. kucode-tools/acp-client.js (clientVersion fallback)
  const acpClientJs = fs.readFileSync(TOOLS_CLIENT_PATH, 'utf8');
  const clientFallback = acpClientJs.match(
    /this\.clientVersion\s*=\s*(?:\(\s*options\s*&&\s*options\.clientVersion\s*\)|options\.clientVersion)\s*\|\|\s*['"](\d+\.\d+\.\d+)['"]/
  );
  assert.ok(clientFallback, 'acp-client.js must define clientVersion fallback');
  assert.equal(clientFallback[1], versionName, `acp-client.js clientVersion fallback must match ${versionName}`);

  // 6. kucode-cli.cjs User-Agent
  const cliSrc = fs.readFileSync(CLI_PATH, 'utf8');
  assert.match(
    cliSrc,
    new RegExp(`['"]KuCode-Doctor/${escapedVersion}['"]`),
    `kucode-cli.cjs User-Agent must match 'KuCode-Doctor/${versionName}'`
  );

  // UI: boot.html #storageHint documents Download/KuCode, kucode export, kucode share without /android/sdcard
  const bootHtml = fs.readFileSync(BOOT_HTML_PATH, 'utf8');
  assert.equal(bootHtml.includes('/android/sdcard'), false, 'boot.html must not reference /android/sdcard');
  const storageHintMatch = bootHtml.match(/storageHint\.textContent\s*=\s*(['"`])([\s\S]*?)\1/);
  assert.ok(storageHintMatch, 'boot.html must assign storageHint.textContent');
  const storageHintText = storageHintMatch[2];
  assert.ok(storageHintText.includes('Download/KuCode'), 'boot.html #storageHint must mention Download/KuCode');
  assert.ok(storageHintText.includes('kucode export'), 'boot.html #storageHint must mention kucode export');
  assert.ok(storageHintText.includes('kucode share'), 'boot.html #storageHint must mention kucode share');
  assert.ok(storageHintText.includes('KuCode'), 'boot.html #storageHint must retain KuCode SAF mention');
  assert.ok(storageHintText.includes('KuCode Logs'), 'boot.html #storageHint must retain KuCode Logs SAF mention');

  // UI: PosixRuntimeConfig.buildWelcomeReadme() documents kucode export, kucode share, Explorer/WebView, retains doctor/logs, no /android/sdcard
  const readmeMatch = posixKt.match(/fun buildWelcomeReadme\(\):\s*String\s*=\s*"""([\s\S]*?)"""\.trimIndent\(\)/);
  assert.ok(readmeMatch, 'PosixRuntimeConfig.kt must define buildWelcomeReadme()');
  const readmeBody = readmeMatch[1];
  assert.equal(readmeBody.includes('/android/sdcard'), false, 'buildWelcomeReadme() must not reference /android/sdcard');
  assert.ok(readmeBody.includes('kucode export'), 'buildWelcomeReadme() must document kucode export');
  assert.ok(readmeBody.includes('kucode share'), 'buildWelcomeReadme() must document kucode share');
  assert.ok(readmeBody.includes('Download/KuCode'), 'buildWelcomeReadme() must document Download/KuCode');
  assert.ok(/Download\.\.\.|ダウンロード/.test(readmeBody), 'buildWelcomeReadme() must document WebView Download...');
  assert.ok(readmeBody.includes('kucode doctor'), 'buildWelcomeReadme() must retain kucode doctor');
  assert.ok(readmeBody.includes('kucode logs list'), 'buildWelcomeReadme() must retain kucode logs list');
  assert.ok(readmeBody.includes('kucode logs show prev'), 'buildWelcomeReadme() must retain kucode logs show prev');

  // Docs: spec.md §1.2(3) and §5.3 document MediaStore.Downloads, FileProvider, WebView DownloadListener, KuCodeDocumentsProvider
  const specMd = fs.readFileSync(ROOT_SPEC_PATH, 'utf8');
  assert.ok(specMd.includes('MediaStore.Downloads'), 'spec.md must document MediaStore.Downloads');
  assert.ok(specMd.includes('Download/KuCode'), 'spec.md must document Download/KuCode');
  assert.ok(specMd.includes('FileProvider'), 'spec.md must document FileProvider');
  assert.ok(specMd.includes('DownloadListener'), 'spec.md must document WebView DownloadListener');
  assert.ok(specMd.includes('KuCodeDocumentsProvider'), 'spec.md must document KuCodeDocumentsProvider');
  const sec12Match = specMd.match(/### 1\.2[^\n]*([\s\S]*?)\n---/);
  assert.ok(sec12Match, 'spec.md must retain ### 1.2 section');
  assert.equal(
    sec12Match[1].includes('MANAGE_EXTERNAL_STORAGE'),
    false,
    'spec.md §1.2 must not claim MANAGE_EXTERNAL_STORAGE is active'
  );
  assert.equal(
    sec12Match[1].includes('/android/sdcard'),
    false,
    'spec.md §1.2 must not reference active /android/sdcard mount'
  );

  // Docs: aura-self-host-acceptance.md documents kucode export/share, adds NOT RUN Download/Share/Export gate, keeps NOT RUN invariant
  const acceptanceDoc = fs.readFileSync(ACCEPTANCE_DOC_PATH, 'utf8');
  assert.match(acceptanceDoc, /\*\*Status:\s*NOT RUN on XREAL AURA\.\*\*/);
  const cliContractsMatch = acceptanceDoc.match(/## CLI contracts\s+([\s\S]*?)(?:\n## |\n$|$)/);
  assert.ok(cliContractsMatch, 'aura-self-host-acceptance.md must retain ## CLI contracts');
  assert.ok(cliContractsMatch[1].includes('kucode export'), '## CLI contracts must document kucode export');
  assert.ok(cliContractsMatch[1].includes('kucode share'), '## CLI contracts must document kucode share');

  const manualGatesMatch = acceptanceDoc.match(/## Manual gates\s+([\s\S]*?)(?:\n## |\n$|$)/);
  assert.ok(manualGatesMatch, 'aura-self-host-acceptance.md must retain ## Manual gates');
  const rows = manualGatesMatch[1]
    .split('\n')
    .filter((l) => l.trim().startsWith('|') && !/^\|\s*Gate\s*\|/.test(l) && !/^\|\s*---/.test(l));
  assert.ok(rows.length >= 11, `Expected >= 11 manual gates including Download/Export/Share gate, got ${rows.length}`);
  for (const row of rows) {
    assert.match(row, /\|\s*NOT RUN\s*\|\s*$/, `Manual gate must remain NOT RUN: ${row}`);
    assert.equal(/\|\s*PASS\s*\|/i.test(row), false);
  }
  assert.ok(
    rows.some((r) => /Download\/KuCode/i.test(r) && /share/i.test(r)),
    '## Manual gates must include a NOT RUN gate covering Download/KuCode & share sheet / WebView Download...'
  );
});
